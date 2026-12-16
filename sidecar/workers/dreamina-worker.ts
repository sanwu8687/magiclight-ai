import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { runWithConcurrency } from "../orchestrator/concurrency.js";
import { getRepoRoot, type StudioDb } from "../orchestrator/db.js";
import { buildTakeVideoFileName } from "../orchestrator/episode-files.js";
import {
  computeDrawHash,
  getEpisodeDir,
  getProjectDir,
  writeEpisodeStateSnapshot,
} from "../orchestrator/fingerprint.js";
import { sseHub } from "../orchestrator/sse.js";
import type {
  AssetRow,
  DrawGroupRow,
  EpisodeRow,
  GroupBinding,
  ProjectRow,
  VideoTakeRow,
} from "../orchestrator/types.js";

const execFileAsync = promisify(execFile);

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTransientDreaminaError(
  res: { exitCode?: number; stdout?: string; stderr?: string; json?: Record<string, unknown> | null } | null,
  errMsg?: string,
): boolean {
  const errObj = (res?.json?.error || {}) as { code?: number; message?: string };
  if (errObj.code === 40012) return true;
  const combined = [errMsg, errObj.message, res?.stderr, res?.stdout].filter(Boolean).join("\n");
  return /timed out|timeout|超时|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network request|502|503|504|temporarily unavailable|rate limit|could not be confirmed/i.test(
    combined,
  );
}

export function isTransientUploadOrCanvasError(dirtyReason: string | null | undefined): boolean {
  if (!dirtyReason) return false;
  return (
    dirtyReason.includes("上传参考图失败") ||
    dirtyReason.includes("创建资产图像节点失败") ||
    dirtyReason.includes("40012") ||
    dirtyReason.includes("查询画布节点失败") ||
    dirtyReason.includes("The operation outcome could not be confirmed") ||
    dirtyReason.includes("Canvas registration did not start") ||
    /timed out|timeout|超时|network/i.test(dirtyReason)
  );
}

export function isCanvasUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /20009|canvas is unavailable/i.test(msg);
}

function clearUnavailableCanvasBindings(db: StudioDb, projectCode: string, canvasId: string): void {
  const affected = db
    .prepare("SELECT ep_uid FROM episodes WHERE project_code = ? AND dreamina_canvas_id = ?")
    .all(projectCode, canvasId) as Array<{ ep_uid: string }>;

  db.prepare(
    "UPDATE episodes SET dreamina_canvas_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE project_code = ? AND dreamina_canvas_id = ?",
  ).run(projectCode, canvasId);

  if (affected.length > 0) {
    const placeholders = affected.map(() => "?").join(",");
    const epUids = affected.map((e) => e.ep_uid);
    db.prepare(
      `UPDATE video_takes
       SET dreamina_node_id = NULL, status = 'PENDING', error_message = NULL
       WHERE status != 'COMPLETED'
         AND group_uid IN (SELECT group_uid FROM draw_groups WHERE ep_uid IN (${placeholders}))`,
    ).run(...epUids);
    db.prepare(
      `UPDATE draw_groups
       SET status = 'LOCKED', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid IN (${placeholders}) AND status != 'SYNCED'`,
    ).run(...epUids);
  }

  db.prepare("DELETE FROM asset_nodes WHERE canvas_id = ?").run(canvasId);
  sseHub.broadcast("episodes:updated", { project_code: projectCode });
}

async function runDreaminaCliWithRetry(
  args: string[],
  opts: {
    timeoutMs?: number;
    maxAttempts?: number;
    onRetry?: (attempt: number, maxAttempts: number, reason: string, delayMs: number) => void;
  } = {},
): Promise<CliRunResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 4);
  let lastRes: CliRunResult | null = null;
  let lastErr: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await runDreaminaCli(args, timeoutMs);
      if (res.exitCode === 0) return res;
      lastRes = res;
      const errInfo = extractCliError(res);
      if (attempt < maxAttempts && isTransientDreaminaError(res, errInfo.message)) {
        const delayMs = Math.min(10_000, 2000 * 2 ** (attempt - 1));
        opts.onRetry?.(attempt + 1, maxAttempts, errInfo.message, delayMs);
        await sleep(delayMs);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < maxAttempts && isTransientDreaminaError(null, msg)) {
        const delayMs = Math.min(10_000, 2000 * 2 ** (attempt - 1));
        opts.onRetry?.(attempt + 1, maxAttempts, msg, delayMs);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  if (lastRes) return lastRes;
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "dreamina-canvas failed"));
}

function runDreaminaCli(args: string[], timeoutMs = 120_000): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("dreamina-canvas", args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`dreamina-canvas 超时 (${Math.round(timeoutMs / 1000)}s): ${args.join(" ")}`));
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let json: Record<string, unknown> | null = null;
      const lines = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          json = JSON.parse(lines[i]) as Record<string, unknown>;
          break;
        } catch {
          // try full stdout
        }
      }
      if (!json && stdout.trim()) {
        try {
          json = JSON.parse(stdout.trim()) as Record<string, unknown>;
        } catch {
          json = null;
        }
      }
      resolve({ exitCode: code ?? 1, stdout, stderr, json });
    });
  });
}

function emitTelemetry(epDir: string, event: Record<string, unknown>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  console.log(line);
  sseHub.broadcast("draw:telemetry", event);
  try {
    const logDir = path.join(epDir, "05_takes", ".logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, "dreamina.jsonl"), `${line}\n`, "utf-8");
  } catch {
    // ignore log failure
  }
}

export async function getDreaminaAccountStatus(): Promise<Record<string, unknown>> {
  try {
    const res = await runDreaminaCli(["auth", "account", "--format", "json"], 20_000);
    return (res.json as Record<string, unknown>) || { ok: false, error: { message: res.stderr || res.stdout } };
  } catch (err) {
    return { ok: false, error: { message: err instanceof Error ? err.message : String(err) } };
  }
}

let cachedModels: { ts: number; data: unknown } | null = null;

export async function listDreaminaVideoModels(force = false): Promise<unknown> {
  if (!force && cachedModels && Date.now() - cachedModels.ts < 5 * 60_000) {
    return cachedModels.data;
  }
  try {
    const res = await runDreaminaCli(["model", "ls", "--type", "video", "--format", "json"], 25_000);
    if (res.json && res.exitCode === 0) {
      cachedModels = { ts: Date.now(), data: res.json };
      return res.json;
    }
  } catch {
    // fallback to local config
  }
  const fallbackPath = path.join(getRepoRoot(), "sidecar", "config", "model_profiles.json");
  if (fs.existsSync(fallbackPath)) {
    return { ok: true, source: "fallback", data: JSON.parse(fs.readFileSync(fallbackPath, "utf-8")) };
  }
  return { ok: false, data: { items: [] } };
}

export async function probeVideoFile(mp4Path: string): Promise<{ durationSec: number; resolution: string }> {
  const ffprobeBin = fs.existsSync(
    path.join(getRepoRoot(), "src-tauri", "binaries", "ffprobe-x86_64-pc-windows-msvc.exe"),
  )
    ? path.join(getRepoRoot(), "src-tauri", "binaries", "ffprobe-x86_64-pc-windows-msvc.exe")
    : "ffprobe";

  const { stdout } = await execFileAsync(
    ffprobeBin,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,duration",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      mp4Path,
    ],
    { timeout: 20_000 },
  );

  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number; duration?: string }>;
    format?: { duration?: string };
  };
  const st = parsed.streams?.[0];
  if (!st || !st.width || !st.height) {
    throw new Error(`ffprobe 无法识别视频流: ${mp4Path}`);
  }
  const dur = Number(st.duration || parsed.format?.duration || 0);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`ffprobe 视频时长无效: ${mp4Path}`);
  }
  return {
    durationSec: dur,
    resolution: `${st.width}x${st.height}`,
  };
}

export interface CanvasBatchMeta {
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
}

export function getCanvasBatchMeta(
  projectName: string,
  episodeNum: number,
  totalEpisodes?: number,
): CanvasBatchMeta {
  const safeEp = Math.max(1, Math.floor(episodeNum || 1));
  const batchStart = Math.floor((safeEp - 1) / 10) * 10 + 1;
  const rawEnd = batchStart + 9;
  const batchEnd =
    typeof totalEpisodes === "number" && totalEpisodes > 0
      ? Math.min(rawEnd, Math.max(safeEp, Math.floor(totalEpisodes)))
      : rawEnd;
  const batchLabel = batchStart === batchEnd ? `EP${batchStart}` : `EP${batchStart}-${batchEnd}`;
  const baseName = (projectName || "").trim() || "未命名项目";
  return {
    batchStart,
    batchEnd,
    batchLabel,
    canvasName: `${baseName}${batchLabel}`,
  };
}

function getProjectMaxEpisodeNum(db: StudioDb, projectCode: string): number {
  const row = db
    .prepare("SELECT MAX(episode_num) as max_ep FROM episodes WHERE project_code = ?")
    .get(projectCode) as { max_ep: number | null } | undefined;
  return Number(row?.max_ep || 0);
}

export function compilePromptWithNodeRefs(promptText: string, tagToNodeId: Map<string, string>): string {
  if (!promptText || tagToNodeId.size === 0) return promptText;
  const entries = [...tagToNodeId.entries()].sort((a, b) => b[0].length - a[0].length);
  let out = promptText;
  for (const [rawTag, nodeId] of entries) {
    if (!rawTag || !nodeId) continue;
    const needle = rawTag.startsWith("@") ? rawTag : `@${rawTag}`;
    out = out.split(needle).join(`{{node:${nodeId}}}`);
  }
  return out;
}

export function extractPromptSection(promptText: string, header: string): string {
  if (!promptText || !header) return "";
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = promptText.match(new RegExp(`【${escaped}】\\s*([\\s\\S]*?)(?=\\r?\\n【[^】]+】|$)`));
  return m ? m[1].trim() : "";
}

export function evaluateStagingImageNeed(params: {
  promptText: string;
  bindings: GroupBinding[];
  assetCategoriesByTag: Map<string, string>;
}): { needed: boolean; reason: "multi_character" | "spatial_staging" | "not_needed"; characterCount: number } {
  const { promptText, bindings, assetCategoriesByTag } = params;
  if (!bindings || bindings.length === 0) {
    return { needed: false, reason: "not_needed", characterCount: 0 };
  }
  const uniqueTags = [...new Set(bindings.map((b) => b.tag).filter(Boolean))];
  let characterCount = 0;
  for (const tag of uniqueTags) {
    const normalized = tag.startsWith("@") ? tag : `@${tag}`;
    const cat = assetCategoriesByTag.get(tag) || assetCategoriesByTag.get(normalized);
    if (cat === "character") {
      characterCount += 1;
    }
  }
  if (characterCount >= 2) {
    return { needed: true, reason: "multi_character", characterCount };
  }
  const spatialSection = extractPromptSection(promptText, "本场空间站位");
  const spatialRe =
    /左侧|右侧|前景|中景|后景|纵深|对面|面对|并排|身后|身侧|斜对面|居中|过道|桌旁|门前|左右|相对|站位|排成|围着|半步|相距|米/;
  if (characterCount >= 1 && uniqueTags.length >= 2 && spatialSection.length >= 60 && spatialRe.test(spatialSection)) {
    return { needed: true, reason: "spatial_staging", characterCount };
  }
  return { needed: false, reason: "not_needed", characterCount };
}

export function buildStagingImagePrompt(
  promptText: string,
  aspect: string,
  tagToNodeId: Map<string, string>,
): string {
  const envSection = extractPromptSection(promptText, "画面风格与环境");
  const spatialSection = extractPromptSection(promptText, "本场空间站位");
  const parts = [
    `${aspect}竖屏写实短剧首帧空间站位参考图，严格锁定画面内全员左右位置、景深层次、服装与道具落点，保持参考图人物容貌服装一致，无文字、无水印、无字幕气泡。`,
  ];
  if (envSection) parts.push(envSection);
  if (spatialSection) parts.push(spatialSection);
  return compilePromptWithNodeRefs(parts.join("\n"), tagToNodeId);
}

export function injectStagingRefIntoVideoPrompt(
  compiledVideoPrompt: string,
  stagingTitle: string,
  stagingNodeId: string,
  aspect: string,
): string {
  if (!stagingNodeId) return compiledVideoPrompt;
  if (compiledVideoPrompt.includes(`{{node:${stagingNodeId}}}`)) return compiledVideoPrompt;
  const line = `${stagingTitle}｜{{node:${stagingNodeId}}}｜本场${aspect}首帧空间站位参考图，锁定全员左右站位、景深层次与服装道具落点。`;
  const refRe = /(【参考绑定】[^\r\n]*(?:\r?\n(?!【)[^\r\n]*)*)/;
  if (refRe.test(compiledVideoPrompt)) {
    return compiledVideoPrompt.replace(refRe, (full) => `${full.replace(/\s+$/, "")}\n${line}`);
  }
  return `${line}\n\n${compiledVideoPrompt}`;
}

