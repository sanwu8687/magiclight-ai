import { execFile } from "node:child_process";
import cors from "@fastify/cors";
import Fastify from "fastify";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  commitSplitScripts,
  createProject,
  ensureEpisodeDirs,
  invalidateGlobalAssetsCache,
  linkExternalAssetsDir,
  lockAllProjectEpisodeAssets,
  mountExistingProject,
  previewSplitScript,
  registerAssetFile,
  scanEpisodeAssets,
  syncGlobalAssetsFromDisk,
  writeEpisodeManifest,
} from "./asset-manager.js";
import { initDatabase, type StudioDb } from "./db.js";
import { resolveEpisodeFile } from "./episode-files.js";
import {
  computeStringMd5,
  getEpisodeDir,
  getProjectDir,
  invalidateEpisodeDirtyCache,
  recomputeEpisodeDirtyState,
  writeEpisodeStateSnapshot,
} from "./fingerprint.js";
import {
  discoverLlmProviders,
  getLlmSnapshot,
  selectLlmProvider,
  upsertCustomLlmProvider,
  type CustomLlmConfig,
} from "./llm-discovery.js";
import {
  batchAutoFixSafeIssues,
  batchFixMissingAsset,
  batchFixUnboundTag,
  batchRecheckProject,
  batchRepairGroupsWithAi,
  batchReplaceProjectText,
  getProjectIssuesReport,
} from "./issue-batch.js";
import { sseHub } from "./sse.js";
import {
  invalidateProjectOutputsCache,
  isPathInsideProjectRoots,
  readProjectTextFile,
  scanProjectOutputs,
} from "./project-outputs.js";
import {
  loadStudioSettings,
  readCodexConfig,
  runEnvironmentDiagnostics,
  updateCodexModel,
  updateStudioSettings,
  type StudioGlobalSettings,
} from "./studio-settings.js";
import {
  applyAiEditPlan,
  generateAiEditPlan,
  generateEpisodeSrt,
  smartAutoRoughCut,
  type AiEditAction,
  type AiEditGoal,
} from "./auto-editor.js";
import { packageEpisodeDelivery, runEpisodeDeliveryQc } from "./delivery-service.js";
import {
  getCodexDirectorSession,
  resetCodexDirectorSession,
  runCodexDirectorTurn,
  type CodexSandboxMode,
} from "../workers/codex-director.js";
import {
  applyTicketPromptAndLock,
  aiRewriteTicketPrompt,
  createStructuredReworkTicket,
  hotSwapTakeIntoTimeline,
  type CreateStructuredTicketInput,
} from "./rework-service.js";
import { buildEpisodeTimeline, createTailPatch, exportEpisodeTimeline } from "./timeline-bridge.js";
import type { AssetRow, DrawGroupRow, EpisodeRow, ProjectRow } from "./types.js";
import {
  approveAndResumeTake,
  auditProjectCanvases,
  bindEpisodeBatchCanvas,
  cancelStageAllBatches,
  getDreaminaAccountStatus,
  getStageAllBatchesStatus,
  listDreaminaCanvases,
  listDreaminaVideoModels,
  listProjectCanvasBatches,
  runDrawForGroup,
  stageEpisodeBatchCanvas,
  startStageAllBatches,
  verifyEpisodeCanvasNodes,
} from "../workers/dreamina-worker.js";
import {
  autoRepairBlockedGroup,
  generateEpisodePrompts,
  generateEpisodeStoryboard,
  ingestDraftMarkdown,
  recheckAndIngestDraft,
  retimeGroupAndRecheck,
  updateGroupPromptAndRecheck,
} from "../workers/skill-runner.js";
import {
  cancelBatchRun,
  getProjectBatchStatus,
  startBatchRun,
  type BatchMode,
} from "../workers/batch-runner.js";

function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  return "application/octet-stream";
}

