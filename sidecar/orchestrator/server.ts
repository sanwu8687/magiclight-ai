import { execFile } from "node:child_process";
import cors from "@fastify/cors";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sidecarPkg from "../package.json" with { type: "json" };
import {
  batchDeleteAssetRecords,
  commitSplitScripts,
  createCreativeItem,
  createProject,
  deleteAssetRecord,
  deleteProject,
  ensureEpisodeDirs,
  harvestFrameFromTake,
  inferAssetLayer,
  invalidateGlobalAssetsCache,
  linkExternalAssetsDir,
  lockAllProjectEpisodeAssets,
  mountExistingProject,
  previewSplitScript,
  registerAssetFile,
  scanEpisodeAssets,
  syncGlobalAssetsFromDisk,
  updateProject,
  writeEpisodeManifest,
  type UpdateProjectInput,
} from "./asset-manager.js";
import { initDatabase, type StudioDb } from "./db.js";
import { parseDraftMarkdown } from "./draft-parser.js";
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
  buildMcpConfigSnapshot,
  installMcpConfig,
  type McpClientTarget,
} from "./mcp-config.js";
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
  isAllowedMediaPath,
  isPathInsideProjectRoots,
  readProjectTextFile,
  scanProjectOutputs,
} from "./project-outputs.js";
import {
  loadStudioSettings,
  readCodexConfig,
  runEnvironmentDiagnostics,
  sanitizeStudioSettingsForApi,
  updateCodexModel,
  updateStudioSettings,
  type StudioGlobalSettings,
} from "./studio-settings.js";
import {
  applyAiEditPlan,
  generateAiEditPlan,
  generateEpisodeSrt,
  getFfmpegBinary,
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
import type {
  AssetCategory,
  AssetRow,
  CreativeBatchMode,
  CreativeBatchRunState,
  CreativeBlueprint,
  CreativeSourceType,
  DirectVideoChannel,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
  RoleCastingEntry,
  MatrixFissionVariantInput,
  VideoGenMode,
  VideoProxyPreset,
  VisionEngineMode,
  AiEngineType,
} from "./types.js";
import {
  activateAiEngine,
  createCustomEngine,
  deleteCustomEngine,
  detectHardwareProfile,
  getEngineCenterOverview,
  seedDefaultAiEngines,
  testAiEngine,
  updateEngineConfig,
} from "./engine-center.js";
import {
  cancelTrackedTask,
  clearCompletedTasks,
  createTrackedJob,
  enqueueBackgroundTask,
  finishTrackedJob,
  getTaskCenterSnapshot,
  recoverInterruptedJobs,
  bindJobProgressListener,
  type CreateTrackedJobOpts,
  type TaskQueueGroup,
} from "./task-center.js";
import {
  analyzeVideoAnalysisGroup,
  applyVideoAnalysisToEpisode,
  batchCreateEpisodesFromVideoAnalyses,
  batchExpandVideoAnalysisProposals,
  clearVideoAnalysisProposals,
  deleteProjectVideoAnalysis,
  deleteVideoAnalysisProposal,
  getProjectVideoAnalysis,
  ideateVideoAnalysisProposals,
  importProjectVideos,
  listProjectVideoAnalyses,
  patchVideoAnalysisGroupSegments,
  preprocessVideoAnalysisGroup,
  recaptionVideoAnalysisGroup,
  retranscribeVideoAnalysisGroup,
  saveTemplateFromVideoAnalysis,
  updateProjectVideoAnalysisMeta,
  type VideoRemixAngle,
} from "./video-library.js";
import {
  cancelEngineDeployJob,
  getEngineDeployJob,
  listEngineDeployJobs,
  preflightEngineDeploy,
  startEngineDeploy,
} from "../workers/engine-deployer.js";
import { detectLocalAiTools } from "../workers/local-asr.js";
import {
  batchCreateCreativesFromCombos,
  deleteProjectScriptLibrary,
  importProjectScriptLibrary,
  listProjectScriptEpisodes,
  recommendScriptEpisodeCombos,
} from "./script-library.js";
import { remixAssetWithDreamina, type RemixAssetParams } from "../workers/asset-remixer.js";
import {
  cancelCreativeBatchRun,
  getCreativeBatchStatus,
  startCreativeBatchRun,
} from "../workers/creative-batch-runner.js";
import {
  applyRoleCastingToGroups,
  applyTemplateToEpisode,
  autoPrecastEpisodeRoles,
  batchExpandProposals,
  clearScriptProposals,
  cloneCreativeWithAssetSwap,
  compileManualCreativeBrief,
  compileStoryboardToPrompts,
  deleteCreativeTemplate,
  deleteScriptProposal,
  draftAssetGenerationPrompt,
  expandProposalToBlueprint,
  generateMissingCastingAssets,
  generateShotMissingAsset,
  ideateFromManualBrief,
  ideateFromScript,
  listCreativeTemplates,
  loadCreativeCategories,
  remixEpisodeFromTemplate,
  saveBlueprintAndGroups,
  saveCreativeTemplateFromEpisode,
  stripEpisodePromptGlosses,
} from "../workers/creative-planner.js";
import {
  analyzeReferenceVideoToBlueprint,
  patchReferenceVideoSegments,
  probeAndSegmentReferenceVideo,
  recaptionReferenceVideoLocal,
  remixBlueprintWithSlots,
  retranscribeReferenceVideo,
} from "../workers/video-analyzer.js";
import {
  approveAndResumeTake,
  auditProjectCanvases,
  batchPushProjectEpisodesToDreamina,
  bindEpisodeBatchCanvas,
  cancelStageAllBatches,
  exportDeliveryTakes,
  getDreaminaAccountStatus,
  getStageAllBatchesStatus,
  listDreaminaCanvases,
  listDreaminaVideoModels,
  listProjectCanvasBatches,
  pushCreativeMatrixToDreamina,
  runDrawForGroup,
  stageEpisodeBatchCanvas,
  startCanvasAutoSyncPoller,
  startStageAllBatches,
  syncEpisodeTakesFromCanvas,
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
import {
  cancelAutopilotRun,
  getAutopilotRun,
  hydrateAutopilotRunsFromDb,
  listAutopilotRuns,
  resumeAutopilotRun,
  startAutopilotRun,
  type AutopilotStopStage,
  type StartAutopilotParams,
} from "../workers/autopilot-runner.js";

const execFileAsync = promisify(execFile);

function attachAssetAbsPath(proj: ProjectRow, a: AssetRow): AssetRow & { abs_path: string | null } {
  const projectDir = getProjectDir(proj);
  return {
    ...a,
    abs_path: a.rel_path ? (path.isAbsolute(a.rel_path) ? a.rel_path : path.join(projectDir, a.rel_path)) : null,
  };
}

function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  return "application/octet-stream";
}

function createJob(
  db: StudioDb,
  type: string,
  epUid?: string,
  groupUid?: string,
  extra?: Partial<CreateTrackedJobOpts>,
): string {
  return createTrackedJob(db, {
    type,
    epUid,
    groupUid,
    ...extra,
  });
}

function finishJob(db: StudioDb, jobId: string, ok: boolean, error?: string): void {
  finishTrackedJob(db, jobId, ok, { error });
}

function wantsAsyncTask(req: { query?: unknown; body?: unknown }): boolean {
  const q = req.query as Record<string, unknown> | undefined;
  const b = req.body as Record<string, unknown> | undefined;
  return q?.async === "1" || q?.async === "true" || b?.async === true;
}

async function runOrEnqueueTask<T>(
  db: StudioDb,
  req: { query?: unknown; body?: unknown },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  opts: CreateTrackedJobOpts & {
    queueGroup?: TaskQueueGroup;
    refreshEvents?: Array<"episodes" | "assets" | "prompts" | "templates" | "storyboard" | "delivery" | "video-library">;
  },
  runner: (ctx: { jobId: string }) => Promise<T>,
) {
  if (wantsAsyncTask(req)) {
    return enqueueBackgroundTask(db, opts, async ({ jobId }) => runner({ jobId }));
  }
  const jobId = createTrackedJob(db, opts);
  try {
    const res = await runner({ jobId });
    finishTrackedJob(db, jobId, true);
    if (res && typeof res === "object" && !Array.isArray(res)) {
      return { ok: true, jobId, ...(res as Record<string, unknown>) };
    }
    return { ok: true, jobId, data: res };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    finishTrackedJob(db, jobId, false, { error: msg });
    return reply.code(400).send({ error: msg, jobId });
  }
}

function isAllowedCorsOrigin(origin?: string): boolean {
  if (!origin) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (/^(tauri|https?):\/\/(localhost|tauri\.localhost)(:\d+)?$/i.test(origin)) return true;
  return false;
}

export function buildServer(db: StudioDb) {
  hydrateAutopilotRunsFromDb(db);
  recoverInterruptedJobs(db);
  seedDefaultAiEngines(db);
  const app = Fastify({ bodyLimit: 200 * 1024 * 1024, logger: false });
  app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedCorsOrigin(origin)),
  });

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
      type === "project:updated" ||
      type === "project:deleted"
    ) {
      invalidateEpisodeDirtyCache(epUid);
      invalidateProjectOutputsCache(projectCode);
      if (type === "asset:updated" || type === "project:updated" || type === "project:deleted") {
        invalidateGlobalAssetsCache(projectCode);
      }
    }
  });
  const unsubJobProgress = bindJobProgressListener(db);
  app.addHook("onClose", async () => {
    unsubSseCache();
    unsubJobProgress();
  });

  app.get("/api/health", async () => ({
    ok: true,
    version: sidecarPkg.version,
    features: ["issues-batch-v2"],
    ts: new Date().toISOString(),
  }));

  app.get("/api/events", async (_req, reply) => {
    sseHub.addClient(reply);
    return reply;
  });

  // Stream local/NAS images & mp4 files with Range + FFmpeg thumbnail cache support (compatible with CSP 127.0.0.1:*)
  app.get<{ Querystring: { path?: string; thumb?: string } }>("/api/media", async (req, reply) => {
    const target = req.query.path;
    if (!target || !isAllowedMediaPath(db, target)) {
      return reply.code(403).send({ error: "仅允许访问已登记项目或已关联资产目录内的媒体文件" });
    }
    if (!fs.existsSync(target)) {
      return reply.code(404).send({ error: "Media file not found" });
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) return reply.code(404).send({ error: "Not a file" });

    const mime = mimeTypeForPath(target);
    if (req.query.thumb === "1" && mime.startsWith("image/")) {
      try {
        const thumbDir = path.join(os.tmpdir(), "opentake_media_thumbs");
        fs.mkdirSync(thumbDir, { recursive: true });
        const key = computeStringMd5(`${path.resolve(target)}|${stat.mtimeMs}|${stat.size}`);
        const thumbPath = path.join(thumbDir, `${key}.jpg`);
        if (!fs.existsSync(thumbPath)) {
          await execFileAsync(
            getFfmpegBinary(),
            [
              "-y",
              "-loglevel",
              "error",
              "-i",
              target,
              "-frames:v",
              "1",
              "-vf",
              "scale='min(360,iw)':-2",
              "-q:v",
              "4",
              thumbPath,
            ],
            { timeout: 10_000, windowsHide: true },
          );
        }
        if (fs.existsSync(thumbPath)) {
          const tStat = fs.statSync(thumbPath);
          reply.headers({
            "Content-Length": String(tStat.size),
            "Content-Type": "image/jpeg",
            "Cache-Control": "public, max-age=86400",
          });
          return reply.send(fs.createReadStream(thumbPath));
        }
      } catch {
        // Fall through to original stream if FFmpeg thumbnail generation fails
      }
    }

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
      ...(mime.startsWith("image/") ? { "Cache-Control": "public, max-age=300" } : {}),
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

  // --- Creative Categories, Creatives & Asset Remix ---
  app.get("/api/creative/categories", async () => loadCreativeCategories());

  app.post<{
    Params: { code: string };
    Body: {
      title: string;
      category_id?: string;
      source_type?: CreativeSourceType;
      brief_text?: string;
      source_video_path?: string | null;
      template_id?: string | null;
      blueprint?: CreativeBlueprint | null;
    };
  }>("/api/projects/:code/creatives", async (req, reply) => {
    try {
      const ep = createCreativeItem(db, req.params.code, req.body);
      if (req.body.blueprint && Array.isArray(req.body.blueprint.beats) && req.body.blueprint.beats.length > 0) {
        saveBlueprintAndGroups(db, ep.ep_uid, req.body.blueprint);
        return db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid);
      }
      return ep;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { epUid: string };
    Body: {
      title?: string;
      category_id?: string;
      source_type?: CreativeSourceType;
      blueprint_json?: string;
    };
  }>("/api/episodes/:epUid/creative", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "创意单不存在" });
    db.prepare(
      `UPDATE episodes SET
         title = COALESCE(?, title),
         category_id = COALESCE(?, category_id),
         source_type = COALESCE(?, source_type),
         blueprint_json = COALESCE(?, blueprint_json),
         updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid = ?`,
    ).run(
      req.body.title ?? null,
      req.body.category_id ?? null,
      req.body.source_type ?? null,
      req.body.blueprint_json ?? null,
      req.params.epUid,
    );
    const updated = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid);
    sseHub.broadcast("episodes:updated", { project_code: ep.project_code, ep_uid: ep.ep_uid });
    return updated;
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      briefText: string;
      categoryId?: string;
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
      extraInstruction?: string;
    };
  }>("/api/episodes/:epUid/creative/compile", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "CREATIVE_COMPILE", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        compileManualCreativeBrief(db, {
          epUid: req.params.epUid,
          briefText: req.body?.briefText || "",
          categoryId: req.body?.categoryId,
          targetTotalSeconds: req.body?.targetTotalSeconds,
          defaultBeatSeconds: req.body?.defaultBeatSeconds,
          selectedAssetUids: req.body?.selectedAssetUids,
          storyboardOnly: req.body?.storyboardOnly,
          dialogueLanguage: req.body?.dialogueLanguage,
          providerId: req.body?.providerId,
          extraInstruction: req.body?.extraInstruction,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { code: string };
    Body: Omit<RemixAssetParams, "projectCode" | "jobId">;
  }>("/api/projects/:code/assets/remix", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      {
        type: "ASSET_REMIX",
        projectCode: req.params.code,
        groupUid: req.body?.bindGroupUid,
        refreshEvents: ["assets", "episodes"],
      },
      ({ jobId }) =>
        remixAssetWithDreamina(db, {
          ...req.body,
          projectCode: req.params.code,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      seconds?: number;
      video_mode?: VideoGenMode;
      prompt_text?: string;
      title?: string;
      visual_desc?: string;
      camera_move?: string;
      audio_narration?: string;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
      bindings_json?: string;
    };
  }>("/api/episodes/:epUid/groups/add", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "创意单或分集不存在" });
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;

    const existing = db
      .prepare("SELECT gid, order_index FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(ep.ep_uid) as Array<{ gid: string; order_index: number }>;
    let maxIdx = 0;
    let maxGNum = 0;
    for (const row of existing) {
      maxIdx = Math.max(maxIdx, row.order_index || 0);
      const m = row.gid.match(/^G(\d+)/i);
      if (m) maxGNum = Math.max(maxGNum, Number(m[1]));
    }
    const gid = `G${maxGNum + 1}`;
    const groupUid = `${ep.ep_uid}_${gid}`;
    const seconds = Math.max(4, Math.min(30, Number(req.body?.seconds) || 10));
    const hasExplicitPrompt = req.body?.prompt_text !== undefined;
    const promptText = hasExplicitPrompt
      ? (req.body.prompt_text || "").trim()
      : `${gid} 镜头动态描述与运镜调度`;
    const videoMode: VideoGenMode = req.body?.video_mode || "first_frame";
    const bindingsJson = req.body?.bindings_json || "[]";
    const shotTitle = req.body?.title?.trim() || gid;
    const shotCamera = req.body?.camera_move?.trim() || "稳定运镜";
    const shotVisual = req.body?.visual_desc?.trim() || promptText || "";
    const shotAudio = req.body?.audio_narration?.trim() || "";
    const shotsJson = JSON.stringify([
      {
        num: 1,
        start: 0,
        end: seconds,
        position: shotTitle,
        camera: shotCamera,
        performance: shotVisual,
        lines: shotAudio ? [shotAudio] : [],
      },
    ]);

    db.prepare(
      `INSERT INTO draw_groups (
         group_uid, ep_uid, gid, order_index, seconds, aspect, model, resolution,
         video_mode, keyframe_asset_uid, endframe_asset_uid, bindings_json, shots_json,
         prompt_text, target_takes, h_group, status, human_locked
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      groupUid,
      ep.ep_uid,
      gid,
      maxIdx + 1,
      seconds,
      proj.aspect_ratio || "9:16",
      proj.default_model || "seedance_2.5",
      proj.resolution || "720P",
      videoMode,
      req.body?.keyframe_asset_uid || null,
      req.body?.endframe_asset_uid || null,
      bindingsJson,
      shotsJson,
      promptText,
      proj.default_takes_per_group || 1,
      computeStringMd5(`${promptText}||${seconds}||${videoMode}`),
      promptText ? "LOCKED" : "SYNCED",
      promptText ? 1 : 0,
    );

    if (ep.blueprint_json) {
      try {
        const bp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
        const beats = Array.isArray(bp.beats) ? [...bp.beats] : [];
        beats.push({
          gid,
          seconds,
          title: shotTitle,
          visual_desc: shotVisual,
          camera_move: shotCamera,
          audio_narration: shotAudio,
          keyframe_prompt: "",
          video_prompt: promptText,
          bound_asset_tags: [],
          recommended_video_mode: videoMode,
        });
        bp.beats = beats;
        if (!promptText) bp.stage = "STORYBOARD_DRAFT";
        db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
          JSON.stringify(bp),
          ep.ep_uid,
        );
      } catch {
        // ignore blueprint parse issues
      }
    }

    if (promptText) {
      db.prepare(
        `UPDATE episodes SET
           current_gate = CASE WHEN current_gate IN ('STAGE_0_INIT', 'STAGE_1_ASSETS_LOCKED') THEN 'STAGE_2_PROMPTS_LOCKED' ELSE current_gate END,
           updated_at = CURRENT_TIMESTAMP
         WHERE ep_uid = ?`,
      ).run(ep.ep_uid);
    }

    writeEpisodeStateSnapshot(db, ep.ep_uid);
    sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
    return db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(groupUid);
  });

  app.delete<{ Params: { groupUid: string } }>("/api/groups/:groupUid", async (req, reply) => {
    const g = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid) as
      | DrawGroupRow
      | undefined;
    if (!g) return reply.code(404).send({ error: "单元不存在" });
    db.prepare("UPDATE review_tickets SET group_uid = NULL WHERE group_uid = ?").run(req.params.groupUid);
    db.prepare("DELETE FROM draw_groups WHERE group_uid = ?").run(req.params.groupUid);
    writeEpisodeStateSnapshot(db, g.ep_uid);
    sseHub.broadcast("group:status", { ep_uid: g.ep_uid, group_uid: g.group_uid, deleted: true });
    return { ok: true, group_uid: req.params.groupUid };
  });

  // --- Phase 2 & 3: Reference Video Analysis, Templates, Script Extension, Clone & Harvest ---
  app.post<{
    Params: { epUid: string };
    Body: {
      videoPath?: string;
      base64Data?: string;
      filename?: string;
      skipAsr?: boolean;
      asrModelSize?: string;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
    };
  }>("/api/episodes/:epUid/creative/reference-video", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "VIDEO_SEGMENT", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      async ({ jobId }) => ({
        analysis_meta: await probeAndSegmentReferenceVideo(db, req.params.epUid, {
          ...(req.body || {}),
          jobId,
        }),
      }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: { sensitivity?: "standard" | "high"; modelSize?: string };
  }>("/api/episodes/:epUid/creative/reference-video/retranscribe", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "VIDEO_RETRANSCRIBE", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      async ({ jobId }) => ({
        analysis_meta: await retranscribeReferenceVideo(db, req.params.epUid, {
          sensitivity: req.body?.sensitivity,
          modelSize: req.body?.modelSize,
          jobId,
        }),
      }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: { ollamaModel?: string };
  }>("/api/episodes/:epUid/creative/reference-video/recaption", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "VIDEO_LOCAL_CAPTION", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      async ({ jobId }) => ({
        analysis_meta: await recaptionReferenceVideoLocal(db, req.params.epUid, {
          ollamaModel: req.body?.ollamaModel,
          jobId,
        }),
      }),
    ),
  );

  app.patch<{
    Params: { epUid: string };
    Body: { updates: Array<{ index: number; transcript?: string; visual_caption?: string }> };
  }>("/api/episodes/:epUid/creative/reference-video/segments", async (req, reply) => {
    try {
      const analysis_meta = patchReferenceVideoSegments(db, req.params.epUid, req.body?.updates || []);
      return { ok: true, analysis_meta };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Project Video Analysis Library (项目级视频反推组 + 批量表格工作台) ---
  app.get<{ Params: { code: string } }>("/api/projects/:code/video-analyses", async (req, reply) => {
    try {
      return { items: listProjectVideoAnalyses(db, req.params.code) };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: {
      items?: Array<{
        title?: string;
        videoPath?: string;
        base64Data?: string;
        filename?: string;
        categoryId?: string;
      }>;
      folderPath?: string;
      categoryId?: string;
    };
  }>("/api/projects/:code/video-analyses/import", async (req, reply) => {
    try {
      return await importProjectVideos(db, req.params.code, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { vaUid: string };
    Body: { title?: string; category_id?: string };
  }>("/api/video-analyses/:vaUid", async (req, reply) => {
    try {
      return { ok: true, item: updateProjectVideoAnalysisMeta(db, req.params.vaUid, req.body || {}) };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{ Params: { vaUid: string } }>("/api/video-analyses/:vaUid", async (req, reply) => {
    try {
      return deleteProjectVideoAnalysis(db, req.params.vaUid);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { vaUid: string };
    Body: { updates: Array<{ index: number; transcript?: string; visual_caption?: string }> };
  }>("/api/video-analyses/:vaUid/segments", async (req, reply) => {
    try {
      const item = patchVideoAnalysisGroupSegments(db, req.params.vaUid, req.body?.updates || []);
      return { ok: true, item };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: {
      skipAsr?: boolean;
      asrModelSize?: string;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
    };
  }>("/api/video-analyses/:vaUid/preprocess", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_GROUP_PREPROCESS",
          projectCode: group.project_code,
          title: `[${group.title}] 本机视频预处理（拉片+ASR+识图）`,
          queueGroup: req.body?.runLocalVision === false ? "media" : "vision",
          refreshEvents: ["video-library"],
        },
        async ({ jobId }) => ({
          item: await preprocessVideoAnalysisGroup(db, req.params.vaUid, { ...(req.body || {}), jobId }),
        }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: { sensitivity?: "standard" | "high"; modelSize?: string };
  }>("/api/video-analyses/:vaUid/retranscribe", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_GROUP_RETRANSCRIBE",
          projectCode: group.project_code,
          title: `[${group.title}] 本机重新识别语音`,
          refreshEvents: ["video-library"],
        },
        async ({ jobId }) => ({
          item: await retranscribeVideoAnalysisGroup(db, req.params.vaUid, { ...(req.body || {}), jobId }),
        }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: { ollamaModel?: string };
  }>("/api/video-analyses/:vaUid/recaption", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_GROUP_RECAPTION",
          projectCode: group.project_code,
          title: `[${group.title}] 本机 Ollama 逐段识图`,
          refreshEvents: ["video-library"],
        },
        async ({ jobId }) => ({
          item: await recaptionVideoAnalysisGroup(db, req.params.vaUid, { ...(req.body || {}), jobId }),
        }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: {
      categoryId?: string;
      extraInstruction?: string;
      providerId?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      ollamaModel?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      skipAsr?: boolean;
      runLocalVision?: boolean;
      autoCreateEpisode?: boolean;
    };
  }>("/api/video-analyses/:vaUid/analyze", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      const needsGpuQueue =
        !group.analysis_meta?.segments?.length ||
        req.body?.visionEngine === "ollama_local" ||
        (req.body?.visionEngine === "hybrid_local_ollama" &&
          group.analysis_meta.segments.some((s) => !s.visual_caption?.trim()));
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_GROUP_ANALYZE",
          projectCode: group.project_code,
          title: `[${group.title}] AI 反推分镜脚本`,
          queueGroup: needsGpuQueue ? "vision" : "llm",
          refreshEvents: req.body?.autoCreateEpisode ? ["video-library", "episodes"] : ["video-library"],
        },
        ({ jobId }) => analyzeVideoAnalysisGroup(db, req.params.vaUid, { ...(req.body || {}), jobId }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: {
      vaUids: string[];
      action: "preprocess" | "analyze";
      skipAsr?: boolean;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      providerId?: string;
      categoryId?: string;
      extraInstruction?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      autoCreateEpisode?: boolean;
    };
  }>("/api/projects/:code/video-analyses/batch-queue", async (req, reply) => {
    try {
      const body = req.body || ({} as typeof req.body);
      const vaUids = Array.isArray(body.vaUids) ? body.vaUids.filter(Boolean) : [];
      if (vaUids.length === 0) {
        return reply.code(400).send({ error: "请先选择至少 1 条视频反推组" });
      }
      const action = body.action === "preprocess" ? "preprocess" : "analyze";
      const queuedTasks: unknown[] = [];

      for (const vaUid of vaUids) {
        const group = getProjectVideoAnalysis(db, vaUid);
        if (group.project_code !== req.params.code) continue;

        if (action === "preprocess") {
          const accepted = enqueueBackgroundTask(
            db,
            {
              type: "VIDEO_GROUP_PREPROCESS",
              projectCode: group.project_code,
              title: `[${group.title}] 本机视频预处理（拉片+ASR+识图）`,
              queueGroup: body.runLocalVision === false ? "media" : "vision",
              refreshEvents: ["video-library"],
            },
            ({ jobId }) =>
              preprocessVideoAnalysisGroup(db, vaUid, {
                skipAsr: body.skipAsr,
                asrSensitivity: body.asrSensitivity,
                runLocalVision: body.runLocalVision,
                ollamaModel: body.ollamaModel,
                jobId,
              }),
          );
          db.prepare("UPDATE project_video_analyses SET last_job_id = ? WHERE va_uid = ?").run(accepted.jobId, vaUid);
          queuedTasks.push(accepted.task);
        } else {
          const needsGpuQueue =
            !group.analysis_meta?.segments?.length ||
            body.visionEngine === "ollama_local" ||
            (body.visionEngine === "hybrid_local_ollama" &&
              group.analysis_meta.segments.some((s) => !s.visual_caption?.trim()));
          const accepted = enqueueBackgroundTask(
            db,
            {
              type: "VIDEO_GROUP_ANALYZE",
              projectCode: group.project_code,
              title: `[${group.title}] AI 反推分镜脚本`,
              queueGroup: needsGpuQueue ? "vision" : "llm",
              refreshEvents: body.autoCreateEpisode ? ["video-library", "episodes"] : ["video-library"],
            },
            ({ jobId }) =>
              analyzeVideoAnalysisGroup(db, vaUid, {
                categoryId: body.categoryId || group.category_id,
                extraInstruction: body.extraInstruction,
                providerId: body.providerId,
                visionEngine: body.visionEngine,
                videoProxyPreset: body.videoProxyPreset,
                videoKeepAudio: body.videoKeepAudio,
                directVideoChannel: body.directVideoChannel,
                ollamaModel: body.ollamaModel,
                selectedAssetUids: body.selectedAssetUids,
                storyboardOnly: body.storyboardOnly !== false,
                skipAsr: body.skipAsr,
                runLocalVision: body.runLocalVision,
                autoCreateEpisode: body.autoCreateEpisode,
                jobId,
              }),
          );
          db.prepare("UPDATE project_video_analyses SET last_job_id = ? WHERE va_uid = ?").run(accepted.jobId, vaUid);
          queuedTasks.push(accepted.task);
        }
      }

      sseHub.broadcast("video-library:updated", { project_code: req.params.code });
      return { ok: true, queuedCount: queuedTasks.length, tasks: queuedTasks };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: { epUid: string; selectedAssetUids?: string[] };
  }>("/api/video-analyses/:vaUid/apply-to-episode", async (req, reply) => {
    try {
      return {
        ok: true,
        ...applyVideoAnalysisToEpisode(db, req.params.vaUid, req.body?.epUid || "", {
          selectedAssetUids: req.body?.selectedAssetUids,
        }),
      };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: { vaUids: string[]; selectedAssetUids?: string[]; categoryId?: string };
  }>("/api/projects/:code/video-analyses/batch-create-episodes", async (req, reply) => {
    try {
      return batchCreateEpisodesFromVideoAnalyses(db, req.params.code, req.body || { vaUids: [] });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: {
      count?: number;
      angles?: VideoRemixAngle[];
      categoryId?: string;
      dialogueLanguage?: string;
      selectedAssetUids?: string[];
      extraInstruction?: string;
      replaceExisting?: boolean;
      dryRun?: boolean;
      providerId?: string;
    };
  }>("/api/video-analyses/:vaUid/ideate-proposals", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_IDEATE_PROPOSALS",
          projectCode: group.project_code,
          title: `[${group.title}] 发散多套二创方案`,
          queueGroup: "llm",
          refreshEvents: ["video-library"],
        },
        ({ jobId }) =>
          ideateVideoAnalysisProposals(db, req.params.vaUid, {
            ...(req.body || {}),
            jobId,
          }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{
    Params: { vaUid: string; proposalId: string };
  }>("/api/video-analyses/:vaUid/proposals/:proposalId", async (req, reply) => {
    try {
      return deleteVideoAnalysisProposal(db, req.params.vaUid, req.params.proposalId);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{
    Params: { vaUid: string };
  }>("/api/video-analyses/:vaUid/proposals", async (req, reply) => {
    try {
      return clearVideoAnalysisProposals(db, req.params.vaUid);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: {
      proposalIds: string[];
      selectedAssetUids?: string[];
      categoryId?: string;
      defaultBeatSeconds?: number;
      dialogueLanguage?: string;
      providerId?: string;
    };
  }>("/api/video-analyses/:vaUid/batch-expand-proposals", async (req, reply) => {
    try {
      const group = getProjectVideoAnalysis(db, req.params.vaUid);
      return await runOrEnqueueTask(
        db,
        req,
        reply,
        {
          type: "VIDEO_BATCH_EXPAND_PROPOSALS",
          projectCode: group.project_code,
          title: `[${group.title}] 批量展开二创单 (${req.body?.proposalIds?.length || 0} 套)`,
          queueGroup: "llm",
          refreshEvents: ["video-library", "episodes"],
        },
        ({ jobId }) =>
          batchExpandVideoAnalysisProposals(db, req.params.vaUid, {
            ...(req.body || { proposalIds: [] }),
            jobId,
          }),
      );
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { vaUid: string };
    Body: { name?: string; description?: string; tags?: string[] };
  }>("/api/video-analyses/:vaUid/save-template", async (req, reply) => {
    try {
      const tpl = saveTemplateFromVideoAnalysis(db, req.params.vaUid, req.body || {});
      return { ok: true, template: tpl };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      categoryId?: string;
      extraInstruction?: string;
      providerId?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      ollamaModel?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
    };
  }>("/api/episodes/:epUid/creative/analyze-video", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "VIDEO_ANALYZE", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        analyzeReferenceVideoToBlueprint(db, {
          epUid: req.params.epUid,
          categoryId: req.body?.categoryId,
          extraInstruction: req.body?.extraInstruction,
          providerId: req.body?.providerId,
          visionEngine: req.body?.visionEngine,
          videoProxyPreset: req.body?.videoProxyPreset,
          videoKeepAudio: req.body?.videoKeepAudio,
          directVideoChannel: req.body?.directVideoChannel,
          ollamaModel: req.body?.ollamaModel,
          selectedAssetUids: req.body?.selectedAssetUids,
          storyboardOnly: req.body?.storyboardOnly,
          jobId,
        }),
    ),
  );

  app.patch<{
    Params: { epUid: string; gid: string };
    Body: {
      title?: string;
      visual_desc?: string;
      camera_move?: string;
      audio_narration?: string;
      seconds?: number;
      video_mode?: VideoGenMode;
      prompt_text?: string;
      bindings_json?: string;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
    };
  }>("/api/episodes/:epUid/creative/beat/:gid", async (req, reply) => {
    const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as EpisodeRow | undefined;
    if (!ep) return reply.code(404).send({ error: "创意单不存在" });
    const g = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? AND gid = ?")
      .get(req.params.epUid, req.params.gid) as DrawGroupRow | undefined;
    if (!g) return reply.code(404).send({ error: `未找到镜头 ${req.params.gid}` });

    const body = req.body || {};
    const nextSeconds =
      typeof body.seconds === "number" ? Math.max(4, Math.min(30, Math.round(body.seconds))) : g.seconds;
    const nextVideoMode = body.video_mode || g.video_mode || "multimodal_ref";
    const nextPrompt = body.prompt_text !== undefined ? body.prompt_text : g.prompt_text;

    let nextBindingsJson = body.bindings_json !== undefined ? body.bindings_json : g.bindings_json;
    let parsedMultiShotsJson: string | null = null;
    if (body.prompt_text !== undefined) {
      const allAssets = db
        .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL) AND status = 'READY'")
        .all(ep.project_code, ep.episode_id) as AssetRow[];
      if (nextPrompt.includes("【逐镜画面与声音】")) {
        const parsedMulti = parseDraftMarkdown(nextPrompt, 30, allAssets);
        if (parsedMulti.groups.length > 0) {
          const pg = parsedMulti.groups[0];
          if (pg.shots.length > 0) {
            parsedMultiShotsJson = JSON.stringify(pg.shots);
          }
          if (body.bindings_json === undefined && pg.bindings.length > 0) {
            nextBindingsJson = JSON.stringify(pg.bindings);
          }
        }
      }
      if (body.bindings_json === undefined && !parsedMultiShotsJson) {
        const byTag = new Map<string, AssetRow>();
        for (const a of allAssets) {
          if (!byTag.has(a.tag_name) || a.episode_id !== null) byTag.set(a.tag_name, a);
        }
        const tagsFound = new Set<string>();
        for (const m of nextPrompt.matchAll(/@([A-Za-z0-9_\u4e00-\u9fa5-]+)/g)) {
          tagsFound.add(`@${m[1]}`);
        }
        const rebuilt = [...tagsFound].map((tag) => {
          const asset = byTag.get(tag);
          return {
            name: tag.replace(/^@/, ""),
            tag,
            duty: asset?.category || "asset",
            file: asset?.rel_path ? path.basename(asset.rel_path) : undefined,
            asset_uid: asset?.asset_uid,
            file_md5: asset?.file_md5,
            missing: !asset,
          };
        });
        nextBindingsJson = JSON.stringify(rebuilt);
      }
    }

    const nextKf = body.keyframe_asset_uid !== undefined ? body.keyframe_asset_uid : g.keyframe_asset_uid;
    const nextEf = body.endframe_asset_uid !== undefined ? body.endframe_asset_uid : g.endframe_asset_uid;

    let prevShots: Array<{ num: number; start: number; end: number; position: string; camera: string; performance: string; lines: string[] }> = [];
    try {
      prevShots = JSON.parse(g.shots_json || "[]") as typeof prevShots;
    } catch {
      prevShots = [];
    }
    const baseShot = prevShots[0] || {
      num: 1,
      start: 0,
      end: nextSeconds,
      position: req.params.gid,
      camera: "稳定推进",
      performance: "",
      lines: [],
    };
    const nextShotTitle = body.title !== undefined ? body.title : baseShot.position;
    const nextShotCamera = body.camera_move !== undefined ? body.camera_move : baseShot.camera;
    const nextShotVisual = body.visual_desc !== undefined ? body.visual_desc : baseShot.performance;
    const nextShotAudio = body.audio_narration !== undefined ? body.audio_narration : (baseShot.lines || []).join("\n");
    const nextShotsJson =
      parsedMultiShotsJson ||
      JSON.stringify([
        {
          num: 1,
          start: 0,
          end: nextSeconds,
          position: nextShotTitle,
          camera: nextShotCamera,
          performance: nextShotVisual,
          lines: nextShotAudio.trim() ? [nextShotAudio.trim()] : [],
        },
      ]);
    const hasPromptText = Boolean(nextPrompt.trim());

    db.prepare(
      `UPDATE draw_groups SET
         seconds = ?,
         video_mode = ?,
         shots_json = ?,
         prompt_text = ?,
         bindings_json = ?,
         keyframe_asset_uid = ?,
         endframe_asset_uid = ?,
         h_group = ?,
         dirty_reason = NULL,
         status = ?,
         human_locked = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE group_uid = ?`,
    ).run(
      nextSeconds,
      nextVideoMode,
      nextShotsJson,
      nextPrompt,
      nextBindingsJson,
      nextKf,
      nextEf,
      computeStringMd5(`${nextPrompt}||${nextSeconds}||${nextVideoMode}`),
      hasPromptText ? "LOCKED" : "SYNCED",
      hasPromptText ? 1 : 0,
      g.group_uid,
    );

    if (ep.blueprint_json) {
      try {
        const bp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
        const parsedBoundTags = (() => {
          try {
            return (JSON.parse(nextBindingsJson || "[]") as Array<{ tag?: string; name?: string }>)
              .map((b) => {
                const raw = b.tag || b.name || "";
                return raw ? (raw.startsWith("@") ? raw : `@${raw}`) : "";
              })
              .filter(Boolean);
          } catch {
            return [];
          }
        })();
        const existingBeats = Array.isArray(bp.beats) ? [...bp.beats] : [];
        const matchIdx = existingBeats.findIndex((b) => b.gid === req.params.gid);
        if (matchIdx >= 0) {
          existingBeats[matchIdx] = {
            ...existingBeats[matchIdx],
            title: body.title !== undefined ? body.title : existingBeats[matchIdx].title,
            visual_desc: body.visual_desc !== undefined ? body.visual_desc : existingBeats[matchIdx].visual_desc,
            camera_move: body.camera_move !== undefined ? body.camera_move : existingBeats[matchIdx].camera_move,
            audio_narration: body.audio_narration !== undefined ? body.audio_narration : existingBeats[matchIdx].audio_narration,
            seconds: nextSeconds,
            recommended_video_mode: nextVideoMode,
            video_prompt: body.prompt_text !== undefined ? nextPrompt : existingBeats[matchIdx].video_prompt,
            bound_asset_tags:
              body.bindings_json !== undefined || body.prompt_text !== undefined
                ? parsedBoundTags
                : existingBeats[matchIdx].bound_asset_tags,
          };
        } else {
          existingBeats.push({
            gid: req.params.gid,
            seconds: nextSeconds,
            title: nextShotTitle,
            visual_desc: nextShotVisual,
            camera_move: nextShotCamera,
            audio_narration: nextShotAudio,
            keyframe_prompt: "",
            video_prompt: nextPrompt,
            bound_asset_tags: parsedBoundTags,
            recommended_video_mode: nextVideoMode,
          });
        }
        bp.beats = existingBeats;
        db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
          JSON.stringify(bp),
          ep.ep_uid,
        );
      } catch {
        // ignore parse failure
      }
    }

    invalidateEpisodeDirtyCache(ep.ep_uid);
    recomputeEpisodeDirtyState(db, ep.ep_uid);
    sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: ep.project_code });
    return db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(g.group_uid);
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      gids?: string[];
      dialogueLanguage?: string;
      providerId?: string;
      extraInstruction?: string;
      dryRun?: boolean;
    };
  }>("/api/episodes/:epUid/creative/compile-prompts", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "COMPILE_PROMPTS", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        compileStoryboardToPrompts(db, {
          epUid: req.params.epUid,
          gids: req.body?.gids,
          dialogueLanguage: req.body?.dialogueLanguage,
          providerId: req.body?.providerId,
          extraInstruction: req.body?.extraInstruction,
          dryRun: req.body?.dryRun,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: { gids?: string[] };
  }>("/api/episodes/:epUid/creative/strip-glosses", async (req, reply) => {
    try {
      return stripEpisodePromptGlosses(db, req.params.epUid, req.body?.gids);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      targetType: "casting_role" | "shot_scene" | "shot_staging";
      roleName?: string;
      roleType?: RoleCastingEntry["role_type"];
      roleDesc?: string;
      gid?: string;
      providerId?: string;
      dryRun?: boolean;
    };
  }>("/api/episodes/:epUid/creative/draft-asset-prompt", async (req, reply) => {
    try {
      return await draftAssetGenerationPrompt(db, {
        epUid: req.params.epUid,
        targetType: req.body?.targetType || "casting_role",
        roleName: req.body?.roleName,
        roleType: req.body?.roleType,
        roleDesc: req.body?.roleDesc,
        gid: req.body?.gid,
        providerId: req.body?.providerId,
        dryRun: req.body?.dryRun,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      gid: string;
      kind: "scene" | "staging";
      customPrompt?: string;
      engine?: "auto" | "ark_seedream" | "dreamina_cli";
      providerId?: string;
      dryRun?: boolean;
    };
  }>("/api/episodes/:epUid/creative/generate-shot-asset", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      {
        type: "SHOT_GENERATE_ASSET",
        epUid: req.params.epUid,
        title: `单镜补图 (${req.body?.gid || ""})`,
        refreshEvents: ["assets", "episodes", "prompts"],
      },
      ({ jobId }) =>
        generateShotMissingAsset(db, {
          epUid: req.params.epUid,
          gid: req.body?.gid || "",
          kind: req.body?.kind === "staging" ? "staging" : "scene",
          customPrompt: req.body?.customPrompt,
          engine: req.body?.engine,
          providerId: req.body?.providerId,
          dryRun: req.body?.dryRun,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      providerId?: string;
      allowCrossDramaFallback?: boolean;
      applyToGroups?: boolean;
      dryRun?: boolean;
    };
  }>("/api/episodes/:epUid/creative/auto-cast", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "AUTO_CAST_ROLES", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        autoPrecastEpisodeRoles(db, {
          epUid: req.params.epUid,
          providerId: req.body?.providerId,
          allowCrossDramaFallback: req.body?.allowCrossDramaFallback,
          applyToGroups: req.body?.applyToGroups,
          dryRun: req.body?.dryRun,
          jobId,
        }),
    ),
  );

  app.put<{
    Params: { epUid: string };
    Body: { casting?: RoleCastingEntry[] };
  }>("/api/episodes/:epUid/creative/casting", async (req, reply) => {
    try {
      const casting = Array.isArray(req.body?.casting) ? req.body.casting : [];
      const res = applyRoleCastingToGroups(db, req.params.epUid, casting);
      return { ok: true, ...res };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      roleNames?: string[];
      customPrompts?: Record<string, string>;
      engine?: "auto" | "ark_seedream" | "dreamina_cli";
      providerId?: string;
      model?: string;
      resolution?: string;
      ratio?: string;
      dryRun?: boolean;
    };
  }>("/api/episodes/:epUid/creative/generate-missing-assets", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "CAST_GENERATE_ASSETS", epUid: req.params.epUid, refreshEvents: ["assets", "episodes", "prompts"] },
      ({ jobId }) =>
        generateMissingCastingAssets(db, {
          epUid: req.params.epUid,
          roleNames: req.body?.roleNames,
          customPrompts: req.body?.customPrompts,
          engine: req.body?.engine,
          providerId: req.body?.providerId,
          model: req.body?.model,
          resolution: req.body?.resolution,
          ratio: req.body?.ratio,
          dryRun: req.body?.dryRun,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      rewriteLevel: "light" | "medium" | "deep";
      slotMapping?: Record<string, string>;
      customNote?: string;
      storyboardOnly?: boolean;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/remix-blueprint", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "BLUEPRINT_REMIX", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        remixBlueprintWithSlots(db, {
          epUid: req.params.epUid,
          rewriteLevel: req.body?.rewriteLevel || "light",
          slotMapping: req.body?.slotMapping,
          customNote: req.body?.customNote,
          storyboardOnly: req.body?.storyboardOnly,
          providerId: req.body?.providerId,
          jobId,
        }),
    ),
  );

  app.get<{ Querystring: { categoryId?: string } }>("/api/creative/templates", async (req) =>
    listCreativeTemplates(db, req.query?.categoryId),
  );

  app.post<{
    Params: { epUid: string };
    Body: { name: string; description?: string; tags?: string[] };
  }>("/api/episodes/:epUid/creative/save-template", async (req, reply) => {
    try {
      const created = saveCreativeTemplateFromEpisode(db, req.params.epUid, req.body);
      sseHub.broadcast("templates:updated", { template_uid: created.template_uid });
      return created;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: { templateUid: string; slotMapping?: Record<string, string> };
  }>("/api/episodes/:epUid/creative/apply-template", async (req, reply) => {
    try {
      const res = applyTemplateToEpisode(db, req.params.epUid, req.body?.templateUid || "", req.body?.slotMapping);
      sseHub.broadcast("episodes:updated", { ep_uid: req.params.epUid });
      return res;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      templateUid: string;
      mode?: "slot_swap" | "ai_remix";
      slotMapping?: Record<string, string>;
      scriptEpisodeNums?: number[];
      scriptText?: string;
      selectedAssetUids?: string[];
      customBrief?: string;
      title?: string;
      dialogueLanguage?: string;
      storyboardOnly?: boolean;
      dryRun?: boolean;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/remix-from-template", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "TEMPLATE_REMIX", epUid: req.params.epUid, refreshEvents: ["episodes", "templates"] },
      ({ jobId }) =>
        remixEpisodeFromTemplate(db, {
          ...req.body,
          epUid: req.params.epUid,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { code: string };
    Body: {
      templateUid: string;
      mode?: "slot_swap" | "ai_remix";
      slotMapping?: Record<string, string>;
      scriptEpisodeNums?: number[];
      scriptText?: string;
      selectedAssetUids?: string[];
      customBrief?: string;
      title?: string;
      dialogueLanguage?: string;
      storyboardOnly?: boolean;
      dryRun?: boolean;
      providerId?: string;
    };
  }>("/api/projects/:code/creative/remix-from-template", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      {
        type: "TEMPLATE_REMIX",
        projectCode: req.params.code,
        title: req.body?.title?.trim() || "爆款模板二创生成",
        refreshEvents: ["episodes", "templates"],
      },
      ({ jobId }) =>
        remixEpisodeFromTemplate(db, {
          ...req.body,
          projectCode: req.params.code,
          jobId,
        }),
    ),
  );

  app.delete<{ Params: { templateUid: string } }>("/api/creative/templates/:templateUid", async (req, reply) => {
    try {
      const res = deleteCreativeTemplate(db, req.params.templateUid);
      sseHub.broadcast("templates:updated", { template_uid: req.params.templateUid, deleted: true });
      return res;
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      scriptText?: string;
      selectedEpisodeNums?: number[];
      comboStrategy?: string;
      categoryId?: string;
      selectedAssetUids?: string[];
      dialogueLanguage?: string;
      count?: number;
      focusDirection?: string;
      replaceExisting?: boolean;
      dryRun?: boolean;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/script-ideate", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "SCRIPT_IDEATE", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      ({ jobId }) =>
        ideateFromScript(db, {
          epUid: req.params.epUid,
          scriptText: req.body?.scriptText || "",
          selectedEpisodeNums: req.body?.selectedEpisodeNums,
          comboStrategy: req.body?.comboStrategy,
          categoryId: req.body?.categoryId,
          selectedAssetUids: req.body?.selectedAssetUids,
          dialogueLanguage: req.body?.dialogueLanguage,
          count: req.body?.count,
          focusDirection: req.body?.focusDirection,
          replaceExisting: req.body?.replaceExisting,
          dryRun: req.body?.dryRun,
          providerId: req.body?.providerId,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      briefText: string;
      categoryId?: string;
      targetTotalSeconds?: number;
      count?: number;
      dialogueLanguage?: string;
      selectedAssetUids?: string[];
      extraInstruction?: string;
      replaceExisting?: boolean;
      dryRun?: boolean;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/manual-ideate", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "MANUAL_IDEATE", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      ({ jobId }) =>
        ideateFromManualBrief(db, {
          epUid: req.params.epUid,
          briefText: req.body?.briefText || "",
          categoryId: req.body?.categoryId,
          targetTotalSeconds: req.body?.targetTotalSeconds,
          count: req.body?.count,
          dialogueLanguage: req.body?.dialogueLanguage,
          selectedAssetUids: req.body?.selectedAssetUids,
          extraInstruction: req.body?.extraInstruction,
          replaceExisting: req.body?.replaceExisting,
          dryRun: req.body?.dryRun,
          providerId: req.body?.providerId,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      proposalIds: string[];
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/batch-expand-proposals", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "BATCH_EXPAND_PROPOSALS", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        batchExpandProposals(db, {
          epUid: req.params.epUid,
          proposalIds: req.body?.proposalIds || [],
          targetTotalSeconds: req.body?.targetTotalSeconds,
          defaultBeatSeconds: req.body?.defaultBeatSeconds,
          selectedAssetUids: req.body?.selectedAssetUids,
          storyboardOnly: req.body?.storyboardOnly,
          dialogueLanguage: req.body?.dialogueLanguage,
          providerId: req.body?.providerId,
          jobId,
        }),
    ),
  );

  app.delete<{
    Params: { epUid: string; proposalId: string };
  }>("/api/episodes/:epUid/creative/proposals/:proposalId", async (req, reply) => {
    try {
      return deleteScriptProposal(db, req.params.epUid, req.params.proposalId);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{
    Params: { epUid: string };
  }>("/api/episodes/:epUid/creative/proposals", async (req, reply) => {
    try {
      return clearScriptProposals(db, req.params.epUid);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { epUid: string };
    Body: {
      proposalId: string;
      createNewCreative?: boolean;
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
    };
  }>("/api/episodes/:epUid/creative/expand-proposal", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "PROPOSAL_EXPAND", epUid: req.params.epUid, refreshEvents: ["episodes", "prompts"] },
      ({ jobId }) =>
        expandProposalToBlueprint(db, {
          epUid: req.params.epUid,
          proposalId: req.body?.proposalId || "",
          createNewCreative: req.body?.createNewCreative,
          targetTotalSeconds: req.body?.targetTotalSeconds,
          defaultBeatSeconds: req.body?.defaultBeatSeconds,
          selectedAssetUids: req.body?.selectedAssetUids,
          storyboardOnly: req.body?.storyboardOnly,
          dialogueLanguage: req.body?.dialogueLanguage,
          providerId: req.body?.providerId,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      title?: string;
      replacements: Array<{ fromTag: string; toAssetUid: string }>;
      copyKeyframes?: boolean;
    };
  }>("/api/episodes/:epUid/creative/clone-variant", async (req, reply) => {
    try {
      return cloneCreativeWithAssetSwap(db, req.params.epUid, req.body || { replacements: [] });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { takeUid: string };
    Body: { timecodeSec?: number; tagName?: string; category?: AssetCategory; scope?: "global" | "episode" };
  }>("/api/takes/:takeUid/harvest-frame", async (req, reply) => {
    try {
      return await harvestFrameFromTake(db, req.params.takeUid, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Batch Video Upload & Creative Batch Execution ---
  app.post<{
    Params: { code: string };
    Body: {
      category_id?: string;
      folderPath?: string;
      items?: Array<{
        title?: string;
        videoPath?: string;
        base64Data?: string;
        filename?: string;
        briefText?: string;
      }>;
      autoSegment?: boolean;
      autoAnalyze?: boolean;
      autoLock?: boolean;
      concurrency?: number;
      extraInstruction?: string;
    };
  }>("/api/projects/:code/creatives/batch-video", async (req, reply) => {
    try {
      const proj = db
        .prepare("SELECT * FROM projects WHERE project_code = ?")
        .get(req.params.code) as ProjectRow | undefined;
      if (!proj) return reply.code(404).send({ error: `未找到项目 ${req.params.code}` });

      const queue: Array<{
        title: string;
        videoPath?: string;
        base64Data?: string;
        filename?: string;
        briefText?: string;
      }> = [];
      const seenPaths = new Set<string>();

      for (const item of req.body?.items || []) {
        const vp = item.videoPath?.trim();
        if (!vp && !item.base64Data) continue;
        if (vp) seenPaths.add(path.resolve(vp).toLowerCase());
        const fallbackTitle = vp
          ? path.basename(vp, path.extname(vp))
          : item.filename
            ? path.basename(item.filename, path.extname(item.filename))
            : `参考视频_${queue.length + 1}`;
        queue.push({
          title: (item.title || "").trim() || fallbackTitle,
          videoPath: vp,
          base64Data: item.base64Data,
          filename: item.filename,
          briefText: item.briefText,
        });
      }

      const folder = req.body?.folderPath?.trim();
      if (folder) {
        const absFolder = path.resolve(folder);
        if (!fs.existsSync(absFolder) || !fs.statSync(absFolder).isDirectory()) {
          return reply.code(400).send({ error: `视频目录不存在或不可访问: ${absFolder}` });
        }
        const entries = fs
          .readdirSync(absFolder, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(d.name))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
        for (const ent of entries) {
          const full = path.join(absFolder, ent.name);
          if (seenPaths.has(full.toLowerCase())) continue;
          seenPaths.add(full.toLowerCase());
          queue.push({
            title: path.basename(ent.name, path.extname(ent.name)),
            videoPath: full,
            filename: ent.name,
          });
        }
      }

      if (queue.length === 0) {
        return reply.code(400).send({ error: "请至少选择一个视频文件、填写本地视频路径或指定包含视频的文件夹" });
      }

      const results: Array<{
        ep_uid: string;
        episode_id: string;
        title: string;
        ok: boolean;
        segments_count?: number;
        error?: string;
      }> = [];
      const createdEpUids: string[] = [];
      const autoSegment = req.body?.autoSegment !== false;

      for (const item of queue) {
        const ep = createCreativeItem(db, req.params.code, {
          title: item.title,
          category_id: req.body?.category_id || proj.default_category,
          source_type: "VIDEO_REMIX",
          brief_text: item.briefText || "",
          source_video_path: item.videoPath || null,
        });
        createdEpUids.push(ep.ep_uid);

        try {
          if (autoSegment) {
            const meta = await probeAndSegmentReferenceVideo(db, ep.ep_uid, {
              videoPath: item.videoPath,
              base64Data: item.base64Data,
              filename: item.filename,
            });
            results.push({
              ep_uid: ep.ep_uid,
              episode_id: ep.episode_id,
              title: item.title,
              ok: true,
              segments_count: meta.segments.length,
            });
          } else {
            if (item.base64Data) {
              const epDir = ensureEpisodeDirs(getProjectDir(proj), ep.episode_id);
              const safeName = (item.filename || `${ep.episode_id}.mp4`).replace(/[<>:"/\\|?*]+/g, "_").trim();
              const savePath = path.join(epDir, "01_script", `ref_${safeName}`);
              fs.mkdirSync(path.dirname(savePath), { recursive: true });
              const cleanB64 = item.base64Data.replace(/^data:[^;]+;base64,/, "");
              fs.writeFileSync(savePath, Buffer.from(cleanB64, "base64"));
              db.prepare("UPDATE episodes SET source_video_path = ? WHERE ep_uid = ?").run(savePath, ep.ep_uid);
            }
            results.push({
              ep_uid: ep.ep_uid,
              episode_id: ep.episode_id,
              title: item.title,
              ok: true,
            });
          }
        } catch (err) {
          results.push({
            ep_uid: ep.ep_uid,
            episode_id: ep.episode_id,
            title: item.title,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      let batchRun: CreativeBatchRunState | null = null;
      if (req.body?.autoAnalyze && createdEpUids.length > 0) {
        batchRun = (await startCreativeBatchRun(db, {
          projectCode: req.params.code,
          mode: "video_pipeline",
          epUids: createdEpUids,
          concurrency: req.body?.concurrency,
          skipExisting: false,
          autoLock: req.body?.autoLock,
          extraInstruction: req.body?.extraInstruction,
        })) as CreativeBatchRunState;
      }

      sseHub.broadcast("episodes:updated", { project_code: req.params.code });
      return {
        ok: true,
        createdCount: createdEpUids.length,
        segmentedCount: results.filter((r) => r.ok).length,
        epUids: createdEpUids,
        results,
        batchRun,
      };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: {
      mode?: CreativeBatchMode;
      epUids?: string[];
      concurrency?: number;
      skipExisting?: boolean;
      autoRemix?: boolean;
      rewriteLevel?: "light" | "medium" | "deep";
      customNote?: string;
      autoLock?: boolean;
      providerId?: string;
      extraInstruction?: string;
      waitForCompletion?: boolean;
    };
  }>("/api/projects/:code/creative/batch-run", async (req, reply) => {
    try {
      const run = await startCreativeBatchRun(
        db,
        {
          projectCode: req.params.code,
          mode: req.body?.mode || "video_pipeline",
          epUids: req.body?.epUids,
          concurrency: req.body?.concurrency,
          skipExisting: req.body?.skipExisting,
          autoRemix: req.body?.autoRemix,
          rewriteLevel: req.body?.rewriteLevel,
          customNote: req.body?.customNote,
          autoLock: req.body?.autoLock,
          providerId: req.body?.providerId,
          extraInstruction: req.body?.extraInstruction,
        },
        { waitForCompletion: Boolean(req.body?.waitForCompletion) },
      );
      return run;
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { code: string } }>("/api/projects/:code/creative/batch-status", async (req) =>
    getCreativeBatchStatus(req.params.code),
  );

  app.post<{
    Params: { code: string };
    Body: { batchId?: string };
  }>("/api/projects/:code/creative/batch-cancel", async (req, reply) => {
    try {
      const targetId = req.body?.batchId || getCreativeBatchStatus(req.params.code).active?.batch_id;
      if (!targetId) return reply.code(400).send({ error: "当前没有运行中的创意批处理任务" });
      return cancelCreativeBatchRun(targetId);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Project Full-Script Episode Library & Smart Combo Recommender ---
  app.post<{
    Params: { code: string };
    Body: { rawText?: string; docxBase64?: string; filename?: string; replaceExisting?: boolean };
  }>("/api/projects/:code/script-library/import", async (req, reply) => {
    try {
      return importProjectScriptLibrary(db, req.params.code, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { code: string } }>("/api/projects/:code/script-library", async (req) =>
    listProjectScriptEpisodes(db, req.params.code),
  );

  app.delete<{ Params: { code: string } }>("/api/projects/:code/script-library", async (req) =>
    deleteProjectScriptLibrary(db, req.params.code),
  );

  app.post<{
    Params: { code: string };
    Body: { categoryId?: string; focusNote?: string; providerId?: string };
  }>("/api/projects/:code/script-library/recommend-combos", async (req, reply) => {
    const jobId = createJob(db, "SCRIPT_COMBO_RECOMMEND");
    try {
      const res = await recommendScriptEpisodeCombos(db, {
        projectCode: req.params.code,
        categoryId: req.body?.categoryId,
        focusNote: req.body?.focusNote,
        providerId: req.body?.providerId,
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
    Params: { code: string };
    Body: {
      categoryId?: string;
      combos: Array<{
        title: string;
        episode_nums: number[];
        strategy_label?: string;
        suggested_hook?: string;
        target_seconds?: number;
      }>;
    };
  }>("/api/projects/:code/script-library/batch-create-from-combos", async (req, reply) => {
    try {
      const created = batchCreateCreativesFromCombos(db, req.params.code, req.body);
      return { ok: true, created };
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

  app.patch<{ Params: { code: string }; Body: UpdateProjectInput }>(
    "/api/projects/:code",
    async (req, reply) => {
      try {
        const res = updateProject(db, req.params.code, req.body || {});
        return res.project;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
      }
    },
  );

  app.delete<{
    Params: { code: string };
    Querystring: { deleteFiles?: string };
    Body?: { deleteFiles?: boolean };
  }>("/api/projects/:code", async (req, reply) => {
    try {
      const qFlag = req.query?.deleteFiles === "1" || req.query?.deleteFiles === "true";
      const bFlag = Boolean(req.body?.deleteFiles);
      return deleteProject(db, req.params.code, { deleteFiles: qFlag || bFlag });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.code(msg.includes("未找到项目") ? 404 : 400).send({ error: msg });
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

    const assets = syncGlobalAssetsFromDisk(db, req.params.code, { maxAgeMs: 2500 }).map((a) =>
      attachAssetAbsPath(proj, a),
    );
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
      const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(req.params.code) as ProjectRow | undefined;
      if (!proj) return reply.code(404).send({ error: "项目不存在" });
      const res = registerAssetFile(db, { ...req.body, project_code: req.params.code });
      return { ...res, asset: attachAssetAbsPath(proj, res.asset) };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: { dir_path: string; default_category?: AssetCategory | "auto"; recursive?: boolean };
  }>("/api/projects/:code/assets/link-dir", async (req, reply) => {
    try {
      return linkExternalAssetsDir(db, req.params.code, req.body?.dir_path || "", {
        defaultCategory: req.body?.default_category,
        recursive: req.body?.recursive,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { assetUid: string };
    Body: {
      script_alias?: string;
      voice_profile?: string;
      status?: "READY" | "MISSING" | "EXEMPT";
      category?: AssetCategory;
      tag_name?: string;
    };
  }>("/api/assets/:assetUid", async (req, reply) => {
    const asset = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(req.params.assetUid) as AssetRow | undefined;
    if (!asset) return reply.code(404).send({ error: "资产不存在" });
    const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(asset.project_code) as ProjectRow | undefined;
    const nextCategory = req.body.category ?? null;
    const nextLayer = req.body.category ? inferAssetLayer(req.body.category) : null;
    const rawTag = req.body.tag_name?.trim();
    const nextTag = rawTag ? (rawTag.startsWith("@") ? rawTag : `@${rawTag}`) : null;
    db.prepare(
      `UPDATE assets SET
         script_alias = COALESCE(?, script_alias),
         voice_profile = COALESCE(?, voice_profile),
         status = COALESCE(?, status),
         category = COALESCE(?, category),
         asset_layer = COALESCE(?, asset_layer),
         tag_name = COALESCE(?, tag_name),
         updated_at = CURRENT_TIMESTAMP
       WHERE asset_uid = ?`,
    ).run(
      req.body.script_alias ?? null,
      req.body.voice_profile ?? null,
      req.body.status ?? null,
      nextCategory,
      nextLayer,
      nextTag,
      req.params.assetUid,
    );
    invalidateGlobalAssetsCache(asset.project_code);
    sseHub.broadcast("asset:updated", { project_code: asset.project_code, asset_uid: asset.asset_uid });
    const updated = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(req.params.assetUid) as AssetRow;
    return proj ? attachAssetAbsPath(proj, updated) : updated;
  });

  app.delete<{ Params: { assetUid: string } }>("/api/assets/:assetUid", async (req, reply) => {
    try {
      return deleteAssetRecord(db, req.params.assetUid);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.code(msg.includes("未找到资产") ? 404 : 400).send({ error: msg });
    }
  });

  app.post<{
    Params: { code: string };
    Body: { assetUids: string[] };
  }>("/api/projects/:code/assets/batch-delete", async (req, reply) => {
    try {
      return batchDeleteAssetRecords(db, req.params.code, req.body?.assetUids || []);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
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
    Body: {
      prompt_text?: string;
      model?: string;
      resolution?: string;
      target_takes?: number;
      seconds?: number;
      video_mode?: VideoGenMode;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
      bindings_json?: string;
    };
  }>("/api/groups/:groupUid", async (req, reply) => {
    const g = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid) as
      | DrawGroupRow
      | undefined;
    if (!g) return reply.code(404).send({ error: "单元不存在" });

    const hasKeyframe = Object.prototype.hasOwnProperty.call(req.body || {}, "keyframe_asset_uid");
    const hasEndframe = Object.prototype.hasOwnProperty.call(req.body || {}, "endframe_asset_uid");
    const nextKeyframe = hasKeyframe ? req.body.keyframe_asset_uid ?? null : g.keyframe_asset_uid;
    const nextEndframe = hasEndframe ? req.body.endframe_asset_uid ?? null : g.endframe_asset_uid;
    const nextVideoMode = req.body.video_mode ?? g.video_mode ?? "multimodal_ref";
    const nextBindings = req.body.bindings_json ?? g.bindings_json;

    if (
      req.body.prompt_text !== undefined &&
      /【G[1-9][0-9]*｜[0-9]+(?:\.[0-9]+)?秒｜[1-9][0-9]*:[1-9][0-9]*】/.test(req.body.prompt_text)
    ) {
      if (
        req.body.model !== undefined ||
        req.body.resolution !== undefined ||
        req.body.target_takes !== undefined ||
        req.body.video_mode !== undefined ||
        hasKeyframe ||
        hasEndframe
      ) {
        db.prepare(
          `UPDATE draw_groups SET
             model = COALESCE(?, model),
             resolution = COALESCE(?, resolution),
             target_takes = COALESCE(?, target_takes),
             video_mode = ?,
             keyframe_asset_uid = ?,
             endframe_asset_uid = ?,
             updated_at = CURRENT_TIMESTAMP
           WHERE group_uid = ?`,
        ).run(
          req.body.model ?? null,
          req.body.resolution ?? null,
          req.body.target_takes ?? null,
          nextVideoMode,
          nextKeyframe,
          nextEndframe,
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
         video_mode = ?,
         keyframe_asset_uid = ?,
         endframe_asset_uid = ?,
         bindings_json = ?,
         h_group = ?,
         status = CASE WHEN h_draw_recorded IS NOT NULL THEN 'DIRTY' ELSE status END,
         dirty_reason = CASE WHEN h_draw_recorded IS NOT NULL THEN '提示词、首尾帧或参数已修改' ELSE dirty_reason END,
         updated_at = CURRENT_TIMESTAMP
       WHERE group_uid = ?`,
    ).run(
      newPrompt,
      req.body.model ?? null,
      req.body.resolution ?? null,
      req.body.target_takes ?? null,
      req.body.seconds ?? null,
      nextVideoMode,
      nextKeyframe,
      nextEndframe,
      nextBindings,
      newHash,
      req.params.groupUid,
    );
    recomputeEpisodeDirtyState(db, g.ep_uid);
    const updated = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(req.params.groupUid) as DrawGroupRow;
    sseHub.broadcast("group:status", {
      ep_uid: g.ep_uid,
      group_uid: g.group_uid,
      gid: g.gid,
      status: updated.status,
    });
    return updated;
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
    if (wantsAsyncTask(req)) {
      return enqueueBackgroundTask(
        db,
        { type: "DREAMINA_STAGE_BATCH", epUid: req.params.epUid, refreshEvents: ["episodes"] },
        () =>
          stageEpisodeBatchCanvas(db, req.params.epUid, {
            autoRepair: req.body?.autoRepair ?? true,
            autoLock: req.body?.autoLock ?? true,
            repairBlockedGroup: (guid) => autoRepairBlockedGroup(db, guid),
          }),
      );
    }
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
    const jobId = createJob(db, "DREAMINA_STAGE_ALL", undefined, undefined, { projectCode: req.params.code });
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

  const handleEpisodeDraw = async (
    epUid: string,
    body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean } | undefined,
    isAsync = false,
  ) => {
    const epRow = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
    if (!epRow) return { statusCode: 404, payload: { error: "创意单/分集不存在" } };
    const projRow = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(epRow.project_code) as
      | ProjectRow
      | undefined;
    const isCreativeItem = projRow?.workspace_mode === "creative" || epRow.source_type !== "DRAMA_EPISODE";

    const targetGroups = body?.groupUids?.length
      ? (db
          .prepare(
            `SELECT * FROM draw_groups WHERE ep_uid = ? AND group_uid IN (${body.groupUids
              .map(() => "?")
              .join(",")}) ORDER BY order_index ASC`,
          )
          .all(epUid, ...body.groupUids) as DrawGroupRow[])
      : isCreativeItem
        ? (db
            .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? AND status != 'BLOCKED' ORDER BY order_index ASC")
            .all(epUid) as DrawGroupRow[])
        : (db
            .prepare(
              "SELECT * FROM draw_groups WHERE ep_uid = ? AND human_locked = 1 AND status != 'SYNCED' ORDER BY order_index ASC",
            )
            .all(epUid) as DrawGroupRow[]);

    if (targetGroups.length === 0) {
      return {
        statusCode: 400,
        payload: {
          error: isCreativeItem
            ? "当前创意单尚无可生成的镜头卡（请先在步骤 3 生成或检查阻断报错）"
            : "没有需要抽卡的已锁本单元（请先在步骤2点击锁本放行）",
        },
      };
    }

    if (isCreativeItem && !body?.dryRun) {
      const lockStmt = db.prepare("UPDATE draw_groups SET human_locked = 1 WHERE group_uid = ? AND human_locked != 1");
      for (const tg of targetGroups) lockStmt.run(tg.group_uid);
    }

    const jobType = body?.dryRun ? "DREAMINA_DRAW_DRYRUN" : body?.stageOnly ? "DREAMINA_STAGE" : "DREAMINA_DRAW";
    const runDrawGroups = async () => {
      const results: Array<{ group_uid: string; ok: boolean; error?: string; dryRunReports?: unknown[] }> = [];
      for (const g of targetGroups) {
        try {
          const res = await runDrawForGroup(db, g.group_uid, {
            dryRun: body?.dryRun,
            stageOnly: body?.stageOnly,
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
          .get(epUid) as { c: number }
      ).c;
      if (!body?.dryRun && !body?.stageOnly && !anyFailed && awaiting === 0) {
        db.prepare(
          "UPDATE episodes SET current_gate = 'STAGE_3_TAKES_READY', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND current_gate IN ('STAGE_0_INIT','STAGE_1_ASSETS_LOCKED','STAGE_2_PROMPTS_LOCKED')",
        ).run(epUid);
      }
      return { ok: !anyFailed, results, anyFailed };
    };

    if (isAsync) {
      const accepted = enqueueBackgroundTask(
        db,
        { type: jobType, epUid, refreshEvents: ["episodes"] },
        async () => {
          const out = await runDrawGroups();
          if (out.anyFailed) throw new Error("部分单元抽卡失败，请查看状态卡片");
          return out;
        },
      );
      return { statusCode: 200, payload: accepted };
    }

    const jobId = createJob(db, jobType, epUid);
    const out = await runDrawGroups();
    finishJob(db, jobId, !out.anyFailed, out.anyFailed ? "部分单元抽卡失败，请查看状态卡片" : undefined);
    return { statusCode: 200, payload: { ok: out.ok, jobId, results: out.results } };
  };

  app.post<{
    Params: { epUid: string };
    Body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean };
  }>("/api/episodes/:epUid/draw/start", async (req, reply) => {
    const out = await handleEpisodeDraw(req.params.epUid, req.body, wantsAsyncTask(req));
    return reply.code(out.statusCode).send(out.payload);
  });

  app.post<{
    Params: { epUid: string };
    Body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean };
  }>("/api/episodes/:epUid/draw", async (req, reply) => {
    const out = await handleEpisodeDraw(req.params.epUid, req.body, wantsAsyncTask(req));
    return reply.code(out.statusCode).send(out.payload);
  });

  app.post<{ Params: { epUid: string } }>("/api/episodes/:epUid/draw/sync-canvas", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "SYNC_CANVAS_TAKES", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      () => syncEpisodeTakesFromCanvas(db, req.params.epUid),
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: {
      mode?: "stage_only" | "run";
      canvasId?: string;
      model?: string;
      resolution?: string;
      dryRun?: boolean;
      providerId?: string;
      creditBudgetTotal?: number;
      variants: MatrixFissionVariantInput[];
    };
  }>("/api/episodes/:epUid/dreamina/matrix-push", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "DREAMINA_MATRIX_PUSH", epUid: req.params.epUid, refreshEvents: ["episodes"] },
      async () => {
        const res = await pushCreativeMatrixToDreamina(db, req.params.epUid, req.body || { variants: [] });
        if (!res.ok) throw new Error(`${res.failedNodes} 个矩阵节点推送失败`);
        return res;
      },
    ),
  );

  app.post<{
    Params: { epUid: string };
    Body: { takeUids?: string[]; onlyMain?: boolean; folderName?: string };
  }>("/api/episodes/:epUid/dreamina/export-delivery", async (req, reply) => {
    try {
      const ep = db.prepare("SELECT project_code FROM episodes WHERE ep_uid = ?").get(req.params.epUid) as
        | { project_code: string }
        | undefined;
      if (!ep) return reply.code(404).send({ error: `未找到创意单 ${req.params.epUid}` });
      return exportDeliveryTakes(db, {
        projectCode: ep.project_code,
        epUids: [req.params.epUid],
        takeUids: req.body?.takeUids,
        onlyMain: req.body?.onlyMain,
        folderName: req.body?.folderName,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{
    Params: { code: string };
    Body: {
      epUids: string[];
      mode?: "stage_only" | "run";
      model?: string;
      resolution?: string;
      takesCount?: number;
      targetLanguages?: string[];
      creditBudgetTotal?: number;
      providerId?: string;
      dryRun?: boolean;
    };
  }>("/api/projects/:code/creative/batch-draw", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      {
        type: "PROJECT_BATCH_DRAW",
        projectCode: req.params.code,
        title: `跨创意单批量生成 (${req.body?.epUids?.length || 0} 条)`,
        queueGroup: "dreamina",
        refreshEvents: ["episodes"],
      },
      ({ jobId }) =>
        batchPushProjectEpisodesToDreamina(db, {
          projectCode: req.params.code,
          epUids: req.body?.epUids || [],
          mode: req.body?.mode === "run" ? "run" : "stage_only",
          model: req.body?.model,
          resolution: req.body?.resolution,
          takesCount: req.body?.takesCount,
          targetLanguages: req.body?.targetLanguages,
          creditBudgetTotal: req.body?.creditBudgetTotal,
          providerId: req.body?.providerId,
          dryRun: req.body?.dryRun,
          jobId,
        }),
    ),
  );

  app.post<{
    Params: { code: string };
    Body: { epUids?: string[]; takeUids?: string[]; onlyMain?: boolean; folderName?: string };
  }>("/api/projects/:code/creative/export-delivery", async (req, reply) => {
    try {
      return exportDeliveryTakes(db, {
        projectCode: req.params.code,
        epUids: req.body?.epUids,
        takeUids: req.body?.takeUids,
        onlyMain: req.body?.onlyMain,
        folderName: req.body?.folderName,
      });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { groupUid: string } }>("/api/groups/:groupUid/draw-extra", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "DREAMINA_DRAW_EXTRA", groupUid: req.params.groupUid, refreshEvents: ["episodes"] },
      async () => {
        const res = await runDrawForGroup(db, req.params.groupUid, { extraTake: true });
        return { takes: res.takes };
      },
    ),
  );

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
  }>("/api/episodes/:epUid/delivery/package", async (req, reply) =>
    runOrEnqueueTask(
      db,
      req,
      reply,
      { type: "DELIVERY_PACKAGE", epUid: req.params.epUid, refreshEvents: ["episodes", "delivery"] },
      () => packageEpisodeDelivery(db, req.params.epUid, req.body || {}),
    ),
  );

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

  // --- Unified Task Center ---
  app.get<{ Querystring: { projectCode?: string; includeActions?: string } }>(
    "/api/tasks",
    async (req) =>
      getTaskCenterSnapshot(db, {
        projectCode: req.query?.projectCode,
        includeActions: req.query?.includeActions !== "0",
      }),
  );

  app.post<{ Params: { taskId: string } }>("/api/tasks/:taskId/cancel", async (req, reply) => {
    try {
      return cancelTrackedTask(db, req.params.taskId);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{ Querystring: { projectCode?: string } }>("/api/tasks/completed", async (req) =>
    clearCompletedTasks(db, req.query?.projectCode),
  );

  // --- Global Studio Settings, Codex Model Config, Diagnostics & Project Outputs ---
  app.get("/api/studio/settings", async () => sanitizeStudioSettingsForApi(loadStudioSettings()));

  app.patch<{ Body: Partial<StudioGlobalSettings> & { clearArkApiKey?: boolean } }>(
    "/api/studio/settings",
    async (req, reply) => {
      try {
        const updated = await updateStudioSettings(req.body || {});
        const safe = sanitizeStudioSettingsForApi(updated);
        sseHub.broadcast("studio:settings", safe);
        return safe;
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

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

  app.get("/api/system/diagnostics", async () => {
    const report = await runEnvironmentDiagnostics();
    return {
      ...report,
      settings: sanitizeStudioSettingsForApi(report.settings),
    };
  });

  app.get<{ Querystring: { force?: string } }>("/api/system/local-ai-tools", async (req) =>
    detectLocalAiTools(req.query?.force === "1"),
  );

  app.get("/api/system/mcp-config", async () => {
    const port = process.env.PORT || "17890";
    return buildMcpConfigSnapshot({ sidecarUrl: `http://127.0.0.1:${port}` });
  });

  app.post<{ Body: { target?: McpClientTarget } }>("/api/system/mcp-config/install", async (req, reply) => {
    try {
      const target = req.body?.target;
      if (target !== "codex" && target !== "antigravity") {
        return reply.code(400).send({ error: "不支持的客户端目标，仅支持 codex 或 antigravity" });
      }
      const port = process.env.PORT || "17890";
      return installMcpConfig(target, { sidecarUrl: `http://127.0.0.1:${port}` });
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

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

  app.post("/api/system/pick-folder", async (_req, reply) => {
    if (process.platform !== "win32") {
      return reply.code(400).send({ error: "当前原生目录选择器仅支持 Windows，请直接粘贴本地目录路径" });
    }
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.Form",
      "$f.TopMost = $true",
      "$f.StartPosition = 'Manual'",
      "$f.Location = New-Object System.Drawing.Point(-32000,-32000)",
      "$f.ShowInTaskbar = $false",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$d.Description = '选择包含图片资产的本地或 NAS 文件夹'",
      "$d.ShowNewFolderButton = $false",
      "if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }",
      "$f.Dispose()",
    ].join("; ");
    try {
      const { stdout } = await execFileAsync(
        "powershell",
        ["-NoProfile", "-STA", "-Command", script],
        { timeout: 120_000, windowsHide: true },
      );
      const selected = stdout.trim();
      return { cancelled: !selected, path: selected || null };
    } catch (e) {
      return reply.code(500).send({ error: e instanceof Error ? e.message : String(e) });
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

  app.post<{
    Params: { code: string };
    Body: Omit<StartAutopilotParams, "projectCode"> & { waitForCompletion?: boolean };
  }>("/api/projects/:code/autopilot/start", async (req, reply) => {
    try {
      const { waitForCompletion, ...rest } = (req.body || {}) as Omit<StartAutopilotParams, "projectCode"> & {
        waitForCompletion?: boolean;
      };
      const params: StartAutopilotParams = {
        ...rest,
        projectCode: req.params.code,
      };
      if (waitForCompletion) {
        return await startAutopilotRun(db, params, { waitForCompletion: true });
      }
      return startAutopilotRun(db, params);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get<{ Params: { code: string } }>("/api/projects/:code/autopilot/runs", async (req) =>
    listAutopilotRuns(req.params.code, db),
  );

  app.get<{ Params: { runId: string } }>("/api/autopilot/:runId", async (req, reply) => {
    const found = getAutopilotRun(req.params.runId, db);
    if (!found) return reply.code(404).send({ error: `未找到 Autopilot 任务 ${req.params.runId}` });
    return found;
  });

  app.post<{
    Params: { runId: string };
    Body: {
      nextStopAt?: AutopilotStopStage;
      maxTotalCredits?: number;
      dryRun?: boolean;
      waitForCompletion?: boolean;
    };
  }>("/api/autopilot/:runId/resume", async (req, reply) => {
    try {
      const opts = {
        nextStopAt: req.body?.nextStopAt,
        maxTotalCredits: req.body?.maxTotalCredits,
        dryRun: req.body?.dryRun,
      };
      if (req.body?.waitForCompletion) {
        return await resumeAutopilotRun(db, req.params.runId, opts, { waitForCompletion: true });
      }
      return resumeAutopilotRun(db, req.params.runId, opts);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { runId: string } }>("/api/autopilot/:runId/cancel", async (req, reply) => {
    try {
      return cancelAutopilotRun(req.params.runId, db);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- AI Engine Center ---
  app.get<{ Querystring: { refresh?: string } }>("/api/engines/overview", async (req) =>
    getEngineCenterOverview(db, { force: req.query?.refresh === "1" }),
  );

  app.get<{ Querystring: { refresh?: string } }>("/api/engines/hardware", async (req) =>
    detectHardwareProfile({ force: req.query?.refresh === "1" }),
  );

  app.post<{
    Body: {
      engine_type: AiEngineType;
      name: string;
      protocol?: string;
      base_url: string;
      model_name: string;
      api_key?: string;
      cost_tier?: "free" | "paid" | "quota";
    };
  }>("/api/engines", async (req, reply) => {
    try {
      return await createCustomEngine(db, req.body);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      base_url?: string;
      model_name?: string;
      api_key?: string;
      clearApiKey?: boolean;
      protocol?: string;
      extra_config?: Record<string, unknown>;
    };
  }>("/api/engines/:id", async (req, reply) => {
    try {
      return await updateEngineConfig(db, req.params.id, req.body || {});
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.delete<{ Params: { id: string } }>("/api/engines/:id", async (req, reply) => {
    try {
      return deleteCustomEngine(db, req.params.id);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/engines/:id/activate", async (req, reply) => {
    try {
      return await activateAiEngine(db, req.params.id);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post<{ Params: { id: string }; Body: { testApiKey?: string } }>(
    "/api/engines/:id/test",
    async (req, reply) => {
      try {
        return await testAiEngine(db, req.params.id, { testApiKey: req.body?.testApiKey });
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { mirror?: "cn" | "official" } }>(
    "/api/engines/:id/deploy/preflight",
    async (req, reply) => {
      try {
        const mirror = req.query?.mirror === "official" ? "official" : "cn";
        return await preflightEngineDeploy(db, req.params.id, mirror);
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { mirror?: "cn" | "official"; modelName?: string } }>(
    "/api/engines/:id/deploy",
    async (req, reply) => {
      try {
        return await startEngineDeploy(db, req.params.id, {
          mirror: req.body?.mirror,
          modelName: req.body?.modelName,
        });
      } catch (e) {
        return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.get("/api/engines/deploy/jobs", async () => listEngineDeployJobs());

  app.get<{ Params: { jobId: string } }>("/api/engines/deploy/jobs/:jobId", async (req, reply) => {
    const job = getEngineDeployJob(req.params.jobId);
    if (!job) return reply.code(404).send({ error: `未找到部署任务 ${req.params.jobId}` });
    return job;
  });

  app.post<{ Params: { jobId: string } }>("/api/engines/deploy/jobs/:jobId/cancel", async (req, reply) => {
    try {
      return cancelEngineDeployJob(req.params.jobId);
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  return app;
}

export async function startServer(port = Number(process.env.PORT || 17890)) {
  const db = initDatabase();
  hydrateAutopilotRunsFromDb(db);
  const settings = loadStudioSettings();
  await discoverLlmProviders().catch(() => {});
  if (settings.defaultLlmProviderId) {
    await selectLlmProvider(settings.defaultLlmProviderId).catch(() => {});
  }
  const app = buildServer(db);
  const stopPoller = startCanvasAutoSyncPoller(db, 12_000);
  app.addHook("onClose", async () => {
    stopPoller();
  });
  await app.listen({ port, host: "127.0.0.1" });
  console.log(`[MagicLight AI Studio Sidecar] listening on http://127.0.0.1:${port}`);
  return { app, db };
}

const normalizeEntryPath = (p: string) => path.resolve(p.replace(/^\\\\\?\\/, "")).toLowerCase();
const isEntrypoint =
  process.env.MAGICLIGHT_SIDECAR_AUTOSTART === "1" ||
  (Boolean(process.argv[1]) &&
    normalizeEntryPath(process.argv[1]) === normalizeEntryPath(fileURLToPath(import.meta.url)));

if (isEntrypoint) {
  startServer().catch((err) => {
    console.error("Failed to start sidecar:", err);
    process.exit(1);
  });
}