async function ensureStagingImageShellNode(params: {
  canvasId: string;
  ep: EpisodeRow;
  group: DrawGroupRow;
  aspect: string;
  stagingPrompt: string;
  refNodeIds: string[];
  nodeX: number;
  rowY: number;
  remoteNodes: RemoteCanvasNode[];
  onRetry?: (msg: string) => void;
}): Promise<{ nodeId: string; title: string; created: boolean }> {
  const { canvasId, ep, group, aspect, stagingPrompt, refNodeIds, nodeX, rowY, remoteNodes, onRetry } = params;
  const stagingTitle = `${ep.episode_id}_${group.gid}_站位图`;
  const existing = remoteNodes.find((n) => n.type === "image" && n.title === stagingTitle);
  if (existing) {
    return { nodeId: existing.nodeId, title: stagingTitle, created: false };
  }
  const args = [
    "node",
    "create",
    "image",
    "--project-id",
    canvasId,
    "--mode",
    "i2i",
    "--model",
    "seedream_5.5",
    "--ratio",
    aspect,
    "--resolution",
    "1.5K",
    "--count",
    "1",
    "--prompt",
    stagingPrompt,
    "--title",
    stagingTitle,
    "--x",
    String(nodeX),
    "--y",
    String(rowY),
    "--non-interactive",
    "--format",
    "json",
  ];
  for (const nid of refNodeIds) {
    args.push("--ref", `node:${nid}`);
  }
  const imgRes = await runDreaminaCliWithRetry(args, {
    timeoutMs: 60_000,
    maxAttempts: 3,
    onRetry: (attempt, maxAttempts, reason, delayMs) => {
      onRetry?.(
        `网络异常重试创建站位图空壳 (${stagingTitle}) [${attempt}/${maxAttempts}, ${Math.round(delayMs / 1000)}s 后]: ${reason}`,
      );
    },
  });
  const ids = extractNodeAndSubmitIds(imgRes);
  const dataNodeId = (imgRes.json?.data as { nodeId?: string } | undefined)?.nodeId;
  const nodeId = ids.nodeId || dataNodeId;
  if (imgRes.exitCode !== 0 || !nodeId) {
    throw new Error(`创建首帧站位图空壳失败 (${stagingTitle}): ${extractCliError(imgRes).message}`);
  }
  remoteNodes.push({
    nodeId,
    type: "image",
    status: "empty",
    title: stagingTitle,
  });
  return { nodeId, title: stagingTitle, created: true };
}

export interface DreaminaCanvasItem {
  projectId: string;
  name: string;
  webUrl: string;
  updatedAt?: number;
}

export async function listDreaminaCanvases(): Promise<DreaminaCanvasItem[]> {
  const res = await runDreaminaCliWithRetry(["canvas", "ls", "--non-interactive", "--format", "json"], {
    timeoutMs: 25_000,
    maxAttempts: 3,
  });
  if (res.exitCode !== 0 || !res.json) {
    throw new Error(`查询即梦画布列表失败: ${extractCliError(res).message}`);
  }
  const data = (res.json.data || {}) as {
    items?: Array<{ projectId?: string; name?: string; webUrl?: string; updatedAt?: number }>;
  };
  const items = Array.isArray(data.items) ? data.items : [];
  return items
    .filter((item): item is { projectId: string; name?: string; webUrl?: string; updatedAt?: number } =>
      Boolean(item?.projectId),
    )
    .map((item) => ({
      projectId: item.projectId,
      name: item.name || item.projectId,
      webUrl: item.webUrl || `https://jimeng.jianying.com/ai-tool/ai-canvas/${item.projectId}`,
      updatedAt: item.updatedAt,
    }));
}

async function ensureEpisodeCanvas(db: StudioDb, ep: EpisodeRow, proj: ProjectRow): Promise<string> {
  if (ep.dreamina_canvas_id) return ep.dreamina_canvas_id;

  const meta = getCanvasBatchMeta(proj.project_name, ep.episode_num, getProjectMaxEpisodeNum(db, ep.project_code));

  // 1. Check DB for any sibling episode in the same 10-episode batch that already has a canvas ID
  const sibling = db
    .prepare(
      `SELECT dreamina_canvas_id FROM episodes
       WHERE project_code = ? AND episode_num BETWEEN ? AND ?
         AND dreamina_canvas_id IS NOT NULL AND dreamina_canvas_id != ''
       ORDER BY episode_num ASC LIMIT 1`,
    )
    .get(ep.project_code, meta.batchStart, meta.batchEnd) as { dreamina_canvas_id: string } | undefined;

  if (sibling?.dreamina_canvas_id) {
    db.prepare(
      `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
       WHERE project_code = ? AND episode_num BETWEEN ? AND ?
         AND (dreamina_canvas_id IS NULL OR dreamina_canvas_id = '')`,
    ).run(sibling.dreamina_canvas_id, ep.project_code, meta.batchStart, meta.batchEnd);
    ep.dreamina_canvas_id = sibling.dreamina_canvas_id;
    sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
    return sibling.dreamina_canvas_id;
  }

  // 2. Check remote Dreamina canvases for exact batch name match
  try {
    const remoteCanvases = await listDreaminaCanvases();
    const matched = remoteCanvases.find((c) => c.name === meta.canvasName);
    if (matched) {
      db.prepare(
        `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
         WHERE project_code = ? AND episode_num BETWEEN ? AND ?
           AND (dreamina_canvas_id IS NULL OR dreamina_canvas_id = '')`,
      ).run(matched.projectId, ep.project_code, meta.batchStart, meta.batchEnd);
      ep.dreamina_canvas_id = matched.projectId;
      sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
      return matched.projectId;
    }
  } catch {
    // ignore listing error and fall back to canvas create
  }

  // 3. Create new shared 10-episode batch canvas
  const res = await runDreaminaCliWithRetry(
    ["canvas", "create", meta.canvasName, "--non-interactive", "--format", "json"],
    { timeoutMs: 30_000, maxAttempts: 3 },
  );
  const data = (res.json?.data || {}) as { project?: { projectId?: string } };
  const pid = data.project?.projectId;
  if (!pid) {
    throw new Error(`创建即梦画布失败 (${meta.canvasName}): ${extractCliError(res).message}`);
  }
  db.prepare(
    `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE project_code = ? AND episode_num BETWEEN ? AND ?
       AND (dreamina_canvas_id IS NULL OR dreamina_canvas_id = '')`,
  ).run(pid, ep.project_code, meta.batchStart, meta.batchEnd);
  db.prepare("UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
    pid,
    ep.ep_uid,
  );
  ep.dreamina_canvas_id = pid;
  sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
  return pid;
}

export async function bindEpisodeBatchCanvas(
  db: StudioDb,
  epUid: string,
  canvasId: string,
): Promise<CanvasVerifyResult> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const meta = getCanvasBatchMeta(proj.project_name, ep.episode_num, getProjectMaxEpisodeNum(db, ep.project_code));

  let targetCanvasId = (canvasId || "").trim();
  if (!targetCanvasId) {
    throw new Error("请提供有效的画布 ID");
  }

  if (targetCanvasId === "__CREATE_BATCH__") {
    const res = await runDreaminaCliWithRetry(
      ["canvas", "create", meta.canvasName, "--non-interactive", "--format", "json"],
      { timeoutMs: 30_000, maxAttempts: 3 },
    );
    const data = (res.json?.data || {}) as { project?: { projectId?: string } };
    const pid = data.project?.projectId;
    if (!pid) {
      throw new Error(`创建即梦批次画布失败 (${meta.canvasName}): ${extractCliError(res).message}`);
    }
    targetCanvasId = pid;
  }

  const changedEps = db
    .prepare(
      `SELECT ep_uid FROM episodes
       WHERE project_code = ? AND episode_num BETWEEN ? AND ?
         AND COALESCE(dreamina_canvas_id, '') != ?`,
    )
    .all(ep.project_code, meta.batchStart, meta.batchEnd, targetCanvasId) as Array<{ ep_uid: string }>;

  db.prepare(
    `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE project_code = ? AND episode_num BETWEEN ? AND ?`,
  ).run(targetCanvasId, ep.project_code, meta.batchStart, meta.batchEnd);

  if (changedEps.length > 0) {
    const placeholders = changedEps.map(() => "?").join(",");
    db.prepare(
      `UPDATE video_takes
       SET dreamina_node_id = NULL, status = 'PENDING', error_message = NULL
       WHERE status != 'COMPLETED'
         AND group_uid IN (SELECT group_uid FROM draw_groups WHERE ep_uid IN (${placeholders}))`,
    ).run(...changedEps.map((e) => e.ep_uid));
    db.prepare(
      `UPDATE draw_groups
       SET status = 'LOCKED', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid IN (${placeholders}) AND status != 'SYNCED'`,
    ).run(...changedEps.map((e) => e.ep_uid));
  }

  sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
  return verifyEpisodeCanvasNodes(db, epUid);
}

async function ensureAssetImageNode(
  db: StudioDb,
  canvasId: string,
  absPath: string,
  fileMd5: string,
  title: string,
  remoteImageNodeIds: Set<string>,
  nextImageIndexRef: { value: number },
  onTelemetry?: (msg: string) => void,
): Promise<{ resourceId: string; nodeId: string }> {
  const cached = db
    .prepare("SELECT resource_id, node_id FROM asset_nodes WHERE file_md5 = ? AND canvas_id = ?")
    .get(fileMd5, canvasId) as { resource_id: string; node_id: string | null } | undefined;

  if (cached?.resource_id && cached?.node_id && remoteImageNodeIds.has(cached.node_id)) {
    return { resourceId: cached.resource_id, nodeId: cached.node_id };
  }

  let resourceId = cached?.resource_id || "";
  if (!resourceId) {
    const upRes = await runDreaminaCliWithRetry(
      [
        "resource",
        "upload",
        "--file",
        absPath,
        "--project-id",
        canvasId,
        "--non-interactive",
        "--format",
        "json",
      ],
      {
        timeoutMs: 60_000,
        maxAttempts: 4,
        onRetry: (attempt, maxAttempts, reason, delayMs) => {
          onTelemetry?.(
            `网络异常重试上传参考图 (${path.basename(absPath)}) [${attempt}/${maxAttempts}, ${Math.round(delayMs / 1000)}s 后]: ${reason}`,
          );
        },
      },
    );
    const upData = (upRes.json?.data || {}) as { resourceId?: string };
    if (upRes.exitCode !== 0 || !upData.resourceId) {
      throw new Error(`上传参考图失败 (${path.basename(absPath)}): ${extractCliError(upRes).message}`);
    }
    resourceId = upData.resourceId;
    db.prepare(
      `INSERT INTO asset_nodes (file_md5, canvas_id, resource_id, node_id) VALUES (?, ?, ?, NULL)
       ON CONFLICT(file_md5, canvas_id) DO UPDATE SET resource_id = excluded.resource_id`,
    ).run(fileMd5, canvasId, resourceId);
  }

  // Allocate unique canvas X slot before async node creation when concurrent
  const slotIdx = nextImageIndexRef.value;
  nextImageIndexRef.value += 1;

  const imgRes = await runDreaminaCliWithRetry(
    [
      "node",
      "create",
      "image",
      "--project-id",
      canvasId,
      "--resource-id",
      resourceId,
      "--import-kind",
      "local_upload",
      "--title",
      title,
      "--x",
      String(slotIdx * 380),
      "--y",
      "0",
      "--non-interactive",
      "--format",
      "json",
    ],
    {
      timeoutMs: 60_000,
      maxAttempts: 4,
      onRetry: (attempt, maxAttempts, reason, delayMs) => {
        onTelemetry?.(
          `网络异常重试创建资产图像节点 (${title}) [${attempt}/${maxAttempts}, ${Math.round(delayMs / 1000)}s 后]: ${reason}`,
        );
      },
    },
  );
  const ids = extractNodeAndSubmitIds(imgRes);
  const dataNodeId = (imgRes.json?.data as { nodeId?: string } | undefined)?.nodeId;
  const nodeId = ids.nodeId || dataNodeId;
  if (imgRes.exitCode !== 0 || !nodeId) {
    throw new Error(`创建资产图像节点失败 (${title}): ${extractCliError(imgRes).message}`);
  }

  remoteImageNodeIds.add(nodeId);

  db.prepare(
    `INSERT INTO asset_nodes (file_md5, canvas_id, resource_id, node_id) VALUES (?, ?, ?, ?)
     ON CONFLICT(file_md5, canvas_id) DO UPDATE SET
       resource_id = excluded.resource_id,
       node_id = excluded.node_id`,
  ).run(fileMd5, canvasId, resourceId, nodeId);

  return { resourceId, nodeId };
}