function createJob(db: StudioDb, type: string, epUid?: string, groupUid?: string): string {
  const jobId = `JOB_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  db.prepare(
    "INSERT INTO jobs (job_id, type, ep_uid, group_uid, status) VALUES (?, ?, ?, ?, 'RUNNING')",
  ).run(jobId, type, epUid || null, groupUid || null);
  sseHub.broadcast("job:updated", { job_id: jobId, type, ep_uid: epUid, status: "RUNNING" });
  return jobId;
}

function finishJob(db: StudioDb, jobId: string, ok: boolean, error?: string): void {
  db.prepare(
    "UPDATE jobs SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE job_id = ?",
  ).run(ok ? "SUCCEEDED" : "FAILED", error || null, jobId);
  sseHub.broadcast("job:updated", { job_id: jobId, status: ok ? "SUCCEEDED" : "FAILED", error });
}

export function buildServer(db: StudioDb) {
  const app = Fastify({ bodyLimit: 50 * 1024 * 1024, logger: false });
  app.register(cors, { origin: true });

  const storyboardCharCountCache = new Map<string, { mtimeMs: number; size: number; chars: number }>();
  const unsubSseCache = sseHub.onBroadcast((type, payload) => {
    const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
    const epUid = typeof p.ep_uid === "string" ? p.ep_uid : undefined;
    const projectCode = typeof p.project_code === "string" ? p.project_code : undefined;
    if (
      type === "asset:updated" ||
      type === "storyboard:updated" ||
      type === "prompts:updated" ||
      type === "prompts:locked" ||
      type === "group:status" ||
      type === "timeline:built" ||
      type === "delivery:packaged" ||
      type === "ticket:created" ||
      type === "ticket:updated" ||
      type === "episodes:updated" ||
      type === "project:updated"
    ) {
      invalidateEpisodeDirtyCache(epUid);
      invalidateProjectOutputsCache(projectCode);
      if (type === "asset:updated" || type === "project:updated") {
        invalidateGlobalAssetsCache(projectCode);
      }
    }
  });
  app.addHook("onClose", async () => {
    unsubSseCache();
  });

  app.get("/api/health", async () => ({
    ok: true,
    version: "0.1.0",
    features: ["issues-batch-v2"],
    ts: new Date().toISOString(),
  }));

  app.get("/api/events", async (_req, reply) => {
    sseHub.addClient(reply);
    return reply;
  });

  // Stream local/NAS images & mp4 files with Range support (compatible with CSP 127.0.0.1:*)
  app.get<{ Querystring: { path?: string } }>("/api/media", async (req, reply) => {
    const target = req.query.path;
    if (!target || !fs.existsSync(target)) {
      return reply.code(404).send({ error: "Media file not found" });
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) return reply.code(404).send({ error: "Not a file" });

    const mime = mimeTypeForPath(target);
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
        reply.code(206).headers({
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(end - start + 1),
          "Content-Type": mime,
        });
        return reply.send(fs.createReadStream(target, { start, end }));
      }
    }
    reply.headers({
      "Content-Length": String(stat.size),
      "Accept-Ranges": "bytes",
      "Content-Type": mime,
    });
    return reply.send(fs.createReadStream(target));
  });

  // --- LLM Discovery ---
  app.get("/api/llm/providers", async () => getLlmSnapshot());
  app.post("/api/llm/providers/refresh", async () => discoverLlmProviders({ force: true }));
  app.post<{ Body: { selectedId?: string; custom?: CustomLlmConfig } }>(
    "/api/llm/providers/select",
    async (req) => {
      if (req.body.custom) {
        return upsertCustomLlmProvider(req.body.custom);
      }
      if (req.body.selectedId) {
        return selectLlmProvider(req.body.selectedId);
      }
      return getLlmSnapshot();
    },
  );

  // --- Dreamina Status & Models ---
  app.get("/api/dreamina/status", async () => getDreaminaAccountStatus());
  app.get<{ Querystring: { refresh?: string } }>("/api/dreamina/models", async (req) =>
    listDreaminaVideoModels(req.query.refresh === "1"),
  );
  app.get("/api/dreamina/canvases", async (_req, reply) => {
    try {
      return { ok: true, items: await listDreaminaCanvases() };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Projects ---
  app.get("/api/projects", async () => {
    const projects = db.prepare("SELECT * FROM projects ORDER BY updated_at DESC").all() as ProjectRow[];
    if (projects.length === 0) return [];

    const epGateRows = db
      .prepare("SELECT project_code, current_gate, COUNT(*) AS cnt FROM episodes GROUP BY project_code, current_gate")
      .all() as Array<{ project_code: string; current_gate: string; cnt: number }>;
    const epByProj = new Map<string, { total: number; gates: Record<string, number> }>();
    for (const row of epGateRows) {
      let entry = epByProj.get(row.project_code);
      if (!entry) {
        entry = { total: 0, gates: {} };
        epByProj.set(row.project_code, entry);
      }
      entry.total += row.cnt;
      entry.gates[row.current_gate] = (entry.gates[row.current_gate] || 0) + row.cnt;
    }

    const ticketRows = db
      .prepare(
        "SELECT e.project_code AS project_code, COUNT(*) AS cnt FROM review_tickets rt JOIN episodes e ON rt.ep_uid = e.ep_uid WHERE rt.status = 'OPEN' GROUP BY e.project_code",
      )
      .all() as Array<{ project_code: string; cnt: number }>;
    const ticketsByProj = new Map(ticketRows.map((r) => [r.project_code, r.cnt]));

    return projects.map((p) => {
      const epInfo = epByProj.get(p.project_code);
      return {
        ...p,
        project_dir: getProjectDir(p),
        episode_count: epInfo?.total ?? 0,
        gate_counts: epInfo?.gates ?? {},
        open_tickets: ticketsByProj.get(p.project_code) ?? 0,
      };
    });
  });

  app.post<{ Body: Parameters<typeof createProject>[1] }>("/api/projects", async (req, reply) => {
    try {
      const res = createProject(db, req.body);
      return res.project;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Body: { path: string } }>("/api/projects/mount", async (req, reply) => {
    try {
      const res = mountExistingProject(db, req.body.path);
      return res.project;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { code: string } }>("/api/projects/:code", async (req, reply) => {
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(req.params.code) as ProjectRow | undefined;
    if (!proj) return reply.code(404).send({ error: "项目不存在" });
    const rawEpisodes = db
      .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
      .all(req.params.code) as EpisodeRow[];
    const groupStats = db
      .prepare(
        `SELECT ep_uid,
                COUNT(*) as groups_count,
                COALESCE(SUM(CASE WHEN status = 'BLOCKED' THEN 1 ELSE 0 END), 0) as blocked_groups_count,
                COALESCE(SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END), 0) as dirty_groups_count
         FROM draw_groups
         WHERE ep_uid IN (SELECT ep_uid FROM episodes WHERE project_code = ?)
         GROUP BY ep_uid`,
      )
      .all(req.params.code) as Array<{
      ep_uid: string;
      groups_count: number;
      blocked_groups_count: number;
      dirty_groups_count: number;
    }>;
    const statsByEp = new Map(groupStats.map((g) => [g.ep_uid, g]));

    const episodes = rawEpisodes.map((ep) => {
      const epDir = getEpisodeDir(proj, ep.episode_id);
      const sbPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
      let sbChars = 0;
      try {
        const st = fs.statSync(sbPath);
        if (st.isFile()) {
          const cached = storyboardCharCountCache.get(sbPath);
          if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            sbChars = cached.chars;
          } else {
            sbChars = fs.readFileSync(sbPath, "utf-8").trim().length;
            storyboardCharCountCache.set(sbPath, { mtimeMs: st.mtimeMs, size: st.size, chars: sbChars });
          }
        }
      } catch {
        sbChars = 0;
      }
      const st = statsByEp.get(ep.ep_uid);
      return {
        ...ep,
        has_storyboard: sbChars >= 50,
        storyboard_chars: sbChars,
        groups_count: st?.groups_count ?? 0,
        blocked_groups_count: st?.blocked_groups_count ?? 0,
        dirty_groups_count: st?.dirty_groups_count ?? 0,
      };
    });

    const assets = syncGlobalAssetsFromDisk(db, req.params.code, { maxAgeMs: 2500 });
    return { project: { ...proj, project_dir: getProjectDir(proj) }, episodes, global_assets: assets };
  });

  // --- Script Split & Episodes ---
  app.post<{
    Params: { code: string };
    Body: { text: string; pattern?: string; commit?: boolean };
  }>("/api/projects/:code/scripts/split", async (req, reply) => {
    try {
      const preview = previewSplitScript(req.body.text || "", req.body.pattern);
      if (!req.body.commit) {
        return { preview };
      }
      const episodes = commitSplitScripts(db, req.params.code, preview);
      return { preview, episodes };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { epUid: string } }>("/api/episodes/:epUid", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "分集不存在" });
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;

    const dirtyCheck = recomputeEpisodeDirtyState(db, req.params.epUid, { maxAgeMs: 2000 });
    const projectDir = getProjectDir(proj);
    const epDir = ensureEpisodeDirs(projectDir, ep.episode_id);
    const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
    const storyboardPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
    const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");

    const scriptText = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8") : "";
    const storyboardText = fs.existsSync(storyboardPath) ? fs.readFileSync(storyboardPath, "utf-8") : "";
    const draftText = fs.existsSync(draftPath) ? fs.readFileSync(draftPath, "utf-8") : "";

    const assets = (
      db
        .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ? ORDER BY status DESC, category, tag_name")
        .all(proj.project_code, ep.episode_id) as AssetRow[]
    ).map((a) => ({
      ...a,
      abs_path: a.rel_path ? (path.isAbsolute(a.rel_path) ? a.rel_path : path.join(projectDir, a.rel_path)) : null,
    }));

    const groups = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(req.params.epUid) as DrawGroupRow[];

    const takes = (
      db
        .prepare(
          "SELECT vt.* FROM video_takes vt JOIN draw_groups dg ON vt.group_uid = dg.group_uid WHERE dg.ep_uid = ? ORDER BY vt.take_num ASC",
        )
        .all(req.params.epUid) as Array<Record<string, unknown>>
    ).map((t) => ({
      ...t,
      abs_path: t.rel_file_path ? path.join(epDir, String(t.rel_file_path)) : null,
    }));

    const tickets = db
      .prepare("SELECT * FROM review_tickets WHERE ep_uid = ? ORDER BY created_at DESC")
      .all(req.params.epUid);

    const bundlePath = resolveEpisodeFile(epDir, ep.episode_id, "timeline_bundle");

    return {
      episode: ep,
      project: { ...proj, project_dir: projectDir },
      script_text: scriptText,
      storyboard_text: storyboardText,
      draft_text: draftText,
      bundle_path: fs.existsSync(bundlePath) ? bundlePath : null,
      dirty_check: dirtyCheck,
      assets,
      groups,
      takes,
      tickets,
    };
  });

  app.put<{ Params: { epUid: string }; Body: { script_text: string } }>(
    "/api/episodes/:epUid/script",
    async (req, reply) => {
      const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
      if (!ep) return reply.code(404).send({ error: "分集不存在" });
      const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
      const epDir = ensureEpisodeDirs(getProjectDir(proj), ep.episode_id);
      const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
      fs.writeFileSync(scriptPath, req.body.script_text || "", "utf-8");
      const md5 = computeStringMd5(req.body.script_text || "");
      db.prepare(
        "UPDATE episodes SET script_md5 = ?, script_word_count = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
      ).run(md5, (req.body.script_text || "").length, ep.ep_uid);
      return { ok: true, script_md5: md5 };
    },
  );

  // --- Assets ---
  app.get<{ Params: { code: string } }>("/api/projects/:code/assets", async (req, reply) => {
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(req.params.code) as ProjectRow | undefined;
    if (!proj) return reply.code(404).send({ error: "项目不存在" });
    const projectDir = getProjectDir(proj);
    const list = syncGlobalAssetsFromDisk(db, req.params.code);
    return list.map((a) => ({
      ...a,
      abs_path: a.rel_path ? (path.isAbsolute(a.rel_path) ? a.rel_path : path.join(projectDir, a.rel_path)) : null,
    }));
  });

  app.post<{
    Params: { code: string };
    Body: Omit<Parameters<typeof registerAssetFile>[1], "project_code">;
  }>("/api/projects/:code/assets", async (req, reply) => {
    try {
      return registerAssetFile(db, { ...req.body, project_code: req.params.code });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: { dir_path: string };
  }>("/api/projects/:code/assets/link-dir", async (req, reply) => {
    try {
      return linkExternalAssetsDir(db, req.params.code, req.body?.dir_path || "");
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { assetUid: string };
    Body: { script_alias?: string; voice_profile?: string; status?: "READY" | "MISSING" | "EXEMPT" };
  }>("/api/assets/:assetUid", async (req, reply) => {
    const asset = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(req.params.assetUid) as AssetRow | undefined;
    if (!asset) return reply.code(404).send({ error: "资产不存在" });
    db.prepare(
      `UPDATE assets SET
         script_alias = COALESCE(?, script_alias),
         voice_profile = COALESCE(?, voice_profile),
         status = COALESCE(?, status),
         updated_at = CURRENT_TIMESTAMP
       WHERE asset_uid = ?`,
    ).run(req.body.script_alias ?? null, req.body.voice_profile ?? null, req.body.status ?? null, req.params.assetUid);
    return db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(req.params.assetUid);
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/assets/scan", async (req, reply) => {
    try {
      return scanEpisodeAssets(db, req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { global_asset_uid: string; script_alias?: string };
  }>("/api/episodes/:epUid/assets/map", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "分集不存在" });
    const gAsset = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(req.body.global_asset_uid) as
      | AssetRow
      | undefined;
    if (!gAsset) return reply.code(404).send({ error: "全本资产不存在" });

    const uid = `${ep.project_code}_${ep.episode_id}_${gAsset.tag_name.replace(/^@/, "")}`;
    db.prepare(
      `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, voice_profile, rel_path, file_md5, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(asset_uid) DO UPDATE SET
         rel_path=excluded.rel_path, file_md5=excluded.file_md5, status=excluded.status, updated_at=CURRENT_TIMESTAMP`,
    ).run(
      uid,
      ep.project_code,
      ep.episode_id,
      gAsset.category,
      gAsset.tag_name,
      req.body.script_alias || gAsset.script_alias,
      gAsset.voice_profile,
      gAsset.rel_path,
      gAsset.file_md5,
      gAsset.status,
    );
    if (req.body.script_alias) {
      db.prepare(
        "DELETE FROM assets WHERE project_code = ? AND episode_id = ? AND script_alias = ? AND status = 'MISSING'",
      ).run(ep.project_code, ep.episode_id, req.body.script_alias);
    }
    writeEpisodeManifest(db, ep.ep_uid);
    return { ok: true, asset: db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(uid) };
  });

  app.post<{ Params: { code: string } }>("/api/projects/:code/assets/lock-all", async (req, reply) => {
    try {
      return lockAllProjectEpisodeAssets(db, req.params.code);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/assets/lock", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "分集不存在" });
    const missing = (
      db
        .prepare("SELECT COUNT(*) as c FROM assets WHERE project_code = ? AND episode_id = ? AND status = 'MISSING'")
        .get(ep.project_code, ep.episode_id) as { c: number }
    ).c;
    if (missing > 0) {
      return reply.code(400).send({ error: `尚有 ${missing} 个缺失资产未处理，无法锁定本集白名单` });
    }
    writeEpisodeManifest(db, ep.ep_uid);
    db.prepare(
      "UPDATE episodes SET current_gate = 'STAGE_1_ASSETS_LOCKED', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND current_gate = 'STAGE_0_INIT'",
    ).run(ep.ep_uid);
    return { ok: true };
  });

  // --- Prompts & Storyboard Runner ---
  app.put<{ Params: { epUid: string }; Body: { storyboard_text: string } }>(
    "/api/episodes/:epUid/storyboard",
    async (req, reply) => {
      const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
      if (!ep) return reply.code(404).send({ error: "分集不存在" });
      const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
      const epDir = ensureEpisodeDirs(getProjectDir(proj), ep.episode_id);
      const storyboardPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
      fs.writeFileSync(storyboardPath, req.body?.storyboard_text || "", "utf-8");
      sseHub.broadcast("storyboard:updated", { ep_uid: ep.ep_uid, storyboardPath });
      return { ok: true, storyboardPath };
    },
  );

  app.post<{
    Params: { epUid: string };
    Body: { providerId?: string; extraInstruction?: string };
  }>("/api/episodes/:epUid/storyboard/generate", async (req, reply) => {
    const jobId = createJob(db, "STORYBOARD_SCRIPT", req.params.epUid);
    try {
      const res = await generateEpisodeStoryboard(db, {
        epUid: req.params.epUid,
        providerId: req.body?.providerId,
        extraInstruction: req.body?.extraInstruction,
        jobId,
      });
      finishJob(db, jobId, true);
      return { ok: true, jobId, ...res };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      return reply.code(400).send({ error: msg, jobId });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { capacity?: 15 | 30; providerId?: string; groupGid?: string; extraInstruction?: string };
  }>("/api/episodes/:epUid/prompts/generate", async (req, reply) => {
    const jobId = createJob(db, "STORYBOARD_PROMPT", req.params.epUid, req.body?.groupGid);
    try {
      if (req.body?.capacity) {
        db.prepare("UPDATE episodes SET capacity_override = ? WHERE ep_uid = ?").run(
          req.body.capacity,
          req.params.epUid,
        );
      }
      const res = await generateEpisodePrompts(db, {
        epUid: req.params.epUid,
        capacity: req.body?.capacity,
        providerId: req.body?.providerId,
        groupGid: req.body?.groupGid,
        extraInstruction: req.body?.extraInstruction,
        jobId,
      });
      finishJob(db, jobId, true);
      return { ok: true, jobId, ...res };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      return reply.code(400).send({ error: msg, jobId });
    }
  });

  app.post<{ Params: { epUid: string }; Body: { draft_text: string; run_check?: boolean } }>(
    "/api/episodes/:epUid/prompts/parse",
    async (req, reply) => {
      try {
        if (req.body.run_check) {
          return await recheckAndIngestDraft(db, req.params.epUid, req.body.draft_text || "");
        }
        return ingestDraftMarkdown(db, req.params.epUid, req.body.draft_text || "");
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.patch<{
    Params: { groupUid: string };
    Body: { prompt_text?: string; model?: string; resolution?: string; target_takes?: number; seconds?: number };
  }>("/api/groups/:groupUid", async (req, reply) => {
    const g = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid) as
      | DrawGroupRow
      | undefined;
    if (!g) return reply.code(404).send({ error: "单元不存在" });

    if (
      req.body.prompt_text !== undefined &&
      /【G[1-9][0-9]*｜[0-9]+(?:\.[0-9]+)?秒｜[1-9][0-9]*:[1-9][0-9]*】/.test(req.body.prompt_text)
    ) {
      if (
        req.body.model !== undefined ||
        req.body.resolution !== undefined ||
        req.body.target_takes !== undefined
      ) {
        db.prepare(
          `UPDATE draw_groups SET
             model = COALESCE(?, model),
             resolution = COALESCE(?, resolution),
             target_takes = COALESCE(?, target_takes),
             updated_at = CURRENT_TIMESTAMP
           WHERE group_uid = ?`,
        ).run(
          req.body.model ?? null,
          req.body.resolution ?? null,
          req.body.target_takes ?? null,
          req.params.groupUid,
        );
      }
      try {
        return await updateGroupPromptAndRecheck(db, req.params.groupUid, req.body.prompt_text, req.body.seconds);
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    }

    const newPrompt = req.body.prompt_text ?? g.prompt_text;
    const newHash = computeStringMd5(newPrompt);
    db.prepare(
      `UPDATE draw_groups SET
         prompt_text = ?,
         model = COALESCE(?, model),
         resolution = COALESCE(?, resolution),
         target_takes = COALESCE(?, target_takes),
         seconds = COALESCE(?, seconds),
         h_group = ?,
         status = CASE WHEN h_draw_recorded IS NOT NULL THEN 'DIRTY' ELSE 'LOCKED' END,
         dirty_reason = CASE WHEN h_draw_recorded IS NOT NULL THEN '提示词/参数已修改' ELSE NULL END,
         updated_at = CURRENT_TIMESTAMP
       WHERE group_uid = ?`,
    ).run(
      newPrompt,
      req.body.model ?? null,
      req.body.resolution ?? null,
      req.body.target_takes ?? null,
      req.body.seconds ?? null,
      newHash,
      req.params.groupUid,
    );
    recomputeEpisodeDirtyState(db, g.ep_uid);
    return db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid);
  });

  app.post<{ Params: { groupUid: string }; Body: { locked?: boolean } }>(
    "/api/groups/:groupUid/lock",
    async (req, reply) => {
      const g = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid) as
        | DrawGroupRow
        | undefined;
      if (!g) return reply.code(404).send({ error: "单元不存在" });
      if (req.body?.locked !== false && g.status === "BLOCKED") {
        return reply.code(400).send({ error: `单元 ${g.gid} 存在拦截问题（${g.dirty_reason}），请先修复` });
      }
      const lockedVal = req.body?.locked === false ? 0 : 1;
      db.prepare("UPDATE draw_groups SET human_locked = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?").run(
        lockedVal,
        req.params.groupUid,
      );
      return db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid);
    },
  );

  app.post<{
    Params: { groupUid: string };
    Body: { shotDurations: number[] };
  }>("/api/groups/:groupUid/retime", async (req, reply) => {
    try {
      if (!Array.isArray(req.body?.shotDurations) || req.body.shotDurations.length === 0) {
        return reply.code(400).send({ error: "请提供有效的 shotDurations 数组" });
      }
      return await retimeGroupAndRecheck(db, req.params.groupUid, req.body.shotDurations);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/prompts/lock-all", async (req, reply) => {
    const blocked = db
      .prepare("SELECT gid FROM draw_groups WHERE ep_uid = ? AND status = 'BLOCKED'")
      .all(req.params.epUid) as Array<{ gid: string }>;
    if (blocked.length > 0) {
      return reply
        .code(400)
        .send({ error: `存在未修复的阻塞单元 (${blocked.map((b) => b.gid).join(", ")})，无法锁本` });
    }
    db.prepare("UPDATE draw_groups SET human_locked = 1, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
      req.params.epUid,
    );
    db.prepare(
      "UPDATE episodes SET current_gate = 'STAGE_2_PROMPTS_LOCKED', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
    ).run(req.params.epUid);
    writeEpisodeStateSnapshot(db, req.params.epUid);
    sseHub.broadcast("prompts:locked", { ep_uid: req.params.epUid });
    return { ok: true };
  });

  // --- Batch Storyboards & Prompts ---
  app.get<{ Params: { code: string } }>("/api/projects/:code/batch/status", async (req, reply) => {
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(req.params.code) as ProjectRow | undefined;
    if (!proj) return reply.code(404).send({ error: "项目不存在" });
    return getProjectBatchStatus(req.params.code);
  });

  app.post<{
    Params: { code: string };
    Body: {
      mode: BatchMode;
      epUids?: string[];
      capacity?: 15 | 30;
      concurrency?: number;
      skipExisting?: boolean;
      extraInstruction?: string;
      providerId?: string;
    };
  }>("/api/projects/:code/batch/start", async (req, reply) => {
    const mode = req.body?.mode || "pipeline";
    const jobId = createJob(db, `BATCH_${String(mode).toUpperCase()}`);
    try {
      const { state } = startBatchRun(
        db,
        {
          projectCode: req.params.code,
          mode,
          epUids: req.body?.epUids,
          capacity: req.body?.capacity,
          concurrency: req.body?.concurrency,
          skipExisting: req.body?.skipExisting,
          extraInstruction: req.body?.extraInstruction,
          providerId: req.body?.providerId,
          jobId,
        },
        {
          onFinishJob: (jid, ok, err) => finishJob(db, jid, ok, err),
        },
      );
      return { ok: true, jobId, batch: state };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      const code = msg.includes("已有正在执行") ? 409 : 400;
      return reply.code(code).send({ error: msg, jobId });
    }
  });

  app.post<{ Params: { code: string; batchId: string } }>(
    "/api/projects/:code/batch/:batchId/cancel",
    async (req, reply) => {
      try {
        const batch = cancelBatchRun(req.params.batchId);
        return { ok: true, batch };
      } catch (e) {
        return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  // --- Project Issues & Batch Modifications ---
  app.get<{ Params: { code: string } }>("/api/projects/:code/issues", async (req, reply) => {
    try {
      return getProjectIssuesReport(db, req.params.code);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{
    Params: { code: string };
    Body: Parameters<typeof batchFixMissingAsset>[2];
  }>("/api/projects/:code/batch/fix-missing-asset", async (req, reply) => {
    try {
      return await batchFixMissingAsset(db, req.params.code, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: Parameters<typeof batchFixUnboundTag>[2];
  }>("/api/projects/:code/batch/fix-unbound-tag", async (req, reply) => {
    try {
      return await batchFixUnboundTag(db, req.params.code, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: Parameters<typeof batchReplaceProjectText>[2];
  }>("/api/projects/:code/batch/replace-text", async (req, reply) => {
    try {
      return await batchReplaceProjectText(db, req.params.code, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: Parameters<typeof batchRecheckProject>[2];
  }>("/api/projects/:code/batch/recheck", async (req, reply) => {
    try {
      return await batchRecheckProject(db, req.params.code, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { code: string } }>(
    "/api/projects/:code/batch/auto-fix",
    async (req, reply) => {
      try {
        return await batchAutoFixSafeIssues(db, req.params.code);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
      }
    },
  );

  app.post<{
    Params: { code: string };
    Body: Parameters<typeof batchRepairGroupsWithAi>[2];
  }>("/api/projects/:code/batch/ai-repair", async (req, reply) => {
    const jobId = createJob(db, "BATCH_AI_REPAIR");
    try {
      const res = await batchRepairGroupsWithAi(db, req.params.code, req.body);
      finishJob(db, jobId, res.ok, res.ok ? undefined : "部分集数 AI 修复失败");
      return res;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      return reply.code(400).send({ error: msg, jobId });
    }
  });

  // --- Dreamina Draw ---
  app.patch<{
    Params: { epUid: string };
    Body: {
      model?: string;
      resolution?: string;
      target_takes?: number;
      credit_ceiling_per_take?: number;
      aspect_ratio?: string;
    };
  }>("/api/episodes/:epUid/draw/settings", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "分集不存在" });

    db.prepare(
      `UPDATE projects SET
         default_model = COALESCE(?, default_model),
         resolution = COALESCE(?, resolution),
         default_takes_per_group = COALESCE(?, default_takes_per_group),
         credit_ceiling_per_take = COALESCE(?, credit_ceiling_per_take),
         aspect_ratio = COALESCE(?, aspect_ratio),
         updated_at = CURRENT_TIMESTAMP
       WHERE project_code = ?`,
    ).run(
      req.body?.model ?? null,
      req.body?.resolution ?? null,
      req.body?.target_takes ?? null,
      req.body?.credit_ceiling_per_take ?? null,
      req.body?.aspect_ratio ?? null,
      ep.project_code,
    );

    const upd = db
      .prepare(
        `UPDATE draw_groups SET
           model = COALESCE(?, model),
           resolution = COALESCE(?, resolution),
           target_takes = COALESCE(?, target_takes),
           aspect = COALESCE(?, aspect),
           updated_at = CURRENT_TIMESTAMP
         WHERE ep_uid = ? AND status != 'SYNCED'`,
      )
      .run(
        req.body?.model ?? null,
        req.body?.resolution ?? null,
        req.body?.target_takes ?? null,
        req.body?.aspect_ratio ?? null,
        ep.ep_uid,
      );

    sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
    sseHub.broadcast("group:status", { ep_uid: ep.ep_uid });
    const project = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
    return { ok: true, project, updatedGroupsCount: upd.changes };
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/draw/verify-canvas", async (req, reply) => {
    try {
      return await verifyEpisodeCanvasNodes(db, req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string }; Body: { canvasId: string } }>(
    "/api/episodes/:epUid/draw/bind-canvas",
    async (req, reply) => {
      try {
        return await bindEpisodeBatchCanvas(db, req.params.epUid, req.body?.canvasId || "");
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{
    Params: { epUid: string };
    Body: { autoRepair?: boolean; autoLock?: boolean };
  }>("/api/episodes/:epUid/draw/stage-batch", async (req, reply) => {
    const jobId = createJob(db, "DREAMINA_STAGE_BATCH", req.params.epUid);
    try {
      const summary = await stageEpisodeBatchCanvas(db, req.params.epUid, {
        autoRepair: req.body?.autoRepair ?? true,
        autoLock: req.body?.autoLock ?? true,
        repairBlockedGroup: (guid) => autoRepairBlockedGroup(db, guid),
      });
      finishJob(
        db,
        jobId,
        summary.totalFailed === 0,
        summary.totalFailed > 0 ? `${summary.totalFailed} 个单元搭建/修复未完成` : undefined,
      );
      return { ok: true, jobId, ...summary };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      return reply.code(400).send({ error: msg, jobId });
    }
  });

  app.post<{ Params: { groupUid: string } }>("/api/groups/:groupUid/auto-repair", async (req, reply) => {
    try {
      const result = await autoRepairBlockedGroup(db, req.params.groupUid);
      return { ok: true, ...result };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { code: string } }>(
    "/api/projects/:code/draw/stage-all-batches/status",
    async (req, reply) => {
      try {
        return {
          ok: true,
          run: getStageAllBatchesStatus(req.params.code),
          batches: listProjectCanvasBatches(db, req.params.code),
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
      }
    },
  );

  app.post<{
    Params: { code: string };
    Body: { autoRepair?: boolean; autoLock?: boolean };
  }>("/api/projects/:code/draw/stage-all-batches", async (req, reply) => {
    const jobId = createJob(db, "DREAMINA_STAGE_ALL");
    try {
      const run = startStageAllBatches(db, req.params.code, {
        autoRepair: req.body?.autoRepair ?? true,
        autoLock: req.body?.autoLock ?? true,
        jobId,
        repairBlockedGroup: (guid) => autoRepairBlockedGroup(db, guid),
        onFinishJob: (jid, ok, err) => finishJob(db, jid, ok, err),
      });
      return { ok: true, jobId, run };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      const code = msg.includes("已有正在执行") ? 409 : 400;
      return reply.code(code).send({ error: msg, jobId });
    }
  });

  app.post<{ Params: { code: string } }>(
    "/api/projects/:code/draw/stage-all-batches/cancel",
    async (req, reply) => {
      try {
        const run = cancelStageAllBatches(req.params.code);
        return { ok: true, run };
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{ Params: { code: string }; Body: { autoCleanDeleted?: boolean } }>(
    "/api/projects/:code/draw/audit-canvases",
    async (req, reply) => {
      try {
        const report = await auditProjectCanvases(db, req.params.code, {
          autoCleanDeleted: req.body?.autoCleanDeleted ?? true,
        });
        return { ok: true, report };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
      }
    },
  );

  app.post<{
    Params: { epUid: string };
    Body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean };
  }>("/api/episodes/:epUid/draw/start", async (req, reply) => {
    const targetGroups = req.body?.groupUids?.length
      ? (db
          .prepare(
            `SELECT * FROM draw_groups WHERE ep_uid = ? AND group_uid IN (${req.body.groupUids
              .map(() => "?")
              .join(",")}) ORDER BY order_index ASC`,
          )
          .all(req.params.epUid, ...req.body.groupUids) as DrawGroupRow[])
      : (db
          .prepare(
            "SELECT * FROM draw_groups WHERE ep_uid = ? AND human_locked = 1 AND status != 'SYNCED' ORDER BY order_index ASC",
          )
          .all(req.params.epUid) as DrawGroupRow[]);

    if (targetGroups.length === 0) {
      return reply.code(400).send({ error: "没有需要抽卡的已锁本单元（请先在步骤2点击锁本放行）" });
    }

    const jobType = req.body?.dryRun
      ? "DREAMINA_DRY_RUN"
      : req.body?.stageOnly
        ? "DREAMINA_STAGE"
        : "DREAMINA_DRAW";
    const jobId = createJob(db, jobType, req.params.epUid);
    const results: Array<{ group_uid: string; ok: boolean; error?: string; dryRunReports?: unknown[] }> = [];

    for (const g of targetGroups) {
      try {
        const res = await runDrawForGroup(db, g.group_uid, {
          dryRun: req.body?.dryRun,
          stageOnly: req.body?.stageOnly,
        });
        results.push({ group_uid: g.group_uid, ok: true, dryRunReports: res.dryRunReports });
      } catch (e) {
        results.push({
          group_uid: g.group_uid,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const anyFailed = results.some((r) => !r.ok);
    const awaiting = (
      db
        .prepare("SELECT COUNT(*) as c FROM draw_groups WHERE ep_uid = ? AND status = 'AWAITING_APPROVAL'")
        .get(req.params.epUid) as { c: number }
    ).c;
    if (!req.body?.dryRun && !req.body?.stageOnly && !anyFailed && awaiting === 0) {
      db.prepare(
        "UPDATE episodes SET current_gate = 'STAGE_3_TAKES_READY', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND current_gate IN ('STAGE_0_INIT','STAGE_1_ASSETS_LOCKED','STAGE_2_PROMPTS_LOCKED')",
      ).run(req.params.epUid);
    }
    finishJob(db, jobId, !anyFailed, anyFailed ? "部分单元抽卡失败，请查看状态卡片" : undefined);
    return { ok: !anyFailed, jobId, results };
  });

  app.post<{ Params: { groupUid: string } }>("/api/groups/:groupUid/draw-extra", async (req, reply) => {
    const jobId = createJob(db, "DREAMINA_DRAW_EXTRA", undefined, req.params.groupUid);
    try {
      const res = await runDrawForGroup(db, req.params.groupUid, { extraTake: true });
      finishJob(db, jobId, true);
      return { ok: true, jobId, takes: res.takes };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      finishJob(db, jobId, false, msg);
      return reply.code(400).send({ error: msg, jobId });
    }
  });

  app.post<{ Params: { takeUid: string }; Body: { creditCeiling?: number } }>(
    "/api/takes/:takeUid/approve",
    async (req, reply) => {
      try {
        const take = await approveAndResumeTake(db, req.params.takeUid, req.body?.creditCeiling);
        return { ok: true, take };
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.patch<{
    Params: { takeUid: string };
    Body: { is_recommended?: number; timeline_role?: "MAIN_V1" | "STANDBY_TRACK" | "DISCARDED"; trim_in_sec?: number; trim_out_sec?: number | null };
  }>("/api/takes/:takeUid", async (req, reply) => {
    const existing = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(req.params.takeUid) as
      | { take_uid: string; group_uid: string }
      | undefined;
    if (!existing) return reply.code(404).send({ error: "Take 不存在" });

    if (req.body.timeline_role === "MAIN_V1") {
      db.prepare("UPDATE video_takes SET timeline_role = 'STANDBY_TRACK' WHERE group_uid = ? AND timeline_role = 'MAIN_V1'").run(
        existing.group_uid,
      );
    }

    db.prepare(
      `UPDATE video_takes SET
         is_recommended = COALESCE(?, is_recommended),
         timeline_role = COALESCE(?, timeline_role),
         trim_in_sec = COALESCE(?, trim_in_sec),
         trim_out_sec = CASE WHEN ? IS NOT NULL THEN ? ELSE trim_out_sec END
       WHERE take_uid = ?`,
    ).run(
      req.body.is_recommended ?? null,
      req.body.timeline_role ?? null,
      req.body.trim_in_sec ?? null,
      req.body.trim_out_sec !== undefined ? 1 : null,
      req.body.trim_out_sec ?? null,
      req.params.takeUid,
    );
    return db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(req.params.takeUid);
  });

  // --- Timeline & Export ---
  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/timeline/build", async (req, reply) => {
    try {
      return await buildEpisodeTimeline(db, req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string }; Body: { format?: "fcpxml" | "xmeml" } }>(
    "/api/episodes/:epUid/timeline/export",
    async (req, reply) => {
      try {
        return await exportEpisodeTimeline(db, req.params.epUid, req.body?.format || "fcpxml");
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{
    Body: {
      epUid: string;
      groupUid?: string;
      takeUid?: string;
      mediaPath?: string;
      splitTimeSec: number;
      note?: string;
    };
  }>("/api/timeline/tail-patch", async (req, reply) => {
    try {
      return await createTailPatch(db, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { autoTrim?: boolean; autoSelectBestTake?: boolean; generateSrt?: boolean; forceRetrim?: boolean };
  }>("/api/episodes/:epUid/timeline/smart-build", async (req, reply) => {
    try {
      return await smartAutoRoughCut(db, req.params.epUid, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/timeline/srt", async (req, reply) => {
    try {
      return generateEpisodeSrt(db, req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { goal?: AiEditGoal; customInstruction?: string; providerId?: string };
  }>("/api/episodes/:epUid/timeline/ai-plan", async (req, reply) => {
    try {
      return await generateAiEditPlan(db, req.params.epUid, {
        goal: req.body?.goal || "tighten_pacing",
        customInstruction: req.body?.customInstruction,
        providerId: req.body?.providerId,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { actions: AiEditAction[] };
  }>("/api/episodes/:epUid/timeline/ai-apply", async (req, reply) => {
    try {
      return await applyAiEditPlan(db, req.params.epUid, Array.isArray(req.body?.actions) ? req.body.actions : []);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Codex AI Editing Director (Full CLI capabilities: vision, sandbox, resume, schema) ---
  app.get<{ Params: { epUid: string } }>("/api/episodes/:epUid/director/session", async (req, reply) => {
    try {
      return await getCodexDirectorSession(req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      goal?: AiEditGoal;
      message?: string;
      sandboxMode?: CodexSandboxMode;
      attachFrames?: boolean;
      resetSession?: boolean;
      model?: string;
      reasoningEffort?: string;
    };
  }>("/api/episodes/:epUid/director/chat", async (req, reply) => {
    try {
      return await runCodexDirectorTurn(db, req.params.epUid, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/director/reset", async (req, reply) => {
    try {
      return resetCodexDirectorSession(req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Phase 3: Delivery QC & One-Click Packaging ---
  app.get<{ Params: { epUid: string } }>("/api/episodes/:epUid/delivery/qc", async (req, reply) => {
    try {
      return runEpisodeDeliveryQc(db, req.params.epUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      includeMp4?: boolean;
      includeSrt?: boolean;
      includeFcpxml?: boolean;
      includeXmeml?: boolean;
      force?: boolean;
    };
  }>("/api/episodes/:epUid/delivery/package", async (req, reply) => {
    try {
      return await packageEpisodeDelivery(db, req.params.epUid, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Review Tickets & Jobs ---
  app.get<{ Querystring: { epUid?: string } }>("/api/tickets", async (req) => {
    if (req.query.epUid) {
      return db
        .prepare("SELECT * FROM review_tickets WHERE ep_uid = ? ORDER BY created_at DESC")
        .all(req.query.epUid);
    }
    return db.prepare("SELECT * FROM review_tickets ORDER BY created_at DESC LIMIT 50").all();
  });

  app.post<{
    Body: {
      epUid: string;
      groupUid?: string;
      mediaPath?: string;
      timecode?: string;
      reasonCategory?: "DRAW_DEFECT" | "TAIL_PATCH_15S" | "PROMPT_ISSUE" | "ASSET_MISSING" | "EDIT_PACING";
      comment: string;
    };
  }>("/api/tickets", async (req) => {
    let targetGroupUid = req.body.groupUid || null;
    if (!targetGroupUid && req.body.mediaPath) {
      const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.body.epUid) as EpisodeRow | undefined;
      const proj = ep
        ? (db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined)
        : undefined;
      if (ep && proj) {
        const epDir = getEpisodeDir(proj, ep.episode_id);
        const norm = path.resolve(req.body.mediaPath).toLowerCase();
        const takes = db
          .prepare("SELECT vt.* FROM video_takes vt JOIN draw_groups dg ON vt.group_uid = dg.group_uid WHERE dg.ep_uid = ?")
          .all(req.body.epUid) as Array<{ group_uid: string; rel_file_path: string | null }>;
        const hit = takes.find(
          (t) => t.rel_file_path && path.resolve(path.join(epDir, t.rel_file_path)).toLowerCase() === norm,
        );
        if (hit) targetGroupUid = hit.group_uid;
      }
    }

    const ticketId = `TK_${Date.now()}`;
    db.prepare(
      `INSERT INTO review_tickets (ticket_id, ep_uid, group_uid, timecode, reason_category, comment, status)
       VALUES (?, ?, ?, ?, ?, ?, 'OPEN')`,
    ).run(
      ticketId,
      req.body.epUid,
      targetGroupUid,
      req.body.timecode || null,
      req.body.reasonCategory || "DRAW_DEFECT",
      req.body.comment,
    );

    if (targetGroupUid && (req.body.reasonCategory === "DRAW_DEFECT" || req.body.reasonCategory === "PROMPT_ISSUE")) {
      db.prepare(
        "UPDATE draw_groups SET status = 'DIRTY', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
      ).run(`剪辑打回: ${req.body.comment}`, targetGroupUid);
    }
    sseHub.broadcast("ticket:created", { ticket_id: ticketId, ep_uid: req.body.epUid });
    return db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(ticketId);
  });

  app.patch<{ Params: { id: string }; Body: { status: "OPEN" | "RESOLVED" } }>(
    "/api/tickets/:id",
    async (req) => {
      db.prepare("UPDATE review_tickets SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?").run(
        req.body.status,
        req.params.id,
      );
      const updated = db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(req.params.id);
      sseHub.broadcast("ticket:updated", { ticket_id: req.params.id });
      return updated;
    },
  );

  app.post<{ Body: CreateStructuredTicketInput }>("/api/tickets/structured", async (req, reply) => {
    try {
      return await createStructuredReworkTicket(db, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { id: string };
    Body: { providerId?: string; extraInstruction?: string };
  }>("/api/tickets/:id/ai-rewrite", async (req, reply) => {
    try {
      return await aiRewriteTicketPrompt(db, req.params.id, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { id: string };
    Body: { promptText: string };
  }>("/api/tickets/:id/apply-prompt", async (req, reply) => {
    try {
      return await applyTicketPromptAndLock(db, req.params.id, req.body?.promptText || "");
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { id: string };
    Body: { newTakeUid: string };
  }>("/api/tickets/:id/hot-swap", async (req, reply) => {
    try {
      return await hotSwapTakeIntoTimeline(db, req.params.id, req.body?.newTakeUid || "");
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/jobs", async () => {
    return db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 30").all();
  });

  // --- Global Studio Settings, Codex Model Config, Diagnostics & Project Outputs ---
  app.get("/api/studio/settings", async () => loadStudioSettings());

  app.patch<{ Body: Partial<StudioGlobalSettings> }>("/api/studio/settings", async (req, reply) => {
    try {
      const updated = await updateStudioSettings(req.body || {});
      sseHub.broadcast("studio:settings", updated);
      return updated;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/system/codex-config", async () => readCodexConfig());

  app.patch<{ Body: { model?: string; reasoningEffort?: "low" | "medium" | "high" } }>(
    "/api/system/codex-config",
    async (req, reply) => {
      try {
        const updated = updateCodexModel(req.body || {});
        await discoverLlmProviders().catch(() => {});
        return updated;
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.get("/api/system/diagnostics", async () => runEnvironmentDiagnostics());

  app.get<{ Params: { code: string }; Querystring: { force?: string } }>(
    "/api/projects/:code/outputs",
    async (req, reply) => {
      try {
        return scanProjectOutputs(db, req.params.code, { useCache: req.query.force !== "1" });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
      }
    },
  );

  app.get<{ Querystring: { path?: string } }>("/api/system/read-text", async (req, reply) => {
    try {
      return readProjectTextFile(db, req.query.path || "");
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Body: { path?: string } }>("/api/system/reveal-in-explorer", async (req, reply) => {
    const targetPath = req.body?.path?.trim();
    if (!targetPath) return reply.code(400).send({ error: "请提供文件路径" });
    const resolved = path.resolve(targetPath);
    if (!isPathInsideProjectRoots(db, resolved)) {
      return reply.code(403).send({ error: "仅允许打开已登记短剧项目目录内的路径" });
    }
    if (!fs.existsSync(resolved)) {
      return reply.code(404).send({ error: "路径不存在" });
    }
    try {
      const stat = fs.statSync(resolved);
      if (process.platform === "win32") {
        const args = stat.isDirectory() ? [resolved] : [`/select,${resolved}`];
        const child = execFile("explorer.exe", args, { windowsHide: false });
        child.unref();
      } else if (process.platform === "darwin") {
        const args = stat.isDirectory() ? [resolved] : ["-R", resolved];
        const child = execFile("open", args);
        child.unref();
      } else {
        const dir = stat.isDirectory() ? resolved : path.dirname(resolved);
        const child = execFile("xdg-open", [dir]);
        child.unref();
      }
      return { ok: true, path: resolved };
    } catch (e) {
      return reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  return app;
}

export async function startServer(port = Number(process.env.PORT || 17890)) {
  const db = initDatabase();
  const settings = loadStudioSettings();
  await discoverLlmProviders().catch(() => {});
  if (settings.defaultLlmProviderId) {
    await selectLlmProvider(settings.defaultLlmProviderId).catch(() => {});
  }
  const app = buildServer(db);
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`[MagicLight AI Studio Sidecar] listening on http://127.0.0.1:${port}`);
  return { app, db };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isEntrypoint) {
  startServer().catch((err) => {
    console.error("Failed to start sidecar:", err);
    process.exit(1);
  });
}
