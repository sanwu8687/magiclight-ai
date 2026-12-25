import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { createCreativeItem } from "./asset-manager.js";
import { getFfmpegBinary } from "./auto-editor.js";
import { getRepoRoot, type StudioDb } from "./db.js";
import { getProjectDir } from "./fingerprint.js";
import { sseHub } from "./sse.js";
import { updateTrackedJobProgress } from "./task-center.js";
import type {
  AssetRow,
  CreativeBlueprint,
  CreativeTemplateRow,
  DirectVideoChannel,
  EpisodeRow,
  ProjectRow,
  ProjectVideoAnalysisItem,
  ScriptCreativeProposal,
  VideoAnalysisGroupStatus,
  VideoAnalysisMeta,
  VideoProxyPreset,
  VisionEngineMode,
} from "./types.js";
import { probeVideoFile } from "../workers/dreamina-worker.js";
import {
  compileManualCreativeBrief,
  extractJsonObject,
  getCreativeCategory,
  resolveDialogueLanguage,
  saveBlueprintAndGroups,
} from "../workers/creative-planner.js";
import { invokeSelectedLlm } from "../workers/skill-runner.js";
import {
  applyRecaptionToMeta,
  applyRetranscribeToMeta,
  applySegmentUpdatesToMeta,
  attachSourceClipsToGroups,
  extractAndPreprocessVideoFiles,
  synthesizeBlueprintFromVideoMeta,
} from "../workers/video-analyzer.js";

const execFileAsync = promisify(execFile);
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|m4v|avi)$/i;