async function ensureEpisodeHeaderTextNode(
  epDir: string,
  canvasId: string,
  ep: EpisodeRow,
  proj: ProjectRow,
  meta: CanvasBatchMeta,
  rowY: number,
  remoteNodes: RemoteCanvasNode[],
): Promise<void> {
  const epLabel = String(ep.episode_num).padStart(2, "0");
  const headerTitle = `第${epLabel}集｜${ep.episode_id} 分组`;
  if (remoteNodes.some((n) => n.type === "text" && n.title === headerTitle)) {
    return;
  }
  const summary = [
    `# ${headerTitle}`,
    `项目：${proj.project_name} (${meta.canvasName})`,
    `分集：${ep.episode_id} | 状态：${ep.current_gate}`,
  ].join("\n");
  try {
    const textRes = await runDreaminaCliWithRetry(
      [
        "node",
        "create",
        "text",
        "--project-id",
        canvasId,
        "--title",
        headerTitle,
        "--text",
        summary,
        "--x",
        "0",
        "--y",
        String(rowY),
        "--non-interactive",
        "--format",
        "json",
      ],
      { timeoutMs: 30_000, maxAttempts: 3 },
    );
    const ids = extractNodeAndSubmitIds(textRes);
    const dataNodeId = (textRes.json?.data as { nodeId?: string } | undefined)?.nodeId;
    const nodeId = ids.nodeId || dataNodeId;
    if (textRes.exitCode === 0 && nodeId) {
      remoteNodes.push({ nodeId, type: "text", status: "ready", title: headerTitle });
    } else {
      emitTelemetry(epDir, {
        ep_uid: ep.ep_uid,
        step: "header_text_warning",
        msg: `创建分集分组标题节点警告 (${headerTitle}): ${extractCliError(textRes).message}`,
      });
    }
  } catch (err) {
    emitTelemetry(epDir, {
      ep_uid: ep.ep_uid,
      step: "header_text_warning",
      msg: `创建分集分组标题节点异常 (${headerTitle}): ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function recoverNodeIdFromErrorJson(errorMessage: string | null): string | null {
  if (!errorMessage || !errorMessage.trim().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(errorMessage) as {
      data?: { node?: { nodeId?: string } };
      creditConfirmation?: { nodeIds?: string[] };
      partialData?: { items?: Array<{ nodeId?: string }> };
    };
    return (
      parsed.data?.node?.nodeId ||
      parsed.creditConfirmation?.nodeIds?.[0] ||
      parsed.partialData?.items?.[0]?.nodeId ||
      null
    );
  } catch {
    return null;
  }
}

function extractCliError(res: CliRunResult): { message: string; quoteCredits?: number; isCeilingError?: boolean } {
  const errObj = (res.json?.error || {}) as {
    code?: number;
    message?: string;
    diagnostics?: Array<{ detail?: string; suggestion?: string }>;
  };
  const dataObj = (res.json?.data || {}) as {
    awaitingConfirmation?: { totalMaxCredits?: number };
    submissionError?: { message?: string; diagnostics?: Array<{ detail?: string }> };
  };
  const creditConf = (res.json?.creditConfirmation || {}) as {
    reason?: string;
    minimumCreditCeiling?: number;
  };
  const quoteCredits = dataObj.awaitingConfirmation?.totalMaxCredits ?? creditConf.minimumCreditCeiling;
  const isCeilingError = errObj.code === 40018 || creditConf.reason === "ceiling_too_low";

  if (isCeilingError) {
    const minStr = typeof quoteCredits === "number" ? String(quoteCredits) : "高于当前设置";
    return {
      message: `报价 ${minStr} 积分 > 当前单卡上限（未扣费，调高单卡上限后即可直接输出）`,
      quoteCredits,
      isCeilingError: true,
    };
  }

  const diag =
    errObj.diagnostics?.map((d) => d.detail).filter(Boolean).join("; ") ||
    dataObj.submissionError?.diagnostics?.map((d) => d.detail).filter(Boolean).join("; ");
  const msg = [errObj.message || dataObj.submissionError?.message, diag].filter(Boolean).join(" — ");
  return {
    message: msg || res.stderr.trim() || res.stdout.trim() || `CLI exit ${res.exitCode}`,
    quoteCredits,
  };
}

function extractNodeAndSubmitIds(res: CliRunResult): { nodeId?: string; submitId?: string } {
  const data = (res.json?.data || {}) as {
    node?: { nodeId?: string };
    submission?: { submitId?: string };
  };
  const creditConf = (res.json?.creditConfirmation || {}) as { nodeIds?: string[] };
  const partialItems = (
    (res.json?.partialData || {}) as { items?: Array<{ nodeId?: string; submitId?: string }> }
  ).items;
  const errObj = (res.json?.error || {}) as { operationRef?: string };
  return {
    nodeId: data.node?.nodeId ?? creditConf.nodeIds?.[0] ?? partialItems?.[0]?.nodeId,
    submitId: data.submission?.submitId ?? partialItems?.[0]?.submitId ?? errObj.operationRef,
  };
}

async function waitAndDownloadTake(params: {
  db: StudioDb;
  ep: EpisodeRow;
  proj: ProjectRow;
  group: DrawGroupRow;
  take: VideoTakeRow;
  canvasId: string;
  submitId: string;
  epDir: string;
  drawHash: string;
}): Promise<VideoTakeRow> {
  const { db, ep, proj, group, take, canvasId, submitId, epDir, drawHash } = params;

  emitTelemetry(epDir, {
    ep_uid: ep.ep_uid,
    group_uid: group.group_uid,
    take_uid: take.take_uid,
    step: "waiting",
    msg: `等待云端生成 (${submitId})`,
  });

  const waitRes = await runDreaminaCli(
    [
      "operation",
      "wait",
      submitId,
      "--project-id",
      canvasId,
      "--timeout",
      "600s",
      "--interval",
      "6s",
      "--format",
      "json",
    ],
    630_000,
  );

  if (waitRes.exitCode === 10) {
    const info = extractCliError(waitRes);
    db.prepare(
      "UPDATE video_takes SET status = 'AWAITING_APPROVAL', error_message = ? WHERE take_uid = ?",
    ).run(info.message, take.take_uid);
    db.prepare(
      "UPDATE draw_groups SET status = 'AWAITING_APPROVAL', credit_quote = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    ).run(info.quoteCredits ?? null, group.group_uid);
    return db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(take.take_uid) as VideoTakeRow;
  }

  if (waitRes.exitCode !== 0) {
    const info = extractCliError(waitRes);
    const nextTakeStatus = waitRes.exitCode === 20 || waitRes.exitCode === 1 ? "SUBMITTED" : "FAILED";
    const nextGroupStatus = waitRes.exitCode === 20 || waitRes.exitCode === 1 ? "DIRTY" : "BLOCKED";
    db.prepare("UPDATE video_takes SET status = ?, error_message = ? WHERE take_uid = ?").run(
      nextTakeStatus,
      info.message,
      take.take_uid,
    );
    db.prepare(
      "UPDATE draw_groups SET status = ?, dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    ).run(nextGroupStatus, info.message, group.group_uid);
    throw new Error(info.message);
  }

  const waitData = (waitRes.json?.data || {}) as {
    resources?: Array<{ resourceId?: string; state?: string }>;
  };
  const resourceId = waitData.resources?.find((r) => r.resourceId)?.resourceId;
  if (!resourceId) {
    throw new Error("operation wait 返回成功但缺少 resourceId");
  }

  const fileName = buildTakeVideoFileName(ep.episode_id, group.gid, take.take_num);
  const relFilePath = path.join("05_takes", fileName).replace(/\\/g, "/");
  const absOut = path.join(epDir, "05_takes", fileName);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  emitTelemetry(epDir, {
    ep_uid: ep.ep_uid,
    group_uid: group.group_uid,
    take_uid: take.take_uid,
    step: "downloading",
    msg: `下载成片 ${fileName}`,
  });

  const dlRes = await runDreaminaCli(
    [
      "resource",
      "download",
      resourceId,
      "--project-id",
      canvasId,
      "--output",
      absOut,
      "--non-interactive",
      "--format",
      "json",
    ],
    180_000,
  );
  if (dlRes.exitCode !== 0 || !fs.existsSync(absOut)) {
    const info = extractCliError(dlRes);
    throw new Error(`下载成品失败: ${info.message}`);
  }

  const probed = await probeVideoFile(absOut);
  const existingMain = db
    .prepare("SELECT take_uid FROM video_takes WHERE group_uid = ? AND timeline_role = 'MAIN_V1' AND take_uid != ?")
    .get(group.group_uid, take.take_uid);
  const role = existingMain ? "STANDBY_TRACK" : "MAIN_V1";

  db.prepare(
    `UPDATE video_takes SET
       rel_file_path = ?,
       dreamina_resource_id = ?,
       actual_duration_sec = ?,
       timeline_role = ?,
       is_stale = 0,
       status = 'COMPLETED',
       error_message = NULL
     WHERE take_uid = ?`,
  ).run(relFilePath, resourceId, probed.durationSec, role, take.take_uid);

  db.prepare(
    `UPDATE draw_groups SET
       h_draw_recorded = ?,
       status = 'SYNCED',
       dirty_reason = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE group_uid = ?`,
  ).run(drawHash, group.group_uid);

  emitTelemetry(epDir, {
    ep_uid: ep.ep_uid,
    group_uid: group.group_uid,
    take_uid: take.take_uid,
    step: "completed",
    duration: probed.durationSec,
    file: relFilePath,
  });

  return db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(take.take_uid) as VideoTakeRow;
}

export interface RemoteCanvasNode {
  nodeId: string;
  type: string;
  status: string;
  title: string;
}

export interface CanvasVerifyResult {
  canvasId: string | null;
  webUrl: string | null;
  batchLabel: string;
  canvasName: string;
  assetNodeCount: number;
  stagingNodeCount: number;
  videoNodeCount: number;
  remoteNodes: RemoteCanvasNode[];
  verifiedNodeIds: string[];
  readyGroupUids: string[];
  unreadyGroupUids: string[];
  allReady: boolean;
}

export async function listCanvasNodes(canvasId: string): Promise<RemoteCanvasNode[]> {
  const all: RemoteCanvasNode[] = [];
  let offset = 0;
  for (let page = 0; page < 20; page += 1) {
    const res = await runDreaminaCliWithRetry(
      [
        "node",
        "ls",
        "--project-id",
        canvasId,
        "--limit",
        "50",
        "--offset",
        String(offset),
        "--non-interactive",
        "--format",
        "json",
      ],
      { timeoutMs: 25_000, maxAttempts: 3 },
    );
    if (res.exitCode !== 0 || !res.json) {
      throw new Error(`查询画布节点失败: ${extractCliError(res).message}`);
    }
    const data = (res.json.data || {}) as {
      items?: Array<{ nodeId?: string; type?: string; status?: string; title?: string }>;
      hasMore?: boolean;
    };
    const items = Array.isArray(data.items) ? data.items : [];
    for (const item of items) {
      if (item.nodeId) {
        all.push({
          nodeId: item.nodeId,
          type: item.type || "unknown",
          status: item.status || "unknown",
          title: item.title || "",
        });
      }
    }
    if (!data.hasMore || items.length === 0) break;
    offset += items.length;
  }
  return all;
}

export async function verifyEpisodeCanvasNodes(
  db: StudioDb,
  epUid: string,
  preFetchedRemoteNodes?: RemoteCanvasNode[],
): Promise<CanvasVerifyResult> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);

  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  let canvasId = ep.dreamina_canvas_id || null;
  let webUrl = canvasId ? `https://jimeng.jianying.com/ai-tool/ai-canvas/${canvasId}` : null;
  const meta = getCanvasBatchMeta(proj.project_name, ep.episode_num, getProjectMaxEpisodeNum(db, ep.project_code));
  let remoteNodes: RemoteCanvasNode[] = [];
  if (preFetchedRemoteNodes) {
    remoteNodes = preFetchedRemoteNodes;
  } else if (canvasId) {
    try {
      remoteNodes = await listCanvasNodes(canvasId);
    } catch (err) {
      if (!isCanvasUnavailableError(err)) throw err;
      clearUnavailableCanvasBindings(db, ep.project_code, canvasId);
      canvasId = null;
      webUrl = null;
      remoteNodes = [];
    }
  }
  const remoteIds = new Set(remoteNodes.map((n) => n.nodeId));
  const remoteVideoByTitle = new Map<string, RemoteCanvasNode>();
  for (const rn of remoteNodes) {
    if (rn.type === "video" && rn.title) {
      remoteVideoByTitle.set(rn.title, rn);
    }
  }
  const stagingNodeCount = remoteNodes.filter((n) => n.type === "image" && n.title.endsWith("_站位图")).length;
  const assetNodeCount = remoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图")).length;
  const videoNodeCount = remoteNodes.filter((n) => n.type === "video").length;

  const verifiedNodeIds: string[] = [];
  const readyGroupUids: string[] = [];
  const unreadyGroupUids: string[] = [];

  for (const g of groups) {
    const desiredCount = Math.max(1, g.target_takes || proj.default_takes_per_group || 1);
    const takes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = ? ORDER BY take_num ASC")
      .all(g.group_uid) as VideoTakeRow[];
    const takeByNum = new Map<number, VideoTakeRow>();

    for (let rawTake of takes) {
      if (!rawTake.dreamina_node_id && rawTake.error_message) {
        const rec = recoverNodeIdFromErrorJson(rawTake.error_message);
        if (rec) {
          db.prepare("UPDATE video_takes SET dreamina_node_id = ? WHERE take_uid = ?").run(rec, rawTake.take_uid);
          rawTake = { ...rawTake, dreamina_node_id: rec };
        }
      }
      if (rawTake.dreamina_node_id && !remoteIds.has(rawTake.dreamina_node_id)) {
        if (rawTake.status !== "COMPLETED") {
          db.prepare(
            "UPDATE video_takes SET dreamina_node_id = NULL, status = 'PENDING', error_message = NULL WHERE take_uid = ?",
          ).run(rawTake.take_uid);
          rawTake = { ...rawTake, dreamina_node_id: null, status: "PENDING", error_message: null };
        } else {
          db.prepare("UPDATE video_takes SET dreamina_node_id = NULL WHERE take_uid = ?").run(rawTake.take_uid);
          rawTake = { ...rawTake, dreamina_node_id: null };
        }
      }
      if (!rawTake.dreamina_node_id && rawTake.status === "PENDING") {
        const expectedTitle =
          rawTake.take_num === 1 ? `${ep.episode_id}_${g.gid}` : `${ep.episode_id}_${g.gid}_T${rawTake.take_num}`;
        const matched = remoteVideoByTitle.get(expectedTitle);
        if (matched) {
          db.prepare(
            "UPDATE video_takes SET dreamina_node_id = ?, error_message = '画布节点已搭建，待确认后批量输出' WHERE take_uid = ?",
          ).run(matched.nodeId, rawTake.take_uid);
          rawTake = {
            ...rawTake,
            dreamina_node_id: matched.nodeId,
            error_message: "画布节点已搭建，待确认后批量输出",
          };
        }
      }
      if (rawTake.dreamina_node_id && remoteIds.has(rawTake.dreamina_node_id)) {
        verifiedNodeIds.push(rawTake.dreamina_node_id);
      }
      takeByNum.set(rawTake.take_num, rawTake);
    }

    if (g.status === "SYNCED") {
      readyGroupUids.push(g.group_uid);
      continue;
    }

    let groupReady = true;
    for (let n = 1; n <= desiredCount; n += 1) {
      const t = takeByNum.get(n);
      const hasLocalCompleted =
        Boolean(t && t.status === "COMPLETED" && t.is_stale === 0 && t.rel_file_path) &&
        fs.existsSync(path.join(epDir, t!.rel_file_path!));
      const hasRemoteNode = Boolean(t?.dreamina_node_id && remoteIds.has(t.dreamina_node_id));
      if (!hasLocalCompleted && !hasRemoteNode) {
        groupReady = false;
        break;
      }
    }

    if (groupReady) {
      readyGroupUids.push(g.group_uid);
    } else {
      unreadyGroupUids.push(g.group_uid);
      if (
        g.status === "AWAITING_APPROVAL" ||
        (g.dirty_reason && g.dirty_reason.includes("画布节点已搭建"))
      ) {
        db.prepare("UPDATE draw_groups SET status = 'LOCKED', dirty_reason = NULL WHERE group_uid = ?").run(
          g.group_uid,
        );
      }
    }
  }

  sseHub.broadcast("group:status", { ep_uid: epUid });
  return {
    canvasId,
    webUrl,
    batchLabel: meta.batchLabel,
    canvasName: meta.canvasName,
    assetNodeCount,
    stagingNodeCount,
    videoNodeCount,
    remoteNodes,
    verifiedNodeIds: [...new Set(verifiedNodeIds)],
    readyGroupUids,
    unreadyGroupUids,
    allReady: groups.length > 0 && unreadyGroupUids.length === 0,
  };
}

export async function runDrawForGroup(
  db: StudioDb,
  groupUid: string,
  opts: {
    dryRun?: boolean;
    extraTake?: boolean;
    stageOnly?: boolean;
    sharedRemoteNodes?: RemoteCanvasNode[];
    skipPostStageVerify?: boolean;
  } = {},
): Promise<{ takes: VideoTakeRow[]; dryRunReports?: unknown[] }> {
  const group = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(groupUid) as DrawGroupRow | undefined;
  if (!group) throw new Error(`未找到单元 ${groupUid}`);
  if (!opts.dryRun && group.human_locked !== 1) {
    throw new Error(`单元 ${group.gid} 尚未【锁本放行】，禁止抽卡`);
  }

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(group.ep_uid) as EpisodeRow;
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const projectDir = getProjectDir(proj);
  const epDir = getEpisodeDir(proj, ep.episode_id);

  let bindings: GroupBinding[] = [];
  try {
    bindings = JSON.parse(group.bindings_json) as GroupBinding[];
  } catch {
    bindings = [];
  }

  const epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL)")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const assetByTag = new Map<string, AssetRow>();
  for (const a of epAssets) {
    if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
      assetByTag.set(a.tag_name, a);
    }
  }

  // Verify every bound asset exists on disk
  const resolvedRefs: Array<{ tag: string; absPath: string; md5: string }> = [];
  for (const b of bindings) {
    const asset = assetByTag.get(b.tag);
    if (!asset || asset.status !== "READY" || !asset.rel_path || !asset.file_md5) {
      throw new Error(`参考图 ${b.tag} 缺失或未就绪，无法抽卡`);
    }
    const absPath = path.isAbsolute(asset.rel_path) ? asset.rel_path : path.join(projectDir, asset.rel_path);
    if (!fs.existsSync(absPath)) {
      throw new Error(`参考图文件不存在: ${absPath}`);
    }
    resolvedRefs.push({ tag: b.tag, absPath, md5: asset.file_md5 });
  }

  const drawHash = computeDrawHash(
    group,
    resolvedRefs.map((r) => r.md5),
  );

  // Dry-run mode: verify CLI validation locally without spending credits or creating remote nodes
  if (opts.dryRun) {
    const duration = Math.max(4, Math.min(30, Math.ceil(group.seconds)));
    const args = [
      "node",
      "create",
      "video",
      "--dry-run",
      "--mode",
      resolvedRefs.length > 0 ? "m2v" : "t2v",
      "--model",
      group.model || proj.default_model,
      "--ratio",
      group.aspect || proj.aspect_ratio,
      "--resolution",
      group.resolution || proj.resolution,
      "--duration",
      String(duration),
      "--count",
      "1",
      "--prompt",
      group.prompt_text,
      "--title",
      `${proj.project_code}_${ep.episode_id}_${group.gid}_dryrun`,
      "--submit-id",
      crypto.randomUUID(),
      "--credit-ceiling",
      String(proj.credit_ceiling_per_take),
      "--run",
      "--format",
      "json",
    ];
    for (let i = 0; i < resolvedRefs.length; i += 1) {
      args.push("--ref", `res:00000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`);
    }
    const res = await runDreaminaCli(args, 20_000);
    return {
      takes: db.prepare("SELECT * FROM video_takes WHERE group_uid = ? ORDER BY take_num").all(groupUid) as VideoTakeRow[],
      dryRunReports: [res.json || { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr }],
    };
  }

  let desiredCount = Math.max(1, group.target_takes || proj.default_takes_per_group || 1);
  if (opts.extraTake) {
    const existingTakes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = ? ORDER BY take_num ASC")
      .all(groupUid) as VideoTakeRow[];
    desiredCount = Math.max(desiredCount, existingTakes.length) + 1;
    db.prepare("UPDATE draw_groups SET target_takes = ? WHERE group_uid = ?").run(desiredCount, groupUid);
  }

  // Hard gate for normal draw: remote canvas nodes must already exist and be verified via node ls
  let preVerifiedRemoteNodes: RemoteCanvasNode[] | null = null;
  if (!opts.stageOnly && !opts.extraTake) {
    if (!ep.dreamina_canvas_id) {
      throw new Error("画布节点未核验通过，请先点击【① 搭建画布节点】确认画布上已有对应节点后再启动抽卡");
    }
    try {
      preVerifiedRemoteNodes = await listCanvasNodes(ep.dreamina_canvas_id);
    } catch (err) {
      if (!isCanvasUnavailableError(err)) throw err;
      clearUnavailableCanvasBindings(db, ep.project_code, ep.dreamina_canvas_id);
      throw new Error("原即梦画布已在服务端删除（已自动解绑旧画布），请点击【① 搭建画布】重建节点");
    }
    const preVerifiedRemoteIds = new Set(preVerifiedRemoteNodes.map((n) => n.nodeId));
    for (let n = 1; n <= desiredCount; n += 1) {
      const takeUid = `${groupUid}_take${n}`;
      let t = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow | undefined;
      if (t && !t.dreamina_node_id && t.error_message) {
        const rec = recoverNodeIdFromErrorJson(t.error_message);
        if (rec) {
          db.prepare("UPDATE video_takes SET dreamina_node_id = ? WHERE take_uid = ?").run(rec, takeUid);
          t = { ...t, dreamina_node_id: rec };
        }
      }
      const hasLocalCompleted =
        Boolean(t && t.status === "COMPLETED" && t.is_stale === 0 && t.rel_file_path) &&
        fs.existsSync(path.join(epDir, t!.rel_file_path!));
      if (hasLocalCompleted) continue;
      if (!t?.dreamina_node_id || !preVerifiedRemoteIds.has(t.dreamina_node_id)) {
        if (t?.dreamina_node_id && t.status !== "COMPLETED") {
          db.prepare(
            "UPDATE video_takes SET dreamina_node_id = NULL, status = 'PENDING', error_message = NULL WHERE take_uid = ?",
          ).run(takeUid);
        }
        throw new Error("画布节点未核验通过，请先点击【① 搭建画布节点】确认画布上已有对应节点后再启动抽卡");
      }
    }
  }

  db.prepare("UPDATE draw_groups SET status = 'RUNNING', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?").run(
    groupUid,
  );
  sseHub.broadcast("group:status", { ep_uid: ep.ep_uid, group_uid: groupUid, gid: group.gid, status: "RUNNING" });

  try {
    let canvasId = await ensureEpisodeCanvas(db, ep, proj);
    let remoteNodes: RemoteCanvasNode[];
    if (opts.sharedRemoteNodes) {
      remoteNodes = opts.sharedRemoteNodes;
    } else if (preVerifiedRemoteNodes) {
      remoteNodes = preVerifiedRemoteNodes;
    } else {
      try {
        remoteNodes = await listCanvasNodes(canvasId);
      } catch (err) {
        if (!isCanvasUnavailableError(err)) throw err;
        clearUnavailableCanvasBindings(db, ep.project_code, canvasId);
        ep.dreamina_canvas_id = null;
        canvasId = await ensureEpisodeCanvas(db, ep, proj);
        remoteNodes = await listCanvasNodes(canvasId);
      }
    }
    const remoteIds = new Set(remoteNodes.map((n) => n.nodeId));
    const remoteImageNodeIds = new Set(
      remoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图")).map((n) => n.nodeId),
    );
    const nextImageIndexRef = { value: remoteImageNodeIds.size };
    const meta = getCanvasBatchMeta(proj.project_name, ep.episode_num, getProjectMaxEpisodeNum(db, ep.project_code));
    const epRowIndex = (Math.max(1, ep.episode_num) - 1) % 10;
    const rowY = 900 + epRowIndex * 2000;

    if (opts.stageOnly || opts.extraTake) {
      await ensureEpisodeHeaderTextNode(epDir, canvasId, ep, proj, meta, rowY, remoteNodes);
    }

    // Upload assets with bounded concurrency (3), ensure real image nodes on top row (y=0), and build tag -> nodeId map
    const tagToNodeId = new Map<string, string>();
    const refNodeIdSet = new Set<string>();
    const inFlightByMd5 = new Map<string, Promise<{ resourceId: string; nodeId: string }>>();
    const uploadResults = await runWithConcurrency(resolvedRefs, 3, async (r, i) => {
      const cleanTitle = r.tag.replace(/^@/, "");
      emitTelemetry(epDir, {
        ep_uid: ep.ep_uid,
        group_uid: groupUid,
        step: "uploading_ref",
        msg: `搭建参考资产节点 ${i + 1}/${resolvedRefs.length}: ${cleanTitle}`,
      });
      let task = inFlightByMd5.get(r.md5);
      if (!task) {
        task = ensureAssetImageNode(
          db,
          canvasId,
          r.absPath,
          r.md5,
          cleanTitle,
          remoteImageNodeIds,
          nextImageIndexRef,
          (msg) =>
            emitTelemetry(epDir, {
              ep_uid: ep.ep_uid,
              group_uid: groupUid,
              step: "retrying_ref",
              msg,
            }),
        );
        inFlightByMd5.set(r.md5, task);
      }
      const assetNode = await task;
      return { tag: r.tag, cleanTitle, assetNode };
    });

    for (const { tag, cleanTitle, assetNode } of uploadResults) {
      if (!remoteIds.has(assetNode.nodeId)) {
        remoteIds.add(assetNode.nodeId);
        if (opts.sharedRemoteNodes) {
          opts.sharedRemoteNodes.push({
            nodeId: assetNode.nodeId,
            type: "image",
            status: "ready",
            title: cleanTitle,
          });
        }
      }
      tagToNodeId.set(tag, assetNode.nodeId);
      refNodeIdSet.add(assetNode.nodeId);
    }
    const refNodeIds = [...refNodeIdSet];
    const assetCategoriesByTag = new Map<string, string>();
    for (const a of epAssets) {
      if (!assetCategoriesByTag.has(a.tag_name) || a.episode_id !== null) {
        assetCategoriesByTag.set(a.tag_name, a.category);
      }
    }
    const epAspect = group.aspect || proj.aspect_ratio || "9:16";
    const groupBaseX = 420 + Math.round((group.order_index - 1) * 420);
    const stagingCheck = evaluateStagingImageNeed({
      promptText: group.prompt_text,
      bindings,
      assetCategoriesByTag,
    });

    let compiledPrompt = compilePromptWithNodeRefs(group.prompt_text, tagToNodeId);
    const videoRefNodeIds = [...refNodeIds];
    let ensuredStagingNode: { nodeId: string; title: string } | null = null;
    const ensureGroupStagingShell = async () => {
      if (ensuredStagingNode) return ensuredStagingNode;
      if (!stagingCheck.needed || refNodeIds.length === 0) return null;
      const stagingTitle = `${ep.episode_id}_${group.gid}_站位图`;
      emitTelemetry(epDir, {
        ep_uid: ep.ep_uid,
        group_uid: groupUid,
        step: "staging_layout_shell",
        msg: `搭建首帧站位图空壳 ${stagingTitle} (${stagingCheck.reason} · 不扣费)`,
      });
      const stagingPrompt = buildStagingImagePrompt(group.prompt_text, epAspect, tagToNodeId);
      const created = await ensureStagingImageShellNode({
        canvasId,
        ep,
        group,
        aspect: epAspect,
        stagingPrompt,
        refNodeIds,
        nodeX: groupBaseX,
        rowY,
        remoteNodes,
        onRetry: (msg) =>
          emitTelemetry(epDir, {
            ep_uid: ep.ep_uid,
            group_uid: groupUid,
            step: "retrying_staging_shell",
            msg,
          }),
      });
      remoteIds.add(created.nodeId);
      if (!videoRefNodeIds.includes(created.nodeId)) {
        videoRefNodeIds.push(created.nodeId);
      }
      compiledPrompt = injectStagingRefIntoVideoPrompt(compiledPrompt, created.title, created.nodeId, epAspect);
      ensuredStagingNode = created;
      return created;
    };

    if (opts.stageOnly || opts.extraTake) {
      await ensureGroupStagingShell();
    }
    const newlyStagedNodeIds: string[] = [];

    for (let n = 1; n <= desiredCount; n += 1) {
      const takeUid = `${groupUid}_take${n}`;
      let take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow | undefined;

      if (take && take.status === "COMPLETED" && take.is_stale === 0 && take.rel_file_path) {
        const absMp4 = path.join(epDir, take.rel_file_path);
        if (fs.existsSync(absMp4)) continue;
      }

      if (take && !take.dreamina_node_id && take.error_message) {
        const recovered = recoverNodeIdFromErrorJson(take.error_message);
        if (recovered) {
          db.prepare("UPDATE video_takes SET dreamina_node_id = ? WHERE take_uid = ?").run(recovered, takeUid);
          take = { ...take, dreamina_node_id: recovered };
        }
      }

      if (take && take.dreamina_node_id && !remoteIds.has(take.dreamina_node_id) && take.status !== "COMPLETED") {
        db.prepare(
          "UPDATE video_takes SET dreamina_node_id = NULL, status = 'PENDING', error_message = NULL WHERE take_uid = ?",
        ).run(takeUid);
        take = { ...take, dreamina_node_id: null, status: "PENDING", error_message: null };
      }

      if (!take) {
        const submitId = crypto.randomUUID();
        db.prepare(
          `INSERT INTO video_takes (take_uid, group_uid, take_num, dreamina_submit_id, status)
           VALUES (?, ?, ?, ?, 'PENDING')`,
        ).run(takeUid, groupUid, n, submitId);
        take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow;
      }

      const duration = Math.max(4, Math.min(30, Math.ceil(group.seconds)));
      const mode = videoRefNodeIds.length > 0 ? "m2v" : "t2v";
      const nodeTitle = n === 1 ? `${ep.episode_id}_${group.gid}` : `${ep.episode_id}_${group.gid}_T${n}`;
      const nodeX = groupBaseX;
      const nodeY = rowY + 660 + (n - 1) * 660;

      // Stage-only mode: create canvas node without --run (zero credit cost)
      if (opts.stageOnly) {
        if (take.dreamina_node_id && remoteIds.has(take.dreamina_node_id) && take.status !== "FAILED") {
          continue;
        }
        const stageArgs = [
          "node",
          "create",
          "video",
          "--project-id",
          canvasId,
          "--mode",
          mode,
          "--model",
          group.model || proj.default_model,
          "--ratio",
          epAspect,
          "--resolution",
          group.resolution || proj.resolution,
          "--duration",
          String(duration),
          "--count",
          "1",
          "--prompt",
          compiledPrompt,
          "--title",
          nodeTitle,
          "--x",
          String(nodeX),
          "--y",
          String(nodeY),
          "--non-interactive",
          "--format",
          "json",
        ];
        for (const nid of videoRefNodeIds) {
          stageArgs.push("--ref", `node:${nid}`);
        }
        emitTelemetry(epDir, {
          ep_uid: ep.ep_uid,
          group_uid: groupUid,
          take_uid: takeUid,
          step: "staging",
          msg: `搭建画布节点 ${nodeTitle} (${group.model} · ${group.resolution} · 连线 ${videoRefNodeIds.length} 个上游节点${ensuredStagingNode ? "含站位图" : ""} · 不扣费)`,
        });
        const stageRes = await runDreaminaCliWithRetry(stageArgs, {
          timeoutMs: 60_000,
          maxAttempts: 3,
          onRetry: (attempt, maxAttempts, reason, delayMs) => {
            emitTelemetry(epDir, {
              ep_uid: ep.ep_uid,
              group_uid: groupUid,
              take_uid: takeUid,
              step: "retrying_stage",
              msg: `网络异常重试搭建节点 ${nodeTitle} [${attempt}/${maxAttempts}, ${Math.round(delayMs / 1000)}s 后]: ${reason}`,
            });
          },
        });
        const ids = extractNodeAndSubmitIds(stageRes);
        if (stageRes.exitCode !== 0 || !ids.nodeId) {
          const info = extractCliError(stageRes);
          db.prepare("UPDATE video_takes SET status = 'FAILED', error_message = ? WHERE take_uid = ?").run(
            info.message,
            takeUid,
          );
          db.prepare(
            "UPDATE draw_groups SET status = 'BLOCKED', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
          ).run(info.message, groupUid);
          throw new Error(info.message);
        }
        newlyStagedNodeIds.push(ids.nodeId);
        remoteIds.add(ids.nodeId);
        if (opts.sharedRemoteNodes) {
          opts.sharedRemoteNodes.push({
            nodeId: ids.nodeId,
            type: "video",
            status: "empty",
            title: nodeTitle,
          });
        }
        db.prepare(
          "UPDATE video_takes SET dreamina_node_id = ?, status = 'PENDING', error_message = '画布节点已搭建，待确认后批量输出' WHERE take_uid = ?",
        ).run(ids.nodeId, takeUid);
        continue;
      }

      // If previously submitted (exit 20 / 1 / crash recovery), wait on the SAME submit_id — never re-submit!
      if (take.status === "SUBMITTED" && take.dreamina_submit_id) {
        await waitAndDownloadTake({
          db,
          ep,
          proj,
          group,
          take,
          canvasId,
          submitId: take.dreamina_submit_id,
          epDir,
          drawHash,
        });
        continue;
      }

      // Reuse existing canvas node (either staged or awaiting credit approval)
      if ((take.status === "PENDING" || take.status === "AWAITING_APPROVAL") && take.dreamina_node_id) {
        const effectiveCeiling = Math.max(proj.credit_ceiling_per_take, group.credit_quote || 0);
        emitTelemetry(epDir, {
          ep_uid: ep.ep_uid,
          group_uid: groupUid,
          take_uid: takeUid,
          step: "resuming_node",
          msg: `复用画布节点 ${take.dreamina_node_id} 启动输出（上限 ${effectiveCeiling} 积分）`,
        });
        await approveAndResumeTake(db, takeUid, effectiveCeiling);
        continue;
      }

      await ensureGroupStagingShell();
      const submitId = take.dreamina_submit_id || crypto.randomUUID();
      if (!take.dreamina_submit_id) {
        db.prepare("UPDATE video_takes SET dreamina_submit_id = ? WHERE take_uid = ?").run(submitId, takeUid);
      }

      const args = [
        "node",
        "create",
        "video",
        "--project-id",
        canvasId,
        "--mode",
        videoRefNodeIds.length > 0 ? "m2v" : "t2v",
        "--model",
        group.model || proj.default_model,
        "--ratio",
        epAspect,
        "--resolution",
        group.resolution || proj.resolution,
        "--duration",
        String(duration),
        "--count",
        "1",
        "--prompt",
        compiledPrompt,
        "--title",
        nodeTitle,
        "--x",
        String(nodeX),
        "--y",
        String(nodeY),
        "--submit-id",
        submitId,
        "--credit-ceiling",
        String(proj.credit_ceiling_per_take),
        "--run",
        "--non-interactive",
        "--format",
        "json",
      ];
      for (const nid of videoRefNodeIds) {
        args.push("--ref", `node:${nid}`);
      }

      emitTelemetry(epDir, {
        ep_uid: ep.ep_uid,
        group_uid: groupUid,
        take_uid: takeUid,
        step: "submitting",
        msg: `提交 ${group.gid} Take ${n} (${group.model}, ${duration}s)`,
      });

      const createRes = await runDreaminaCli(args, 60_000);
      const ids = extractNodeAndSubmitIds(createRes);
      const actualSubmitId = ids.submitId || submitId;

      if (ids.nodeId) {
        db.prepare(
          "UPDATE video_takes SET dreamina_node_id = ?, dreamina_submit_id = ? WHERE take_uid = ?",
        ).run(ids.nodeId, actualSubmitId, takeUid);
      }

      if (createRes.exitCode === 10 || extractCliError(createRes).isCeilingError) {
        const info = extractCliError(createRes);
        db.prepare(
          "UPDATE video_takes SET status = 'AWAITING_APPROVAL', error_message = ? WHERE take_uid = ?",
        ).run(info.message, takeUid);
        db.prepare(
          "UPDATE draw_groups SET status = 'AWAITING_APPROVAL', credit_quote = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
        ).run(info.quoteCredits ?? null, groupUid);
        sseHub.broadcast("group:status", {
          ep_uid: ep.ep_uid,
          group_uid: groupUid,
          gid: group.gid,
          status: "AWAITING_APPROVAL",
        });
        continue;
      }

      if (createRes.exitCode === 11 || createRes.exitCode === 13) {
        const info = extractCliError(createRes);
        const userMsg = createRes.exitCode === 11 ? `即梦需要重新登录: ${info.message}` : `策略拦截: ${info.message}`;
        db.prepare("UPDATE video_takes SET status = 'FAILED', error_message = ? WHERE take_uid = ?").run(
          userMsg,
          takeUid,
        );
        db.prepare(
          "UPDATE draw_groups SET status = 'BLOCKED', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
        ).run(userMsg, groupUid);
        throw new Error(userMsg);
      }

      if (createRes.exitCode !== 0 && createRes.exitCode !== 20 && createRes.exitCode !== 1) {
        const info = extractCliError(createRes);
        db.prepare("UPDATE video_takes SET status = 'FAILED', error_message = ? WHERE take_uid = ?").run(
          info.message,
          takeUid,
        );
        db.prepare(
          "UPDATE draw_groups SET status = 'BLOCKED', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
        ).run(info.message, groupUid);
        throw new Error(info.message);
      }

      db.prepare("UPDATE video_takes SET status = 'SUBMITTED' WHERE take_uid = ?").run(takeUid);
      const refreshedTake = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow;

      await waitAndDownloadTake({
        db,
        ep,
        proj,
        group,
        take: refreshedTake,
        canvasId,
        submitId: actualSubmitId,
        epDir,
        drawHash,
      });
    }

    if (opts.stageOnly) {
      if (newlyStagedNodeIds.length > 0 && !opts.skipPostStageVerify) {
        const verifiedAfter = new Set((await listCanvasNodes(canvasId)).map((n) => n.nodeId));
        for (const nid of newlyStagedNodeIds) {
          if (!verifiedAfter.has(nid)) {
            throw new Error(`节点 ${nid} 创建后远端画布核验未找到，请检查画布状态`);
          }
        }
      }
      db.prepare(
        "UPDATE draw_groups SET status = 'LOCKED', dirty_reason = '画布节点已搭建并核验，确认无误后点击启动抽卡', updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
      ).run(groupUid);
      sseHub.broadcast("group:status", { ep_uid: ep.ep_uid, group_uid: groupUid, gid: group.gid, status: "LOCKED" });
    }

    writeEpisodeStateSnapshot(db, ep.ep_uid);
    const takes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = ? ORDER BY take_num ASC")
      .all(groupUid) as VideoTakeRow[];
    return { takes };
  } catch (err) {
    const cur = db.prepare("SELECT status FROM draw_groups WHERE group_uid = ?").get(groupUid) as
      | { status: string }
      | undefined;
    if (cur?.status === "RUNNING") {
      const msg = err instanceof Error ? err.message : String(err);
      db.prepare(
        "UPDATE draw_groups SET status = 'BLOCKED', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
      ).run(msg, groupUid);
      sseHub.broadcast("group:status", { ep_uid: ep.ep_uid, group_uid: groupUid, gid: group.gid, status: "BLOCKED" });
    }
    throw err;
  }
}

export async function approveAndResumeTake(
  db: StudioDb,
  takeUid: string,
  creditCeiling?: number,
): Promise<VideoTakeRow> {
  let take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow | undefined;
  if (!take) throw new Error(`未找到 Take ${takeUid}`);
  if (!take.dreamina_node_id && take.error_message) {
    const recovered = recoverNodeIdFromErrorJson(take.error_message);
    if (recovered) {
      db.prepare("UPDATE video_takes SET dreamina_node_id = ? WHERE take_uid = ?").run(recovered, takeUid);
      take = { ...take, dreamina_node_id: recovered };
    }
  }
  if (!take.dreamina_node_id) throw new Error("该 Take 缺少 node_id，无法确认积分");

  const group = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(take.group_uid) as DrawGroupRow;
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(group.ep_uid) as EpisodeRow;
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const canvasId = ep.dreamina_canvas_id;
  if (!canvasId) throw new Error("缺少即梦画布 ID");

  // Auto-generate upstream staging image shell right before video generation if still empty
  const stagingTitle = `${ep.episode_id}_${group.gid}_站位图`;
  const remoteNodes = await listCanvasNodes(canvasId);
  const stagingNode = remoteNodes.find((n) => n.type === "image" && n.title === stagingTitle);
  if (stagingNode && stagingNode.status !== "success") {
    emitTelemetry(epDir, {
      ep_uid: ep.ep_uid,
      group_uid: group.group_uid,
      take_uid: takeUid,
      step: "running_staging_image",
      msg: `先自动生成上游站位图 ${stagingTitle} (${stagingNode.nodeId})...`,
    });
    const stagingCeiling = Math.max(20, proj.credit_ceiling_per_take);
    const stConfirmRes = await runDreaminaCli(
      [
        "node",
        "confirm",
        "--project-id",
        canvasId,
        "--node-id",
        stagingNode.nodeId,
        "--credit-ceiling",
        String(stagingCeiling),
        "--non-interactive",
        "--format",
        "json",
      ],
      30_000,
    );
    const stConfirmData = (stConfirmRes.json?.data || stConfirmRes.json || {}) as {
      creditConfirmationToken?: string;
    };
    if (stConfirmRes.exitCode !== 0 || !stConfirmData.creditConfirmationToken) {
      throw new Error(`站位图积分确认失败 (${stagingTitle}): ${extractCliError(stConfirmRes).message}`);
    }
    const stRunRes = await runDreaminaCli(
      [
        "node",
        "run",
        "--project-id",
        canvasId,
        "--node-id",
        stagingNode.nodeId,
        "--submit-id",
        crypto.randomUUID(),
        "--credit-token",
        stConfirmData.creditConfirmationToken,
        "--wait",
        "--timeout",
        "180s",
        "--interval",
        "4s",
        "--non-interactive",
        "--format",
        "json",
      ],
      210_000,
    );
    if (stRunRes.exitCode !== 0) {
      throw new Error(`生成上游站位图失败 (${stagingTitle}): ${extractCliError(stRunRes).message}`);
    }
    emitTelemetry(epDir, {
      ep_uid: ep.ep_uid,
      group_uid: group.group_uid,
      take_uid: takeUid,
      step: "staging_image_ready",
      msg: `✓ 上游站位图 ${stagingTitle} 已出图，开始启动视频节点...`,
    });
  }

  const ceiling = creditCeiling || Math.max(proj.credit_ceiling_per_take, group.credit_quote || 0) || proj.credit_ceiling_per_take * 2;
  const confirmRes = await runDreaminaCli(
    [
      "node",
      "confirm",
      "--project-id",
      canvasId,
      "--node-id",
      take.dreamina_node_id,
      "--credit-ceiling",
      String(ceiling),
      "--non-interactive",
      "--format",
      "json",
    ],
    30_000,
  );
  const confirmData = (confirmRes.json?.data || confirmRes.json || {}) as { creditConfirmationToken?: string };
  if (confirmRes.exitCode !== 0 || !confirmData.creditConfirmationToken) {
    const info = extractCliError(confirmRes);
    if (info.isCeilingError || confirmRes.exitCode === 10) {
      db.prepare("UPDATE video_takes SET status = 'AWAITING_APPROVAL', error_message = ? WHERE take_uid = ?").run(
        info.message,
        takeUid,
      );
      db.prepare(
        "UPDATE draw_groups SET status = 'AWAITING_APPROVAL', credit_quote = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
      ).run(info.quoteCredits ?? group.credit_quote ?? null, group.group_uid);
      sseHub.broadcast("group:status", {
        ep_uid: ep.ep_uid,
        group_uid: group.group_uid,
        gid: group.gid,
        status: "AWAITING_APPROVAL",
      });
      return db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow;
    }
    throw new Error(`积分确认失败: ${info.message}`);
  }

  const submitId = take.dreamina_submit_id || crypto.randomUUID();
  const runRes = await runDreaminaCli(
    [
      "node",
      "run",
      "--project-id",
      canvasId,
      "--node-id",
      take.dreamina_node_id,
      "--submit-id",
      submitId,
      "--credit-token",
      confirmData.creditConfirmationToken,
      "--non-interactive",
      "--format",
      "json",
    ],
    45_000,
  );
  if (runRes.exitCode !== 0 && runRes.exitCode !== 20 && runRes.exitCode !== 1) {
    throw new Error(`续跑节点失败: ${extractCliError(runRes).message}`);
  }

  db.prepare("UPDATE video_takes SET status = 'SUBMITTED', dreamina_submit_id = ? WHERE take_uid = ?").run(
    submitId,
    takeUid,
  );

  const bindings = JSON.parse(group.bindings_json) as GroupBinding[];
  const drawHash = computeDrawHash(
    group,
    bindings.map((b) => b.file_md5),
  );

  return waitAndDownloadTake({
    db,
    ep,
    proj,
    group,
    take: { ...take, dreamina_submit_id: submitId },
    canvasId,
    submitId,
    epDir,
    drawHash,
  });
}

export async function stageEpisodeBatchCanvas(
  db: StudioDb,
  epUid: string,
  opts: {
    autoRepair?: boolean;
    autoLock?: boolean;
    shouldCancel?: () => boolean;
    repairBlockedGroup?: (groupUid: string) => Promise<{ repaired: boolean; method?: string; error?: string }>;
  } = {},
): Promise<{
  canvasId: string;
  canvasName: string;
  batchLabel: string;
  webUrl: string;
  assetNodeCount: number;
  stagingNodeCount: number;
  videoNodeCount: number;
  totalAssetsPreStaged: number;
  totalGroupsStaged: number;
  totalAutoRepaired: number;
  totalFailed: number;
  episodes: Array<{
    ep_uid: string;
    episode_id: string;
    ready: number;
    total: number;
    repaired: number;
    failed: Array<{ group_uid: string; gid: string; error: string }>;
  }>;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const projectDir = getProjectDir(proj);
  const meta = getCanvasBatchMeta(proj.project_name, ep.episode_num, getProjectMaxEpisodeNum(db, ep.project_code));

  let canvasId = await ensureEpisodeCanvas(db, ep, proj);
  db.prepare(
    `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE project_code = ? AND episode_num BETWEEN ? AND ?`,
  ).run(canvasId, ep.project_code, meta.batchStart, meta.batchEnd);

  const batchEpisodes = db
    .prepare(
      `SELECT * FROM episodes
       WHERE project_code = ? AND episode_num BETWEEN ? AND ?
       ORDER BY episode_num ASC`,
    )
    .all(ep.project_code, meta.batchStart, meta.batchEnd) as EpisodeRow[];

  let totalAutoRepaired = 0;
  let totalAssetsPreStaged = 0;
  let totalGroupsStaged = 0;
  let totalFailed = 0;
  const repairedByEp = new Map<string, number>();
  const failedByEp = new Map<string, Array<{ group_uid: string; gid: string; error: string }>>();

  // Phase A: Auto-Heal & Auto-Lock (0 video credits)
  for (const epRow of batchEpisodes) {
    let epRepaired = 0;
    const epDir = getEpisodeDir(proj, epRow.episode_id);
    const groups = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(epRow.ep_uid) as DrawGroupRow[];

    for (const g of groups) {
      if (g.status !== "BLOCKED") continue;
      if (isTransientUploadOrCanvasError(g.dirty_reason)) {
        db.prepare(
          "UPDATE draw_groups SET status = 'LOCKED', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
        ).run(g.group_uid);
        db.prepare(
          "UPDATE video_takes SET status = 'PENDING', error_message = NULL WHERE group_uid = ? AND status != 'COMPLETED'",
        ).run(g.group_uid);
        epRepaired += 1;
        totalAutoRepaired += 1;
        emitTelemetry(epDir, {
          ep_uid: epRow.ep_uid,
          group_uid: g.group_uid,
          step: "auto_healed_transient",
          msg: `自动恢复网络阻塞单元 ${epRow.episode_id}_${g.gid}`,
        });
      } else if (opts.autoRepair !== false && opts.repairBlockedGroup) {
        try {
          emitTelemetry(epDir, {
            ep_uid: epRow.ep_uid,
            group_uid: g.group_uid,
            step: "auto_repairing_ai",
            msg: `正在调用 AI 自动修复阻塞单元 ${epRow.episode_id}_${g.gid}...`,
          });
          const rep = await opts.repairBlockedGroup(g.group_uid);
          if (rep.repaired) {
            epRepaired += 1;
            totalAutoRepaired += 1;
          }
        } catch (err) {
          emitTelemetry(epDir, {
            ep_uid: epRow.ep_uid,
            group_uid: g.group_uid,
            step: "auto_repair_warning",
            msg: `AI 自动修复 ${epRow.episode_id}_${g.gid} 异常: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }

    if (opts.autoLock !== false) {
      db.prepare(
        "UPDATE draw_groups SET human_locked = 1, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND status != 'BLOCKED' AND human_locked != 1",
      ).run(epRow.ep_uid);
    }
    repairedByEp.set(epRow.ep_uid, epRepaired);
  }

  // Phase B: Global Deduplicated Top-Row Asset Wall Pre-Staging (y = 0)
  let remoteNodes: RemoteCanvasNode[];
  try {
    remoteNodes = await listCanvasNodes(canvasId);
  } catch (err) {
    if (!isCanvasUnavailableError(err)) throw err;
    clearUnavailableCanvasBindings(db, ep.project_code, canvasId);
    ep.dreamina_canvas_id = null;
    canvasId = await ensureEpisodeCanvas(db, ep, proj);
    db.prepare(
      `UPDATE episodes SET dreamina_canvas_id = ?, updated_at = CURRENT_TIMESTAMP
       WHERE project_code = ? AND episode_num BETWEEN ? AND ?`,
    ).run(canvasId, ep.project_code, meta.batchStart, meta.batchEnd);
    remoteNodes = await listCanvasNodes(canvasId);
  }
  const remoteImageNodeIds = new Set(
    remoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图")).map((n) => n.nodeId),
  );
  const nextImageIndexRef = { value: remoteImageNodeIds.size };

  const uniqueAssets = new Map<string, { absPath: string; title: string; epDir: string; epUid: string }>();
  for (const epRow of batchEpisodes) {
    const epAssets = db
      .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL)")
      .all(proj.project_code, epRow.episode_id) as AssetRow[];
    const assetByTag = new Map<string, AssetRow>();
    for (const a of epAssets) {
      if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
        assetByTag.set(a.tag_name, a);
      }
    }

    const groups = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? AND status NOT IN ('SYNCED', 'BLOCKED') ORDER BY order_index ASC")
      .all(epRow.ep_uid) as DrawGroupRow[];
    const epDir = getEpisodeDir(proj, epRow.episode_id);

    for (const g of groups) {
      let bindings: GroupBinding[] = [];
      try {
        bindings = JSON.parse(g.bindings_json) as GroupBinding[];
      } catch {
        bindings = [];
      }
      for (const b of bindings) {
        const asset = assetByTag.get(b.tag);
        if (!asset || asset.status !== "READY" || !asset.rel_path || !asset.file_md5) continue;
        if (uniqueAssets.has(asset.file_md5)) continue;
        const absPath = path.isAbsolute(asset.rel_path) ? asset.rel_path : path.join(projectDir, asset.rel_path);
        if (!fs.existsSync(absPath)) continue;
        uniqueAssets.set(asset.file_md5, {
          absPath,
          title: b.tag.replace(/^@/, ""),
          epDir,
          epUid: epRow.ep_uid,
        });
      }
    }
  }

  const assetEntries = [...uniqueAssets.entries()];
  for (let i = 0; i < assetEntries.length; i += 1) {
    if (opts.shouldCancel?.()) break;
    const [md5, info] = assetEntries[i];
    const cached = db
      .prepare("SELECT node_id FROM asset_nodes WHERE file_md5 = ? AND canvas_id = ?")
      .get(md5, canvasId) as { node_id: string | null } | undefined;
    const alreadyOnCanvas = Boolean(cached?.node_id && remoteImageNodeIds.has(cached.node_id));
    if (alreadyOnCanvas) continue;

    emitTelemetry(info.epDir, {
      ep_uid: info.epUid,
      step: "batch_prestage_asset",
      msg: `批量预上传 10 集共享资产 ${i + 1}/${assetEntries.length}: ${info.title}`,
    });

    try {
      const beforeCount = remoteImageNodeIds.size;
      const created = await ensureAssetImageNode(
        db,
        canvasId,
        info.absPath,
        md5,
        info.title,
        remoteImageNodeIds,
        nextImageIndexRef,
        (msg) =>
          emitTelemetry(info.epDir, {
            ep_uid: info.epUid,
            step: "batch_retrying_asset",
            msg,
          }),
      );
      if (remoteImageNodeIds.size > beforeCount) {
        totalAssetsPreStaged += 1;
        remoteNodes.push({
          nodeId: created.nodeId,
          type: "image",
          status: "ready",
          title: info.title,
        });
      }
    } catch (err) {
      emitTelemetry(info.epDir, {
        ep_uid: info.epUid,
        step: "batch_asset_warning",
        msg: `预上传共享资产失败 (${info.title}): ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // Phase C: Stage Each Episode's Header & Video Nodes (stageOnly: true, 0 video credits)
  for (const epRow of batchEpisodes) {
    if (opts.shouldCancel?.()) break;
    const epDir = getEpisodeDir(proj, epRow.episode_id);
    const groups = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(epRow.ep_uid) as DrawGroupRow[];
    const epFailed: Array<{ group_uid: string; gid: string; error: string }> = [];

    if (groups.length > 0) {
      const epRowIndex = (Math.max(1, epRow.episode_num) - 1) % 10;
      const rowY = 900 + epRowIndex * 2000;
      await ensureEpisodeHeaderTextNode(epDir, canvasId, epRow, proj, meta, rowY, remoteNodes);

      for (const g of groups) {
        if (opts.shouldCancel?.()) break;
        if (g.status === "BLOCKED") {
          epFailed.push({ group_uid: g.group_uid, gid: g.gid, error: g.dirty_reason || "Blocked" });
          totalFailed += 1;
          continue;
        }
        if (g.human_locked !== 1 || g.status === "SYNCED") {
          continue;
        }
        try {
          await runDrawForGroup(db, g.group_uid, {
            stageOnly: true,
            sharedRemoteNodes: remoteNodes,
            skipPostStageVerify: true,
          });
          totalGroupsStaged += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          epFailed.push({ group_uid: g.group_uid, gid: g.gid, error: msg });
          totalFailed += 1;
        }
      }
    }
    failedByEp.set(epRow.ep_uid, epFailed);
  }

  // Phase D: Remote Verification
  await sleep(1500);
  const finalRemoteNodes = await listCanvasNodes(canvasId);
  const stagingNodeCount = finalRemoteNodes.filter((n) => n.type === "image" && n.title.endsWith("_站位图")).length;
  const assetNodeCount = finalRemoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图")).length;
  const videoNodeCount = finalRemoteNodes.filter((n) => n.type === "video").length;
  const webUrl = `https://jimeng.jianying.com/ai-tool/ai-canvas/${canvasId}`;

  const episodeSummaries: Array<{
    ep_uid: string;
    episode_id: string;
    ready: number;
    total: number;
    repaired: number;
    failed: Array<{ group_uid: string; gid: string; error: string }>;
  }> = [];

  for (const epRow of batchEpisodes) {
    const groupsCount = (
      db.prepare("SELECT COUNT(*) as c FROM draw_groups WHERE ep_uid = ?").get(epRow.ep_uid) as { c: number }
    ).c;
    const v = await verifyEpisodeCanvasNodes(db, epRow.ep_uid, finalRemoteNodes);
    episodeSummaries.push({
      ep_uid: epRow.ep_uid,
      episode_id: epRow.episode_id,
      ready: v.readyGroupUids.length,
      total: groupsCount,
      repaired: repairedByEp.get(epRow.ep_uid) || 0,
      failed: failedByEp.get(epRow.ep_uid) || [],
    });
  }

  sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
  sseHub.broadcast("group:status", { ep_uid: epUid });

  return {
    canvasId,
    canvasName: meta.canvasName,
    batchLabel: meta.batchLabel,
    webUrl,
    assetNodeCount,
    stagingNodeCount,
    videoNodeCount,
    totalAssetsPreStaged,
    totalGroupsStaged,
    totalAutoRepaired,
    totalFailed,
    episodes: episodeSummaries,
  };
}

export interface ProjectCanvasBatchInfo {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeUids: string[];
  episodeCount: number;
  episodesWithGroupsCount: number;
  canvasId: string | null;
}

export function listProjectCanvasBatches(db: StudioDb, projectCode: string): ProjectCanvasBatchInfo[] {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];
  if (episodes.length === 0) return [];

  const maxEp = episodes.reduce((m, e) => Math.max(m, e.episode_num), 0);
  const epsWithGroupsRows = db
    .prepare(
      `SELECT DISTINCT dg.ep_uid as ep_uid
       FROM draw_groups dg
       JOIN episodes e ON dg.ep_uid = e.ep_uid
       WHERE e.project_code = ?`,
    )
    .all(projectCode) as Array<{ ep_uid: string }>;
  const epsWithGroups = new Set(epsWithGroupsRows.map((r) => r.ep_uid));

  const buckets = new Map<number, EpisodeRow[]>();
  for (const ep of episodes) {
    const idx = Math.floor((Math.max(1, ep.episode_num) - 1) / 10);
    const arr = buckets.get(idx) || [];
    arr.push(ep);
    buckets.set(idx, arr);
  }

  const result: ProjectCanvasBatchInfo[] = [];
  const sortedKeys = [...buckets.keys()].sort((a, b) => a - b);
  for (const batchIndex of sortedKeys) {
    const group = buckets.get(batchIndex)!;
    const meta = getCanvasBatchMeta(proj.project_name, group[0].episode_num, maxEp);
    const episodesWithGroupsCount = group.filter((e) => epsWithGroups.has(e.ep_uid)).length;
    const canvasId = group.find((e) => Boolean(e.dreamina_canvas_id))?.dreamina_canvas_id || null;
    result.push({
      batchIndex,
      batchStart: meta.batchStart,
      batchEnd: meta.batchEnd,
      batchLabel: meta.batchLabel,
      canvasName: meta.canvasName,
      firstEpUid: group[0].ep_uid,
      episodeUids: group.map((e) => e.ep_uid),
      episodeCount: group.length,
      episodesWithGroupsCount,
      canvasId,
    });
  }
  return result;
}

export interface BatchCanvasRunItem {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeCount: number;
  episodesWithGroupsCount: number;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "SKIPPED" | "CANCELLED";
  canvasId: string | null;
  webUrl: string | null;
  assetNodeCount: number;
  stagingNodeCount: number;
  videoNodeCount: number;
  readyGroups: number;
  totalGroups: number;
  repaired: number;
  failedCount: number;
  message?: string;
  error?: string;
}

export interface ProjectStageAllState {
  runId: string;
  jobId: string;
  projectCode: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  startedAt: string;
  finishedAt: string | null;
  totalBatches: number;
  completedBatches: number;
  currentBatchLabel: string | null;
  currentMessage: string;
  totalGroupsStaged: number;
  totalAutoRepaired: number;
  totalFailed: number;
  batches: BatchCanvasRunItem[];
  error: string | null;
}

const stageAllRuns = new Map<string, ProjectStageAllState>();
const stageAllCancelFlags = new Map<string, boolean>();

function cloneStageAllState(state: ProjectStageAllState): ProjectStageAllState {
  return {
    ...state,
    batches: state.batches.map((b) => ({ ...b })),
  };
}

export function getStageAllBatchesStatus(projectCode: string): ProjectStageAllState | null {
  const st = stageAllRuns.get(projectCode);
  return st ? cloneStageAllState(st) : null;
}

export function cancelStageAllBatches(projectCode: string): ProjectStageAllState {
  const st = stageAllRuns.get(projectCode);
  if (!st) {
    throw new Error("未找到该项目对应的全集批量建布任务");
  }
  if (st.status === "RUNNING") {
    stageAllCancelFlags.set(projectCode, true);
    st.currentMessage = "已请求取消，等待当前步骤收尾...";
    sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(st));
  }
  return cloneStageAllState(st);
}

export function startStageAllBatches(
  db: StudioDb,
  projectCode: string,
  opts: {
    autoRepair?: boolean;
    autoLock?: boolean;
    jobId?: string;
    repairBlockedGroup?: (groupUid: string) => Promise<{ repaired: boolean; method?: string; error?: string }>;
    onFinishJob?: (jobId: string, ok: boolean, err?: string) => void;
  } = {},
): ProjectStageAllState {
  const existing = stageAllRuns.get(projectCode);
  if (existing?.status === "RUNNING") {
    throw new Error("该项目已有正在执行的全集批量建布任务");
  }

  const batchInfos = listProjectCanvasBatches(db, projectCode);
  if (batchInfos.length === 0) {
    throw new Error("该项目下暂无分集，请先完成切集与分镜提示词生成");
  }

  const runId = `BATCH_CANVAS_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const jobId = opts.jobId || runId;

  const state: ProjectStageAllState = {
    runId,
    jobId,
    projectCode,
    status: "RUNNING",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    totalBatches: batchInfos.length,
    completedBatches: 0,
    currentBatchLabel: batchInfos[0]?.batchLabel || null,
    currentMessage: `已启动全集批量建布：共 ${batchInfos.length} 组画布（10集/组，不消耗视频积分）`,
    totalGroupsStaged: 0,
    totalAutoRepaired: 0,
    totalFailed: 0,
    batches: batchInfos.map((b) => ({
      batchIndex: b.batchIndex,
      batchStart: b.batchStart,
      batchEnd: b.batchEnd,
      batchLabel: b.batchLabel,
      canvasName: b.canvasName,
      firstEpUid: b.firstEpUid,
      episodeCount: b.episodeCount,
      episodesWithGroupsCount: b.episodesWithGroupsCount,
      status: "PENDING",
      canvasId: b.canvasId,
      webUrl: b.canvasId ? `https://jimeng.jianying.com/ai-tool/ai-canvas/${b.canvasId}` : null,
      assetNodeCount: 0,
      stagingNodeCount: 0,
      videoNodeCount: 0,
      readyGroups: 0,
      totalGroups: 0,
      repaired: 0,
      failedCount: 0,
    })),
    error: null,
  };

  stageAllCancelFlags.set(projectCode, false);
  stageAllRuns.set(projectCode, state);
  sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));

  void (async () => {
    try {
      for (const item of state.batches) {
        if (stageAllCancelFlags.get(projectCode)) {
          for (const rem of state.batches) {
            if (rem.status === "PENDING") rem.status = "CANCELLED";
          }
          state.status = "CANCELLED";
          state.currentBatchLabel = null;
          state.currentMessage = `已取消全集批量建布（已完成 ${state.completedBatches}/${state.totalBatches} 批）`;
          state.finishedAt = new Date().toISOString();
          sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
          opts.onFinishJob?.(jobId, false, "用户取消任务");
          return;
        }

        if (item.episodesWithGroupsCount === 0) {
          item.status = "SKIPPED";
          item.message = "本批次暂无分镜提示词单元，已跳过";
          state.completedBatches += 1;
          state.currentBatchLabel = item.batchLabel;
          state.currentMessage = `跳过 ${item.canvasName}（暂无分镜提示词单元）`;
          sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
          continue;
        }

        item.status = "RUNNING";
        item.message = `正在创建/连接 ${item.canvasName} 并搭建节点...`;
        state.currentBatchLabel = item.batchLabel;
        state.currentMessage = `正在处理第 ${item.batchIndex + 1}/${state.totalBatches} 批：${item.canvasName}`;
        sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));

        try {
          const summary = await stageEpisodeBatchCanvas(db, item.firstEpUid, {
            autoRepair: opts.autoRepair ?? true,
            autoLock: opts.autoLock ?? true,
            repairBlockedGroup: opts.repairBlockedGroup,
            shouldCancel: () => Boolean(stageAllCancelFlags.get(projectCode)),
          });

          const readyGroups = summary.episodes.reduce((acc, e) => acc + e.ready, 0);
          const totalGroups = summary.episodes.reduce((acc, e) => acc + e.total, 0);

          item.canvasId = summary.canvasId;
          item.webUrl = summary.webUrl;
          item.assetNodeCount = summary.assetNodeCount;
          item.stagingNodeCount = summary.stagingNodeCount;
          item.videoNodeCount = summary.videoNodeCount;
          item.readyGroups = readyGroups;
          item.totalGroups = totalGroups;
          item.repaired = summary.totalAutoRepaired;
          item.failedCount = summary.totalFailed;

          state.totalGroupsStaged += summary.totalGroupsStaged;
          state.totalAutoRepaired += summary.totalAutoRepaired;
          state.totalFailed += summary.totalFailed;

          if (stageAllCancelFlags.get(projectCode)) {
            item.status = "CANCELLED";
            item.message = `取消前已就绪 ${readyGroups}/${totalGroups} 组`;
            for (const rem of state.batches) {
              if (rem.status === "PENDING") rem.status = "CANCELLED";
            }
            state.status = "CANCELLED";
            state.currentBatchLabel = null;
            state.currentMessage = `已取消全集批量建布（${item.canvasName} 中断）`;
            state.finishedAt = new Date().toISOString();
            sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
            opts.onFinishJob?.(jobId, false, "用户取消任务");
            return;
          }

          if (summary.totalFailed > 0) {
            item.status = "FAILED";
            item.error = `${summary.totalFailed} 个单元搭建或修复失败`;
            item.message = `就绪 ${readyGroups}/${totalGroups} 组，待处理 ${summary.totalFailed} 组`;
          } else {
            item.status = "SUCCEEDED";
            item.message = `已就绪 ${readyGroups}/${totalGroups} 组（资产 ${summary.assetNodeCount} / 视频 ${summary.videoNodeCount}）`;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          item.status = "FAILED";
          item.error = msg;
          item.failedCount += 1;
          state.totalFailed += 1;
          item.message = `搭建失败: ${msg}`;
        }

        state.completedBatches += 1;
        sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
      }

      const anyFailed = state.batches.some((b) => b.status === "FAILED") || state.totalFailed > 0;
      state.status = anyFailed ? "FAILED" : "SUCCEEDED";
      state.currentBatchLabel = null;
      state.finishedAt = new Date().toISOString();
      state.currentMessage = anyFailed
        ? `全集批量建布已完成，其中 ${state.totalFailed} 个单元需要处理`
        : `全集 ${state.totalBatches} 批画布搭建完成（搭建 ${state.totalGroupsStaged} 组，自愈 ${state.totalAutoRepaired} 组，0 视频积分）`;
      if (anyFailed) {
        state.error = `${state.totalFailed} 个单元搭建或修复未完成`;
      }

      sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
      sseHub.broadcast("episodes:updated", { project_code: projectCode });
      opts.onFinishJob?.(jobId, !anyFailed, anyFailed ? state.currentMessage : undefined);
    } catch (fatal) {
      const msg = fatal instanceof Error ? fatal.message : String(fatal);
      state.status = "FAILED";
      state.error = msg;
      state.currentBatchLabel = null;
      state.currentMessage = `全集批量建布异常终止: ${msg}`;
      state.finishedAt = new Date().toISOString();
      sseHub.broadcast("draw:batch-all-progress", cloneStageAllState(state));
      opts.onFinishJob?.(jobId, false, msg);
    }
  })();

  return cloneStageAllState(state);
}

export type BatchCanvasAuditStatus =
  | "HEALTHY"
  | "DELETED_CANVAS"
  | "MISSING_CANVAS"
  | "INCOMPLETE"
  | "NO_PROMPTS";

export interface BatchCanvasAuditItem {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeCount: number;
  episodesWithGroupsCount: number;
  status: BatchCanvasAuditStatus;
  canvasId: string | null;
  webUrl: string | null;
  cleanedDeletedCanvasId: string | null;
  assetsExpected: number;
  assetsPresent: number;
  missingAssetNames: string[];
  headersExpected: number;
  headersPresent: number;
  missingHeaderTitles: string[];
  stagingExpected: number;
  stagingPresent: number;
  missingStagingTitles: string[];
  videosExpected: number;
  videosPresent: number;
  missingVideoTitles: string[];
}

export interface ProjectCanvasAuditReport {
  projectCode: string;
  projectName: string;
  auditedAt: string;
  summary: {
    totalBatches: number;
    healthyBatches: number;
    deletedBatches: number;
    missingCanvasBatches: number;
    incompleteBatches: number;
    noPromptBatches: number;
    totalMissingAssets: number;
    totalMissingHeaders: number;
    totalMissingStaging: number;
    totalMissingVideos: number;
  };
  batches: BatchCanvasAuditItem[];
}