interface ProjectVideoAnalysisRow {
  va_uid: string;
  project_code: string;
  title: string;
  video_path: string;
  file_hash: string;
  duration_sec: number;
  resolution: string;
  cover_frame_path: string;
  contact_sheet_path: string;
  category_id: string;
  status: VideoAnalysisGroupStatus;
  analysis_meta_json: string;
  blueprint_json: string | null;
  vision_engine: string;
  used_provider_id: string;
  linked_ep_uids_json: string;
  last_job_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToItem(row: ProjectVideoAnalysisRow, validEpUids?: Set<string>): ProjectVideoAnalysisItem {
  const rawMeta = parseJsonSafe<VideoAnalysisMeta | null>(row.analysis_meta_json, null);
  const analysis_meta = rawMeta && Array.isArray(rawMeta.segments) ? rawMeta : null;
  const blueprint = parseJsonSafe<CreativeBlueprint | null>(row.blueprint_json, null);
  const linkedRaw = parseJsonSafe<string[]>(row.linked_ep_uids_json, []);
  const linked_ep_uids = validEpUids ? linkedRaw.filter((id) => validEpUids.has(id)) : linkedRaw;

  return {
    va_uid: row.va_uid,
    project_code: row.project_code,
    title: row.title,
    video_path: row.video_path,
    file_hash: row.file_hash,
    duration_sec: Number(row.duration_sec || 0),
    resolution: row.resolution || "",
    cover_frame_path: row.cover_frame_path || "",
    contact_sheet_path: row.contact_sheet_path || "",
    category_id: row.category_id || "drama_promo",
    status: row.status,
    analysis_meta,
    blueprint,
    vision_engine: row.vision_engine || "",
    used_provider_id: row.used_provider_id || "",
    linked_ep_uids,
    last_job_id: row.last_job_id || null,
    last_error: row.last_error || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function getLibraryGroupDir(proj: ProjectRow, vaUid: string): string {
  return path.join(getProjectDir(proj), "00_video_library", vaUid);
}

function requireProject(db: StudioDb, projectCode: string): ProjectRow {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  return proj;
}

function requireAnalysisRow(db: StudioDb, vaUid: string): { row: ProjectVideoAnalysisRow; proj: ProjectRow } {
  const row = db
    .prepare("SELECT * FROM project_video_analyses WHERE va_uid = ?")
    .get(vaUid) as ProjectVideoAnalysisRow | undefined;
  if (!row) throw new Error(`未找到视频反推组 ${vaUid}`);
  const proj = requireProject(db, row.project_code);
  return { row, proj };
}

function computeQuickFileFingerprint(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    const hash = crypto.createHash("md5");
    hash.update(`${st.size}:`);
    const fd = fs.openSync(filePath, "r");
    try {
      const headLen = Math.min(65536, st.size);
      const headBuf = Buffer.alloc(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      hash.update(headBuf);
      if (st.size > 65536) {
        const tailLen = Math.min(65536, st.size - 65536);
        const tailBuf = Buffer.alloc(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
        hash.update(tailBuf);
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest("hex");
  } catch {
    return crypto.createHash("md5").update(filePath).digest("hex");
  }
}

async function extractFastCoverFrame(videoPath: string, durationSec: number, coverOutPath: string): Promise<string> {
  try {
    const ff = getFfmpegBinary();
    const ts = Math.min(0.35, Math.max(0, durationSec * 0.15));
    fs.mkdirSync(path.dirname(coverOutPath), { recursive: true });
    await execFileAsync(
      ff,
      ["-y", "-loglevel", "error", "-ss", ts.toFixed(2), "-i", videoPath, "-frames:v", "1", "-q:v", "3", coverOutPath],
      { timeout: 12_000, windowsHide: true },
    );
    return fs.existsSync(coverOutPath) ? coverOutPath : "";
  } catch {
    return "";
  }
}

function scanVideoFolder(folderPath: string, maxDepth = 2): Array<{ videoPath: string; title: string }> {
  const out: Array<{ videoPath: string; title: string }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && entry.name !== "00_video_library") {
          walk(full, depth + 1);
        }
      } else if (entry.isFile() && VIDEO_EXT_RE.test(entry.name)) {
        out.push({
          videoPath: full,
          title: entry.name.replace(/\.[^/.]+$/, "").trim() || entry.name,
        });
      }
    }
  };
  walk(path.resolve(folderPath), 0);
  return out;
}

const backfilledDbProjects = new Set<string>();

function backfillKey(db: StudioDb, projectCode: string): string {
  const dbName = (db as unknown as { name?: string }).name || "mem";
  return `${dbName}::${projectCode}`;
}

function backfillLegacyEpisodeVideos(db: StudioDb, projectCode: string): void {
  const key = backfillKey(db, projectCode);
  if (backfilledDbProjects.has(key)) return;
  backfilledDbProjects.add(key);

  const existingRows = db
    .prepare("SELECT va_uid, video_path FROM project_video_analyses WHERE project_code = ?")
    .all(projectCode) as Array<{ va_uid: string; video_path: string }>;
  if (existingRows.length > 0) return;
  const knownPaths = new Set(existingRows.map((r) => path.resolve(r.video_path).toLowerCase()));

  const epRows = db
    .prepare(
      "SELECT * FROM episodes WHERE project_code = ? AND source_video_path IS NOT NULL AND source_video_path != '' ORDER BY episode_num ASC",
    )
    .all(projectCode) as EpisodeRow[];

  for (const ep of epRows) {
    const rawPath = ep.source_video_path?.trim();
    if (!rawPath) continue;
    const norm = path.resolve(rawPath).toLowerCase();
    if (knownPaths.has(norm)) continue;

    const bp = parseJsonSafe<CreativeBlueprint | null>(ep.blueprint_json, null);
    const meta = bp?.analysis_meta && Array.isArray(bp.analysis_meta.segments) ? bp.analysis_meta : null;
    if (!meta && !fs.existsSync(rawPath)) continue;

    const hasMatchedBlueprint = Boolean(
      bp &&
        Array.isArray(bp.beats) &&
        bp.beats.length > 0 &&
        bp.analyzed_video_path &&
        path.resolve(bp.analyzed_video_path).toLowerCase() === norm,
    );

    const status: VideoAnalysisGroupStatus = hasMatchedBlueprint
      ? "ANALYZED"
      : meta && meta.segments.length > 0
        ? "PREPROCESSED"
        : "UPLOADED";

    const vaUid = `VA_LEGACY_${ep.ep_uid}`;
    const baseName = path.basename(rawPath).replace(/\.[^/.]+$/, "") || ep.title || ep.episode_id;
    const coverFrame =
      meta?.segments[0]?.start_frame_path && fs.existsSync(meta.segments[0].start_frame_path)
        ? meta.segments[0].start_frame_path
        : "";

    db.prepare(
      `INSERT OR IGNORE INTO project_video_analyses (
         va_uid, project_code, title, video_path, file_hash, duration_sec, resolution,
         cover_frame_path, contact_sheet_path, category_id, status, analysis_meta_json,
         blueprint_json, vision_engine, used_provider_id, linked_ep_uids_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      vaUid,
      projectCode,
      baseName,
      rawPath,
      computeQuickFileFingerprint(rawPath),
      Number(meta?.duration_sec || 0),
      meta?.resolution || "",
      coverFrame,
      meta?.contact_sheet_path || "",
      ep.category_id || "drama_promo",
      status,
      meta ? JSON.stringify(meta) : "{}",
      hasMatchedBlueprint && bp ? JSON.stringify(bp) : null,
      bp?.analyzed_vision_engine || "",
      bp?.analyzed_vision_engine || "",
      JSON.stringify([ep.ep_uid]),
    );
    knownPaths.add(norm);
  }
}

export function listProjectVideoAnalyses(db: StudioDb, projectCode: string): ProjectVideoAnalysisItem[] {
  requireProject(db, projectCode);
  backfillLegacyEpisodeVideos(db, projectCode);

  const validEpUids = new Set(
    (db.prepare("SELECT ep_uid FROM episodes WHERE project_code = ?").all(projectCode) as Array<{ ep_uid: string }>).map(
      (e) => e.ep_uid,
    ),
  );
  const rows = db
    .prepare("SELECT * FROM project_video_analyses WHERE project_code = ? ORDER BY created_at DESC, rowid DESC")
    .all(projectCode) as ProjectVideoAnalysisRow[];
  return rows.map((r) => rowToItem(r, validEpUids));
}

export function getProjectVideoAnalysis(db: StudioDb, vaUid: string): ProjectVideoAnalysisItem {
  const { row } = requireAnalysisRow(db, vaUid);
  const validEpUids = new Set(
    (db.prepare("SELECT ep_uid FROM episodes WHERE project_code = ?").all(row.project_code) as Array<{ ep_uid: string }>).map(
      (e) => e.ep_uid,
    ),
  );
  return rowToItem(row, validEpUids);
}

export async function importProjectVideos(
  db: StudioDb,
  projectCode: string,
  input: {
    items?: Array<{
      title?: string;
      videoPath?: string;
      base64Data?: string;
      filename?: string;
      categoryId?: string;
    }>;
    folderPath?: string;
    categoryId?: string;
  },
): Promise<{ ok: true; imported: ProjectVideoAnalysisItem[]; skippedDuplicates: number }> {
  const proj = requireProject(db, projectCode);
  const existingRows = db
    .prepare("SELECT video_path, file_hash FROM project_video_analyses WHERE project_code = ?")
    .all(projectCode) as Array<{ video_path: string; file_hash: string }>;
  const existingPaths = new Set(existingRows.map((r) => path.resolve(r.video_path).toLowerCase()));
  const existingHashes = new Set(existingRows.map((r) => r.file_hash).filter(Boolean));

  const entries: Array<{
    title?: string;
    videoPath?: string;
    base64Data?: string;
    filename?: string;
    categoryId?: string;
  }> = [...(input.items || [])];

  if (input.folderPath?.trim()) {
    const cleanDir = path.resolve(input.folderPath.trim());
    if (!fs.existsSync(cleanDir)) {
      throw new Error(`视频目录不存在: ${cleanDir}`);
    }
    const found = scanVideoFolder(cleanDir);
    for (const f of found) {
      entries.push({ videoPath: f.videoPath, title: f.title, categoryId: input.categoryId });
    }
  }

  if (entries.length === 0) {
    throw new Error("请至少上传 1 个视频文件、填写本地路径或扫描包含视频的目录");
  }

  const imported: ProjectVideoAnalysisItem[] = [];
  let skippedDuplicates = 0;
  const defaultCategory = input.categoryId || proj.default_category || "drama_promo";

  for (const entry of entries) {
    const vaUid = `VA_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const groupDir = getLibraryGroupDir(proj, vaUid);
    let targetPath = "";
    let fileHash = "";
    let fallbackName = entry.title?.trim() || "";

    if (entry.base64Data) {
      const cleanB64 = entry.base64Data.replace(/^data:[^;]+;base64,/, "");
      const buf = Buffer.from(cleanB64, "base64");
      fileHash = crypto.createHash("md5").update(buf).digest("hex");
      if (existingHashes.has(fileHash)) {
        skippedDuplicates += 1;
        continue;
      }
      const safeName = (entry.filename || "reference.mp4").replace(/[<>:"/\\|?*]+/g, "_").trim();
      fs.mkdirSync(groupDir, { recursive: true });
      targetPath = path.join(groupDir, `source_${safeName}`);
      fs.writeFileSync(targetPath, buf);
      if (!fallbackName) {
        fallbackName = safeName.replace(/\.[^/.]+$/, "") || safeName;
      }
    } else if (entry.videoPath?.trim()) {
      const resolved = path.resolve(entry.videoPath.trim());
      if (!fs.existsSync(resolved)) {
        throw new Error(`参考视频文件不存在: ${resolved}`);
      }
      const normPath = resolved.toLowerCase();
      fileHash = computeQuickFileFingerprint(resolved);
      if (existingPaths.has(normPath) || (fileHash && existingHashes.has(fileHash))) {
        skippedDuplicates += 1;
        continue;
      }
      targetPath = resolved;
      if (!fallbackName) {
        fallbackName = path.basename(resolved).replace(/\.[^/.]+$/, "") || path.basename(resolved);
      }
    } else {
      continue;
    }

    let durationSec = 0;
    let resolution = "";
    try {
      const probed = await probeVideoFile(targetPath);
      durationSec = Number(probed.durationSec.toFixed(2));
      resolution = probed.resolution;
    } catch {
      // keep defaults; full probe will verify
    }
    const coverPath = await extractFastCoverFrame(targetPath, durationSec, path.join(groupDir, "cover.jpg"));

    db.prepare(
      `INSERT INTO project_video_analyses (
         va_uid, project_code, title, video_path, file_hash, duration_sec, resolution,
         cover_frame_path, category_id, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'UPLOADED')`,
    ).run(
      vaUid,
      projectCode,
      fallbackName || vaUid,
      targetPath,
      fileHash,
      durationSec,
      resolution,
      coverPath,
      entry.categoryId || defaultCategory,
    );

    existingPaths.add(path.resolve(targetPath).toLowerCase());
    if (fileHash) existingHashes.add(fileHash);
    imported.push(getProjectVideoAnalysis(db, vaUid));
  }

  backfilledDbProjects.add(backfillKey(db, projectCode));
  sseHub.broadcast("video-library:updated", { project_code: projectCode });
  return { ok: true, imported, skippedDuplicates };
}

export function updateProjectVideoAnalysisMeta(
  db: StudioDb,
  vaUid: string,
  patch: { title?: string; category_id?: string },
): ProjectVideoAnalysisItem {
  const { row } = requireAnalysisRow(db, vaUid);
  db.prepare(
    `UPDATE project_video_analyses SET
       title = COALESCE(?, title),
       category_id = COALESCE(?, category_id),
       updated_at = CURRENT_TIMESTAMP
     WHERE va_uid = ?`,
  ).run(patch.title?.trim() || null, patch.category_id?.trim() || null, vaUid);
  sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
  return getProjectVideoAnalysis(db, vaUid);
}

export function deleteProjectVideoAnalysis(
  db: StudioDb,
  vaUid: string,
): { ok: true; va_uid: string } {
  const { row, proj } = requireAnalysisRow(db, vaUid);
  backfilledDbProjects.add(backfillKey(db, row.project_code));
  db.prepare("DELETE FROM project_video_analyses WHERE va_uid = ?").run(vaUid);
  const groupDir = getLibraryGroupDir(proj, vaUid);
  try {
    if (fs.existsSync(groupDir)) {
      fs.rmSync(groupDir, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup failure
  }
  sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid, deleted: true });
  return { ok: true, va_uid: vaUid };
}

export async function preprocessVideoAnalysisGroup(
  db: StudioDb,
  vaUid: string,
  opts?: {
    skipAsr?: boolean;
    asrModelSize?: string;
    asrSensitivity?: "standard" | "high";
    runLocalVision?: boolean;
    ollamaModel?: string;
    jobId?: string;
  },
): Promise<ProjectVideoAnalysisItem> {
  const { row, proj } = requireAnalysisRow(db, vaUid);
  const hadBlueprint = Boolean(row.blueprint_json && parseJsonSafe<CreativeBlueprint | null>(row.blueprint_json, null)?.beats?.length);
  db.prepare(
    `UPDATE project_video_analyses
     SET status = 'PREPROCESSING', last_job_id = COALESCE(?, last_job_id), last_error = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE va_uid = ?`,
  ).run(opts?.jobId || null, vaUid);
  sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });

  try {
    const groupDir = getLibraryGroupDir(proj, vaUid);
    const meta = await extractAndPreprocessVideoFiles({
      db,
      videoPath: row.video_path,
      framesDir: path.join(groupDir, "frames"),
      asrDir: path.join(groupDir, "asr"),
      skipAsr: opts?.skipAsr,
      asrModelSize: opts?.asrModelSize,
      asrSensitivity: opts?.asrSensitivity,
      runLocalVision: opts?.runLocalVision,
      ollamaModel: opts?.ollamaModel,
      jobId: opts?.jobId,
    });

    const coverFrame = meta.segments[0]?.start_frame_path || row.cover_frame_path || "";
    const nextStatus: VideoAnalysisGroupStatus = hadBlueprint ? "ANALYZED" : "PREPROCESSED";
    db.prepare(
      `UPDATE project_video_analyses SET
         duration_sec = ?,
         resolution = ?,
         cover_frame_path = ?,
         contact_sheet_path = ?,
         analysis_meta_json = ?,
         status = ?,
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE va_uid = ?`,
    ).run(
      meta.duration_sec,
      meta.resolution,
      coverFrame,
      meta.contact_sheet_path || "",
      JSON.stringify(meta),
      nextStatus,
      vaUid,
    );

    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    return getProjectVideoAnalysis(db, vaUid);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare(
      "UPDATE project_video_analyses SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(msg, vaUid);
    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    throw e;
  }
}

export async function retranscribeVideoAnalysisGroup(
  db: StudioDb,
  vaUid: string,
  opts?: { sensitivity?: "standard" | "high"; modelSize?: string; jobId?: string },
): Promise<ProjectVideoAnalysisItem> {
  const { row, proj } = requireAnalysisRow(db, vaUid);
  const current = rowToItem(row);
  if (!current.analysis_meta || current.analysis_meta.segments.length === 0) {
    throw new Error("请先对该视频执行物理拉片预处理，再重新识别语音");
  }
  try {
    const groupDir = getLibraryGroupDir(proj, vaUid);
    const updatedMeta = await applyRetranscribeToMeta(db, current.analysis_meta, path.join(groupDir, "asr"), {
      sensitivity: opts?.sensitivity,
      modelSize: opts?.modelSize,
      jobId: opts?.jobId,
      videoPathFallback: row.video_path,
    });
    db.prepare(
      "UPDATE project_video_analyses SET analysis_meta_json = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(JSON.stringify(updatedMeta), vaUid);
    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    return getProjectVideoAnalysis(db, vaUid);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare(
      "UPDATE project_video_analyses SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(msg, vaUid);
    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    throw e;
  }
}

export async function recaptionVideoAnalysisGroup(
  db: StudioDb,
  vaUid: string,
  opts?: { ollamaModel?: string; jobId?: string },
): Promise<ProjectVideoAnalysisItem> {
  const { row } = requireAnalysisRow(db, vaUid);
  const current = rowToItem(row);
  if (!current.analysis_meta || current.analysis_meta.segments.length === 0) {
    throw new Error("请先对该视频执行物理拉片预处理，再进行本机逐段识图");
  }
  try {
    const updatedMeta = await applyRecaptionToMeta(db, current.analysis_meta, opts);
    db.prepare(
      "UPDATE project_video_analyses SET analysis_meta_json = ?, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(JSON.stringify(updatedMeta), vaUid);
    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    return getProjectVideoAnalysis(db, vaUid);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare(
      "UPDATE project_video_analyses SET last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(msg, vaUid);
    sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
    throw e;
  }
}

export function patchVideoAnalysisGroupSegments(
  db: StudioDb,
  vaUid: string,
  updates: Array<{ index: number; transcript?: string; visual_caption?: string }>,
): ProjectVideoAnalysisItem {
  const { row } = requireAnalysisRow(db, vaUid);
  const current = rowToItem(row);
  if (!current.analysis_meta || current.analysis_meta.segments.length === 0) {
    throw new Error("尚无拉片片段，请先执行本机预处理");
  }
  const updatedMeta = applySegmentUpdatesToMeta(current.analysis_meta, updates);
  db.prepare(
    "UPDATE project_video_analyses SET analysis_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
  ).run(JSON.stringify(updatedMeta), vaUid);
  sseHub.broadcast("video-library:updated", { project_code: row.project_code, va_uid: vaUid });
  return getProjectVideoAnalysis(db, vaUid);
}

export async function analyzeVideoAnalysisGroup(
  db: StudioDb,
  vaUid: string,
  opts?: {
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
    jobId?: string;
  },
): Promise<{ item: ProjectVideoAnalysisItem; createdEpisode?: EpisodeRow | null }> {
  let item = getProjectVideoAnalysis(db, vaUid);
  if (!item.analysis_meta || item.analysis_meta.segments.length === 0) {
    item = await preprocessVideoAnalysisGroup(db, vaUid, {
      skipAsr: opts?.skipAsr,
      runLocalVision: opts?.visionEngine === "direct_video" ? false : opts?.runLocalVision,
      ollamaModel: opts?.ollamaModel,
      jobId: opts?.jobId,
    });
  }
  if (!item.analysis_meta || item.analysis_meta.segments.length === 0) {
    throw new Error("视频预处理未生成有效片段");
  }

  db.prepare(
    `UPDATE project_video_analyses
     SET status = 'ANALYZING', last_job_id = COALESCE(?, last_job_id), last_error = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE va_uid = ?`,
  ).run(opts?.jobId || null, vaUid);
  sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });

  try {
    const categoryId = opts?.categoryId || item.category_id || "drama_promo";
    const synthesized = await synthesizeBlueprintFromVideoMeta({
      db,
      projectCode: item.project_code,
      episodeId: null,
      defaultTitle: item.title,
      categoryId,
      meta: item.analysis_meta,
      extraInstruction: opts?.extraInstruction,
      providerId: opts?.providerId,
      visionEngine: opts?.visionEngine,
      videoProxyPreset: opts?.videoProxyPreset,
      videoKeepAudio: opts?.videoKeepAudio,
      directVideoChannel: opts?.directVideoChannel,
      ollamaModel: opts?.ollamaModel,
      selectedAssetUids: opts?.selectedAssetUids,
      storyboardOnly: opts?.storyboardOnly !== false,
      jobId: opts?.jobId,
      onMetaUpdated: (nextMeta) => {
        db.prepare(
          "UPDATE project_video_analyses SET analysis_meta_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
        ).run(JSON.stringify(nextMeta), vaUid);
        sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
      },
    });

    db.prepare(
      `UPDATE project_video_analyses SET
         analysis_meta_json = ?,
         blueprint_json = ?,
         vision_engine = ?,
         used_provider_id = ?,
         category_id = ?,
         status = 'ANALYZED',
         last_error = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE va_uid = ?`,
    ).run(
      JSON.stringify(synthesized.meta),
      JSON.stringify(synthesized.blueprint),
      opts?.visionEngine || "",
      synthesized.usedProviderId,
      categoryId,
      vaUid,
    );

    let createdEpisode: EpisodeRow | null = null;
    if (opts?.autoCreateEpisode) {
      const batch = batchCreateEpisodesFromVideoAnalyses(db, item.project_code, {
        vaUids: [vaUid],
        selectedAssetUids: opts?.selectedAssetUids,
        categoryId,
      });
      createdEpisode = batch.createdEpisodes[0] || null;
    }

    sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
    return { item: getProjectVideoAnalysis(db, vaUid), createdEpisode };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    db.prepare(
      "UPDATE project_video_analyses SET status = 'FAILED', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(msg, vaUid);
    sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
    throw e;
  }
}

export function applyVideoAnalysisToEpisode(
  db: StudioDb,
  vaUid: string,
  epUid: string,
  opts?: { selectedAssetUids?: string[] },
): { episode: EpisodeRow; item: ProjectVideoAnalysisItem } {
  const item = getProjectVideoAnalysis(db, vaUid);
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);

  const baseBlueprint: CreativeBlueprint = item.blueprint
    ? {
        ...item.blueprint,
        analysis_meta: item.analysis_meta || item.blueprint.analysis_meta,
        analyzed_video_path: item.video_path,
      }
    : {
        category_id: item.category_id,
        source_type: "VIDEO_REMIX",
        title: item.title,
        hook: "",
        style_dna: "",
        analysis_meta: item.analysis_meta || undefined,
        beats: [],
      };

  // Optionally attach manually selected asset tags to beats that have no bound_asset_tags yet
  if (opts?.selectedAssetUids && opts.selectedAssetUids.length > 0 && baseBlueprint.beats.length > 0) {
    const placeholders = opts.selectedAssetUids.map(() => "?").join(",");
    const pickedTags = (
      db
        .prepare(`SELECT tag_name FROM assets WHERE asset_uid IN (${placeholders})`)
        .all(...opts.selectedAssetUids) as Array<{ tag_name: string }>
    ).map((a) => a.tag_name);
    if (pickedTags.length > 0) {
      baseBlueprint.beats = baseBlueprint.beats.map((b) => ({
        ...b,
        bound_asset_tags: b.bound_asset_tags.length > 0 ? b.bound_asset_tags : pickedTags.slice(0, 4),
      }));
    }
  }

  db.prepare(
    `UPDATE episodes SET
       source_type = 'VIDEO_REMIX',
       source_video_path = ?,
       category_id = ?,
       blueprint_json = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE ep_uid = ?`,
  ).run(item.video_path, baseBlueprint.category_id || item.category_id, JSON.stringify(baseBlueprint), epUid);

  if (baseBlueprint.beats.length > 0) {
    saveBlueprintAndGroups(db, epUid, baseBlueprint, {
      storyboardOnly: baseBlueprint.stage !== "PROMPTS_READY",
    });
    if (item.analysis_meta?.segments?.length) {
      attachSourceClipsToGroups(db, epUid, item.analysis_meta.segments);
    }
  }

  const nextLinked = [...new Set([...item.linked_ep_uids, epUid])];
  db.prepare(
    "UPDATE project_video_analyses SET linked_ep_uids_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
  ).run(JSON.stringify(nextLinked), vaUid);

  sseHub.broadcast("episodes:updated", { project_code: item.project_code, ep_uid: epUid });
  sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });

  const updatedEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow;
  return { episode: updatedEp, item: getProjectVideoAnalysis(db, vaUid) };
}

export function batchCreateEpisodesFromVideoAnalyses(
  db: StudioDb,
  projectCode: string,
  opts: { vaUids: string[]; selectedAssetUids?: string[]; categoryId?: string },
): { ok: true; createdEpisodes: EpisodeRow[]; updatedItems: ProjectVideoAnalysisItem[] } {
  requireProject(db, projectCode);
  const createdEpisodes: EpisodeRow[] = [];
  const updatedItems: ProjectVideoAnalysisItem[] = [];

  for (const vaUid of opts.vaUids || []) {
    const item = getProjectVideoAnalysis(db, vaUid);
    if (item.project_code !== projectCode) continue;
    const epTitle = item.blueprint?.title?.trim() || item.title;
    const cat = opts.categoryId || item.category_id || "drama_promo";
    const ep = createCreativeItem(db, projectCode, {
      title: epTitle,
      category_id: cat,
      source_type: "VIDEO_REMIX",
      brief_text: item.blueprint?.hook || "",
    });
    const applied = applyVideoAnalysisToEpisode(db, vaUid, ep.ep_uid, {
      selectedAssetUids: opts.selectedAssetUids,
    });
    createdEpisodes.push(applied.episode);
    updatedItems.push(applied.item);
  }

  return { ok: true, createdEpisodes, updatedItems };
}

export function saveTemplateFromVideoAnalysis(
  db: StudioDb,
  vaUid: string,
  input: { name?: string; description?: string; tags?: string[] },
): CreativeTemplateRow {
  const item = getProjectVideoAnalysis(db, vaUid);
  if (!item.blueprint || !Array.isArray(item.blueprint.beats) || item.blueprint.beats.length === 0) {
    throw new Error("该视频反推组尚未完成 AI 反推分镜，无法存为爆款模板");
  }

  const rawBp = item.blueprint;
  const templateBp: CreativeBlueprint = {
    category_id: rawBp.category_id || item.category_id || "drama_promo",
    source_type: "VIDEO_REMIX",
    title: rawBp.title || item.title,
    hook: rawBp.hook || "",
    style_dna: rawBp.style_dna || "",
    dialogue_language: rawBp.dialogue_language,
    target_total_seconds: rawBp.target_total_seconds,
    replaceable_slots: rawBp.replaceable_slots || [{ slot: "主角", role: "核心人物", default_tag: "" }],
    role_casting: (rawBp.role_casting || []).map((rc) => ({ ...rc, asset_uid: null })),
    beats: rawBp.beats,
  };

  const templateUid = `TPL_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const name = input.name?.trim() || `${item.title} · 爆款模板`;
  const desc = (input.description || rawBp.hook || "").trim();
  const tagsJson = JSON.stringify(input.tags || ["视频反推", "可批量二创"]);

  db.prepare(
    `INSERT INTO creative_templates (
       template_uid, category_id, name, description, source_video_path, blueprint_json, tags_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    templateUid,
    templateBp.category_id,
    name,
    desc,
    item.video_path,
    JSON.stringify(templateBp),
    tagsJson,
  );

  const saved = db
    .prepare("SELECT * FROM creative_templates WHERE template_uid = ?")
    .get(templateUid) as CreativeTemplateRow;
  sseHub.broadcast("templates:updated", { template_uid: templateUid });
  return saved;
}

export type VideoRemixAngle = "light_swap" | "hook_variant" | "twist_upgrade" | "deep_reimagine";

const VIDEO_REMIX_ANGLE_DESC: Record<VideoRemixAngle, { label: string; guide: string }> = {
  light_swap: {
    label: "轻度换壳复刻",
    guide: "严格保留原片的运镜、镜头切换节奏与构图，仅替换为我方人物/商品/场景，最大化还原爆款节奏。",
  },
  hook_variant: {
    label: "前3秒换Hook测试",
    guide: "保留中后段走势，重构前 3 秒开场冲击动作、特写画面或强悬念台词，专用于投流测点击率。",
  },
  twist_upgrade: {
    label: "中度反转升级",
    guide: "借用原片前3秒钩子与情绪节奏，在中后段加入更具爽点的反杀/身份反转或核心卖点放大。",
  },
  deep_reimagine: {
    label: "深度跨题材重构",
    guide: "仅提炼原片的起承转合节奏骨骼，更换全新场景、冲突或无口型强视觉表现。",
  },
};

export async function ideateVideoAnalysisProposals(
  db: StudioDb,
  vaUid: string,
  opts?: {
    count?: number;
    angles?: VideoRemixAngle[];
    categoryId?: string;
    dialogueLanguage?: string;
    selectedAssetUids?: string[];
    extraInstruction?: string;
    replaceExisting?: boolean;
    dryRun?: boolean;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  item: ProjectVideoAnalysisItem;
  proposals: ScriptCreativeProposal[];
  addedProposals: ScriptCreativeProposal[];
}> {
  const { row, proj } = requireAnalysisRow(db, vaUid);
  const item = rowToItem(row);
  if (!item.blueprint?.beats?.length && !item.analysis_meta?.segments?.length) {
    throw new Error("请先对该参考视频执行物理拉片预处理或 AI 反推，再发散多套二创方案");
  }

  const category = getCreativeCategory(opts?.categoryId || item.category_id || proj.default_category);
  const proposalCount = Math.max(2, Math.min(6, Math.round(Number(opts?.count) || 4)));
  const angles: VideoRemixAngle[] =
    opts?.angles && opts.angles.length > 0
      ? opts.angles
      : ["light_swap", "hook_variant", "twist_upgrade", "deep_reimagine"];
  const langInfo = opts?.dialogueLanguage?.trim()
    ? resolveDialogueLanguage(opts.dialogueLanguage)
    : resolveDialogueLanguage(item.blueprint?.dialogue_language || "中文");

  const allReadyAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL AND status = 'READY'")
    .all(proj.project_code) as AssetRow[];
  const selectedSet = new Set((opts?.selectedAssetUids || []).filter(Boolean));
  const usableAssets = selectedSet.size > 0 ? allReadyAssets.filter((a) => selectedSet.has(a.asset_uid)) : allReadyAssets;
  const assetListText =
    usableAssets
      .filter((a) => a.category !== "video_frame")
      .map((a) => `- ${a.tag_name} (${a.category})`)
      .join("\n") || "（暂无预置资产）";

  const skeletonLines: string[] = [];
  if (item.blueprint?.hook) skeletonLines.push(`原片Hook：${item.blueprint.hook}`);
  if (item.blueprint?.style_dna) skeletonLines.push(`视觉DNA：${item.blueprint.style_dna}`);
  if (item.blueprint?.beats?.length) {
    skeletonLines.push("【已反推分镜骨架】");
    for (const b of item.blueprint.beats) {
      skeletonLines.push(
        `- ${b.gid} (${b.seconds}s) ${b.title}：${b.visual_desc}${b.audio_narration ? ` | 台词/音效：${b.audio_narration}` : ""}`,
      );
    }
  } else if (item.analysis_meta?.segments?.length) {
    skeletonLines.push("【物理拉片片段观察】");
    for (const s of item.analysis_meta.segments) {
      skeletonLines.push(
        `- 片段${s.index} (${s.start_sec.toFixed(1)}s~${s.end_sec.toFixed(1)}s)：${s.visual_caption || "无文字观察"}${s.transcript ? ` | 原声：「${s.transcript}」` : ""}`,
      );
    }
  }

  const angleChecklist = angles
    .map((a, idx) => `${idx + 1}. remix_level="${a}" (${VIDEO_REMIX_ANGLE_DESC[a]?.label || a}): ${VIDEO_REMIX_ANGLE_DESC[a]?.guide || ""}`)
    .join("\n");

  const existingProposals = Array.isArray(item.blueprint?.proposals) ? item.blueprint!.proposals! : [];
  const systemPrompt = [
    "你是资深爆款短视频二创导演与投流编剧。",
    category.planner_system_addon,
    `你的任务：基于已提取的【原视频视听骨架与爆款节奏】，纯文本发散 ${proposalCount} 套不同二创力度的短视频方案，方便批量制作测试投放。`,
    `请优先覆盖以下二创方向：\n${angleChecklist}`,
    "每套方案目标时长 25~60 秒（每个 outline_beats 单元控制在 25~30 秒），严禁出现画面压制字幕/花字。",
    langInfo.isForeign
      ? `**语言规范**：标题、Hook、剧情与节拍说明必须 100% 用简体中文撰写；示例台词用双语格式 “${langInfo.language} 原句”〔译：中文〕。`
      : "**语言规范**：所有字段均使用简体中文撰写。",
    "严格只输出一个 JSON 对象：",
    `{
  "proposals": [
    {
      "id": "PV1",
      "remix_level": "light_swap",
      "angle": "light_swap",
      "angle_label": "轻度换壳复刻",
      "title": "二创方案标题（中文）",
      "hook": "前3秒钩子设计（中文）",
      "target_seconds": ${Math.max(25, Math.min(60, Math.round(item.duration_sec || 30)))},
      "pitch": "二创改编要点与槽位替换说明（中文）",
      "why_it_works": "为何能承接原片爆款流量",
      "suggested_assets": ["@某资产"],
      "outline_beats": [
        { "title": "节拍1", "seconds": 30, "desc": "画面与二创剧情概述" }
      ]
    }
  ]
}`,
  ].join("\n\n");

  const userPrompt = [
    `【原参考视频】${item.title} (${item.duration_sec.toFixed(1)}s · ${item.resolution || "9:16"})`,
    `【创作大类】${category.name} | 【目标对白语言】${langInfo.language}`,
    skeletonLines.join("\n"),
    opts?.extraInstruction?.trim() ? `【用户二创要求】${opts.extraInstruction.trim()}` : "",
    !opts?.replaceExisting && existingProposals.length > 0
      ? `【已生成的历史二创方案（请勿重复）】\n${existingProposals
          .slice(0, 10)
          .map((p, i) => `${i + 1}. ${p.title} (${p.angle_label})`)
          .join("\n")}`
      : "",
    `【可用项目资产】\n${assetListText}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let usedProviderId = "dry-run";
  let rawList: Array<Record<string, unknown>> = [];
  if (opts?.dryRun) {
    rawList = Array.from({ length: proposalCount }, (_, idx) => {
      const ang = angles[idx % angles.length];
      return {
        remix_level: ang,
        angle: ang,
        angle_label: VIDEO_REMIX_ANGLE_DESC[ang].label,
        title: `${item.title} · ${VIDEO_REMIX_ANGLE_DESC[ang].label} ${idx + 1}`,
        hook: item.blueprint?.hook || "前3秒高能视觉钩子",
        target_seconds: 30,
        pitch: `基于原片 ${item.title} 的${VIDEO_REMIX_ANGLE_DESC[ang].label}二创方案`,
        why_it_works: VIDEO_REMIX_ANGLE_DESC[ang].guide,
        suggested_assets: usableAssets.slice(0, 2).map((a) => a.tag_name),
        outline_beats: [
          {
            title: "二创主镜",
            seconds: 30,
            desc: item.blueprint?.beats?.[0]?.visual_desc || "核心冲突延续二创",
          },
        ],
      };
    });
  } else {
    const resp = await invokeSelectedLlm(
      opts?.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          job_id: opts?.jobId,
          stage: `正在基于视频「${item.title}」发散 ${proposalCount} 套二创方案`,
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;
    const parsed = extractJsonObject(resp.text);
    rawList = Array.isArray(parsed.proposals) ? (parsed.proposals as Array<Record<string, unknown>>) : [];
    if (rawList.length === 0) throw new Error("大模型未返回任何二创方案 proposals");
  }

  const batchStamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();
  const newProposals: ScriptCreativeProposal[] = rawList.map((rp, idx) => {
    const rawLevel = String(rp.remix_level || rp.angle || angles[idx % angles.length]);
    const remixLevel: VideoRemixAngle =
      rawLevel === "light_swap" ||
      rawLevel === "hook_variant" ||
      rawLevel === "twist_upgrade" ||
      rawLevel === "deep_reimagine"
        ? rawLevel
        : angles[idx % angles.length];
    return {
      id: `PV_${batchStamp}_${idx + 1}`,
      angle: remixLevel,
      angle_label: String(rp.angle_label || VIDEO_REMIX_ANGLE_DESC[remixLevel].label),
      title: String(rp.title || `${item.title} · 二创方案 ${idx + 1}`),
      hook: String(rp.hook || ""),
      target_seconds: Math.max(25, Math.min(90, Math.round(Number(rp.target_seconds) || 30))),
      pitch: String(rp.pitch || ""),
      why_it_works: String(rp.why_it_works || ""),
      suggested_assets: Array.isArray(rp.suggested_assets) ? rp.suggested_assets.map(String) : [],
      outline_beats: Array.isArray(rp.outline_beats)
        ? (rp.outline_beats as Array<Record<string, unknown>>).map((ob, oi) => ({
            title: String(ob.title || `节拍${oi + 1}`),
            seconds: Math.max(25, Math.min(30, Math.round(Number(ob.seconds) || 25))),
            desc: String(ob.desc || ""),
          }))
        : [],
      created_at: createdAt,
      dialogue_language: langInfo.language,
      source_mode: "video",
      remix_level: remixLevel,
    };
  });

  const mergedProposals = opts?.replaceExisting ? newProposals : [...newProposals, ...existingProposals];
  const nextBp: CreativeBlueprint = item.blueprint
    ? { ...item.blueprint, proposals: mergedProposals }
    : {
        category_id: category.id,
        source_type: "VIDEO_REMIX",
        title: item.title,
        hook: newProposals[0]?.hook || "",
        style_dna: "",
        dialogue_language: langInfo.language,
        analysis_meta: item.analysis_meta || undefined,
        analyzed_video_path: item.video_path,
        beats: [],
        proposals: mergedProposals,
      };

  db.prepare(
    "UPDATE project_video_analyses SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
  ).run(JSON.stringify(nextBp), vaUid);
  sseHub.broadcast("video-library:updated", { project_code: proj.project_code, va_uid: vaUid });
  return {
    usedProviderId,
    item: getProjectVideoAnalysis(db, vaUid),
    proposals: mergedProposals,
    addedProposals: newProposals,
  };
}

export function deleteVideoAnalysisProposal(
  db: StudioDb,
  vaUid: string,
  proposalId: string,
): { ok: true; item: ProjectVideoAnalysisItem } {
  const { row } = requireAnalysisRow(db, vaUid);
  const item = rowToItem(row);
  if (item.blueprint) {
    const nextBp: CreativeBlueprint = {
      ...item.blueprint,
      proposals: (item.blueprint.proposals || []).filter((p) => p.id !== proposalId),
    };
    db.prepare(
      "UPDATE project_video_analyses SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(JSON.stringify(nextBp), vaUid);
    sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
  }
  return { ok: true, item: getProjectVideoAnalysis(db, vaUid) };
}

export function clearVideoAnalysisProposals(
  db: StudioDb,
  vaUid: string,
): { ok: true; item: ProjectVideoAnalysisItem } {
  const { row } = requireAnalysisRow(db, vaUid);
  const item = rowToItem(row);
  if (item.blueprint) {
    const nextBp: CreativeBlueprint = { ...item.blueprint, proposals: [] };
    db.prepare(
      "UPDATE project_video_analyses SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
    ).run(JSON.stringify(nextBp), vaUid);
    sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
  }
  return { ok: true, item: getProjectVideoAnalysis(db, vaUid) };
}

export async function batchExpandVideoAnalysisProposals(
  db: StudioDb,
  vaUid: string,
  opts: {
    proposalIds: string[];
    selectedAssetUids?: string[];
    categoryId?: string;
    defaultBeatSeconds?: number;
    dialogueLanguage?: string;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  createdEpisodes: EpisodeRow[];
  failed: Array<{ proposalId: string; error: string }>;
  item: ProjectVideoAnalysisItem;
}> {
  const item = getProjectVideoAnalysis(db, vaUid);
  const allProps = item.blueprint?.proposals || [];
  const targetProps = (opts.proposalIds || [])
    .map((id) => allProps.find((p) => p.id === id))
    .filter((p): p is ScriptCreativeProposal => Boolean(p));
  if (targetProps.length === 0) {
    throw new Error("请先勾选至少 1 套视频二创方案");
  }

  const cat = opts.categoryId || item.category_id || "drama_promo";
  const createdEpisodes: EpisodeRow[] = [];
  const failed: Array<{ proposalId: string; error: string }> = [];
  const nextLinked = [...item.linked_ep_uids];

  for (let i = 0; i < targetProps.length; i += 1) {
    const prop = targetProps[i];
    if (opts.jobId) {
      updateTrackedJobProgress(db, opts.jobId, {
        progressPct: Math.round((i / targetProps.length) * 90),
        stageDetail: `正在批量展开二创方案 (${i + 1}/${targetProps.length}): ${prop.title}`,
      });
    }
    try {
      const ep = createCreativeItem(db, item.project_code, {
        title: prop.title,
        category_id: cat,
        source_type: "VIDEO_REMIX",
        brief_text: `${prop.hook}\n\n${prop.pitch}`,
      });
      const outlineStr = (prop.outline_beats || [])
        .map((ob, idx) => `${idx + 1}. [${ob.seconds}s] ${ob.title}: ${ob.desc}`)
        .join("\n");
      const baseSkeleton = (item.blueprint?.beats || [])
        .map((b) => `- ${b.gid} (${b.seconds}s): ${b.visual_desc}`)
        .join("\n");
      const combinedBrief = [
        `【二创方向】${prop.angle_label}：${prop.title}`,
        `【前3秒Hook】${prop.hook}`,
        `【核心二创思路】${prop.pitch}`,
        outlineStr ? `【节拍骨架】\n${outlineStr}` : "",
        baseSkeleton ? `【原参考视频动作节奏参考】\n${baseSkeleton.slice(0, 2500)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      const compiled = await compileManualCreativeBrief(db, {
        epUid: ep.ep_uid,
        briefText: combinedBrief,
        categoryId: cat,
        targetTotalSeconds: prop.target_seconds || 30,
        defaultBeatSeconds: opts.defaultBeatSeconds || 25,
        selectedAssetUids: opts.selectedAssetUids,
        storyboardOnly: true,
        dialogueLanguage: opts.dialogueLanguage || prop.dialogue_language || item.blueprint?.dialogue_language,
        providerId: opts.providerId,
        jobId: opts.jobId,
      });

      const mergedBp: CreativeBlueprint = {
        ...compiled.blueprint,
        source_type: "VIDEO_REMIX",
        analysis_meta: item.analysis_meta || item.blueprint?.analysis_meta,
        analyzed_video_path: item.video_path,
        proposals: [prop],
      };
      db.prepare(
        "UPDATE episodes SET source_type = 'VIDEO_REMIX', source_video_path = ?, blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
      ).run(item.video_path, JSON.stringify(mergedBp), ep.ep_uid);

      if (item.analysis_meta?.segments?.length) {
        attachSourceClipsToGroups(db, ep.ep_uid, item.analysis_meta.segments);
      }
      nextLinked.push(ep.ep_uid);
      const updatedEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as EpisodeRow;
      createdEpisodes.push(updatedEp);
    } catch (e) {
      failed.push({ proposalId: prop.id, error: e instanceof Error ? e.message : String(e) });
    }
  }

  db.prepare(
    "UPDATE project_video_analyses SET linked_ep_uids_json = ?, updated_at = CURRENT_TIMESTAMP WHERE va_uid = ?",
  ).run(JSON.stringify([...new Set(nextLinked)]), vaUid);

  sseHub.broadcast("episodes:updated", { project_code: item.project_code });
  sseHub.broadcast("video-library:updated", { project_code: item.project_code, va_uid: vaUid });
  return {
    createdEpisodes,
    failed,
    item: getProjectVideoAnalysis(db, vaUid),
  };
}