export async function auditProjectCanvases(
  db: StudioDb,
  projectCode: string,
  opts: {
    autoCleanDeleted?: boolean;
    remoteCanvasesOverride?: DreaminaCanvasItem[];
    remoteNodesByCanvasOverride?: Map<string, RemoteCanvasNode[]>;
  } = {},
): Promise<ProjectCanvasAuditReport> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const batchInfos = listProjectCanvasBatches(db, projectCode);
  const remoteCanvases = opts.remoteCanvasesOverride ?? (await listDreaminaCanvases());
  const remoteCanvasIds = new Set(remoteCanvases.map((c) => c.projectId));

  const auditBatches: BatchCanvasAuditItem[] = [];

  for (const b of batchInfos) {
    const expectedAssets = new Map<string, string>();
    const expectedHeaders: string[] = [];
    const expectedStagingTitles: string[] = [];
    const expectedVideos: Array<{ title: string; nodeId: string | null }> = [];

    for (const epUid of b.episodeUids) {
      const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
      if (!ep) continue;
      const epDir = getEpisodeDir(proj, ep.episode_id);
      const groups = db
        .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
        .all(epUid) as DrawGroupRow[];

      if (groups.length === 0) continue;

      const epLabel = String(ep.episode_num).padStart(2, "0");
      expectedHeaders.push(`第${epLabel}集｜${ep.episode_id} 分组`);

      const epAssets = db
        .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL)")
        .all(proj.project_code, ep.episode_id) as AssetRow[];
      const assetByTag = new Map<string, AssetRow>();
      const assetCategoriesByTag = new Map<string, string>();
      for (const a of epAssets) {
        if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
          assetByTag.set(a.tag_name, a);
        }
        if (!assetCategoriesByTag.has(a.tag_name) || a.episode_id !== null) {
          assetCategoriesByTag.set(a.tag_name, a.category);
        }
      }

      for (const g of groups) {
        if (g.status === "SYNCED") continue;

        let bindings: GroupBinding[] = [];
        try {
          bindings = JSON.parse(g.bindings_json) as GroupBinding[];
        } catch {
          bindings = [];
        }

        for (const bind of bindings) {
          const asset = assetByTag.get(bind.tag);
          if (!asset || asset.status !== "READY" || !asset.rel_path || !asset.file_md5) continue;
          if (!expectedAssets.has(asset.file_md5)) {
            expectedAssets.set(asset.file_md5, bind.tag.replace(/^@/, ""));
          }
        }

        const stagingCheck = evaluateStagingImageNeed({
          promptText: g.prompt_text,
          bindings,
          assetCategoriesByTag,
        });
        if (stagingCheck.needed && bindings.length > 0) {
          expectedStagingTitles.push(`${ep.episode_id}_${g.gid}_站位图`);
        }

        const desiredCount = Math.max(1, g.target_takes || proj.default_takes_per_group || 1);
        const takes = db
          .prepare("SELECT * FROM video_takes WHERE group_uid = ? ORDER BY take_num ASC")
          .all(g.group_uid) as VideoTakeRow[];
        const takeByNum = new Map<number, VideoTakeRow>();
        for (const t of takes) {
          takeByNum.set(t.take_num, t);
        }

        for (let n = 1; n <= desiredCount; n += 1) {
          const t = takeByNum.get(n);
          const hasLocalCompleted =
            Boolean(t && t.status === "COMPLETED" && t.is_stale === 0 && t.rel_file_path) &&
            fs.existsSync(path.join(epDir, t!.rel_file_path!));
          if (hasLocalCompleted) continue;
          const expectedTitle = n === 1 ? `${ep.episode_id}_${g.gid}` : `${ep.episode_id}_${g.gid}_T${n}`;
          expectedVideos.push({
            title: expectedTitle,
            nodeId: t?.dreamina_node_id || null,
          });
        }
      }
    }

    const expectedAssetNames = [...expectedAssets.values()];

    if (b.episodesWithGroupsCount === 0) {
      auditBatches.push({
        batchIndex: b.batchIndex,
        batchStart: b.batchStart,
        batchEnd: b.batchEnd,
        batchLabel: b.batchLabel,
        canvasName: b.canvasName,
        firstEpUid: b.firstEpUid,
        episodeCount: b.episodeCount,
        episodesWithGroupsCount: b.episodesWithGroupsCount,
        status: "NO_PROMPTS",
        canvasId: b.canvasId,
        webUrl: b.canvasId ? `https://jimeng.jianying.com/ai-tool/ai-canvas/${b.canvasId}` : null,
        cleanedDeletedCanvasId: null,
        assetsExpected: 0,
        assetsPresent: 0,
        missingAssetNames: [],
        headersExpected: 0,
        headersPresent: 0,
        missingHeaderTitles: [],
        stagingExpected: 0,
        stagingPresent: 0,
        missingStagingTitles: [],
        videosExpected: 0,
        videosPresent: 0,
        missingVideoTitles: [],
      });
      continue;
    }

    if (!b.canvasId) {
      auditBatches.push({
        batchIndex: b.batchIndex,
        batchStart: b.batchStart,
        batchEnd: b.batchEnd,
        batchLabel: b.batchLabel,
        canvasName: b.canvasName,
        firstEpUid: b.firstEpUid,
        episodeCount: b.episodeCount,
        episodesWithGroupsCount: b.episodesWithGroupsCount,
        status: "MISSING_CANVAS",
        canvasId: null,
        webUrl: null,
        cleanedDeletedCanvasId: null,
        assetsExpected: expectedAssetNames.length,
        assetsPresent: 0,
        missingAssetNames: expectedAssetNames,
        headersExpected: expectedHeaders.length,
        headersPresent: 0,
        missingHeaderTitles: expectedHeaders,
        stagingExpected: expectedStagingTitles.length,
        stagingPresent: 0,
        missingStagingTitles: expectedStagingTitles,
        videosExpected: expectedVideos.length,
        videosPresent: 0,
        missingVideoTitles: expectedVideos.map((v) => v.title),
      });
      continue;
    }

    let remoteNodes: RemoteCanvasNode[] | null = null;
    let canvasDeleted = !remoteCanvasIds.has(b.canvasId);

    if (!canvasDeleted) {
      try {
        remoteNodes =
          opts.remoteNodesByCanvasOverride?.get(b.canvasId) ?? (await listCanvasNodes(b.canvasId));
      } catch (err) {
        if (isCanvasUnavailableError(err)) {
          canvasDeleted = true;
        } else {
          throw err;
        }
      }
    }

    if (canvasDeleted || !remoteNodes) {
      const deletedId = b.canvasId;
      if (opts.autoCleanDeleted !== false) {
        clearUnavailableCanvasBindings(db, projectCode, deletedId);
      }
      auditBatches.push({
        batchIndex: b.batchIndex,
        batchStart: b.batchStart,
        batchEnd: b.batchEnd,
        batchLabel: b.batchLabel,
        canvasName: b.canvasName,
        firstEpUid: b.firstEpUid,
        episodeCount: b.episodeCount,
        episodesWithGroupsCount: b.episodesWithGroupsCount,
        status: "DELETED_CANVAS",
        canvasId: null,
        webUrl: null,
        cleanedDeletedCanvasId: deletedId,
        assetsExpected: expectedAssetNames.length,
        assetsPresent: 0,
        missingAssetNames: expectedAssetNames,
        headersExpected: expectedHeaders.length,
        headersPresent: 0,
        missingHeaderTitles: expectedHeaders,
        stagingExpected: expectedStagingTitles.length,
        stagingPresent: 0,
        missingStagingTitles: expectedStagingTitles,
        videosExpected: expectedVideos.length,
        videosPresent: 0,
        missingVideoTitles: expectedVideos.map((v) => v.title),
      });
      continue;
    }

    const remoteImageNodes = remoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图"));
    const remoteImageIds = new Set(remoteImageNodes.map((n) => n.nodeId));
    const remoteImageTitles = new Set(remoteImageNodes.map((n) => n.title).filter(Boolean));
    const remoteTextTitles = new Set(remoteNodes.filter((n) => n.type === "text" && n.title).map((n) => n.title));
    const remoteStagingTitles = new Set(
      remoteNodes.filter((n) => n.type === "image" && n.title.endsWith("_站位图")).map((n) => n.title),
    );
    const remoteVideoIds = new Set(remoteNodes.filter((n) => n.type === "video").map((n) => n.nodeId));
    const remoteVideoTitles = new Set(remoteNodes.filter((n) => n.type === "video" && n.title).map((n) => n.title));

    let assetsPresent = 0;
    const missingAssetNames: string[] = [];
    for (const [md5, title] of expectedAssets.entries()) {
      const cached = db
        .prepare("SELECT node_id FROM asset_nodes WHERE file_md5 = ? AND canvas_id = ?")
        .get(md5, b.canvasId) as { node_id: string | null } | undefined;
      if ((cached?.node_id && remoteImageIds.has(cached.node_id)) || remoteImageTitles.has(title)) {
        assetsPresent += 1;
      } else {
        missingAssetNames.push(title);
      }
    }

    let headersPresent = 0;
    const missingHeaderTitles: string[] = [];
    for (const ht of expectedHeaders) {
      if (remoteTextTitles.has(ht)) {
        headersPresent += 1;
      } else {
        missingHeaderTitles.push(ht);
      }
    }

    let stagingPresent = 0;
    const missingStagingTitles: string[] = [];
    for (const st of expectedStagingTitles) {
      if (remoteStagingTitles.has(st)) {
        stagingPresent += 1;
      } else {
        missingStagingTitles.push(st);
      }
    }

    let videosPresent = 0;
    const missingVideoTitles: string[] = [];
    for (const ev of expectedVideos) {
      if ((ev.nodeId && remoteVideoIds.has(ev.nodeId)) || remoteVideoTitles.has(ev.title)) {
        videosPresent += 1;
      } else {
        missingVideoTitles.push(ev.title);
      }
    }

    const healthy =
      missingAssetNames.length === 0 &&
      missingHeaderTitles.length === 0 &&
      missingStagingTitles.length === 0 &&
      missingVideoTitles.length === 0;

    auditBatches.push({
      batchIndex: b.batchIndex,
      batchStart: b.batchStart,
      batchEnd: b.batchEnd,
      batchLabel: b.batchLabel,
      canvasName: b.canvasName,
      firstEpUid: b.firstEpUid,
      episodeCount: b.episodeCount,
      episodesWithGroupsCount: b.episodesWithGroupsCount,
      status: healthy ? "HEALTHY" : "INCOMPLETE",
      canvasId: b.canvasId,
      webUrl: `https://jimeng.jianying.com/ai-tool/ai-canvas/${b.canvasId}`,
      cleanedDeletedCanvasId: null,
      assetsExpected: expectedAssetNames.length,
      assetsPresent,
      missingAssetNames,
      headersExpected: expectedHeaders.length,
      headersPresent,
      missingHeaderTitles,
      stagingExpected: expectedStagingTitles.length,
      stagingPresent,
      missingStagingTitles,
      videosExpected: expectedVideos.length,
      videosPresent,
      missingVideoTitles,
    });
  }

  return {
    projectCode: proj.project_code,
    projectName: proj.project_name,
    auditedAt: new Date().toISOString(),
    summary: {
      totalBatches: auditBatches.length,
      healthyBatches: auditBatches.filter((x) => x.status === "HEALTHY").length,
      deletedBatches: auditBatches.filter((x) => x.status === "DELETED_CANVAS").length,
      missingCanvasBatches: auditBatches.filter((x) => x.status === "MISSING_CANVAS").length,
      incompleteBatches: auditBatches.filter((x) => x.status === "INCOMPLETE").length,
      noPromptBatches: auditBatches.filter((x) => x.status === "NO_PROMPTS").length,
      totalMissingAssets: auditBatches.reduce((s, x) => s + x.missingAssetNames.length, 0),
      totalMissingHeaders: auditBatches.reduce((s, x) => s + x.missingHeaderTitles.length, 0),
      totalMissingStaging: auditBatches.reduce((s, x) => s + x.missingStagingTitles.length, 0),
      totalMissingVideos: auditBatches.reduce((s, x) => s + x.missingVideoTitles.length, 0),
    },
    batches: auditBatches,
  };
}
