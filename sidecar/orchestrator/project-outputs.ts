import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getStudioDataDir, type StudioDb } from "./db.js";
import { getEpisodeDir, getProjectDir } from "./fingerprint.js";
import type { EpisodeRow, ProjectRow } from "./types.js";

export type OutputStageId =
  | "global_assets"
  | "script"
  | "assets"
  | "storyboard"
  | "prompts"
  | "takes"
  | "timeline"
  | "exports";

export type OutputFileKind = "markdown" | "json" | "video" | "image" | "xml" | "opentake" | "text" | "other";

export interface OutputFileItem {
  name: string;
  relPath: string;
  absPath: string;
  stage: OutputStageId;
  stageLabel: string;
  kind: OutputFileKind;
  sizeBytes: number;
  mtimeIso: string;
  previewable: boolean;
}

export interface EpisodeOutputsGroup {
  ep_uid: string;
  episode_id: string;
  episode_num: number;
  current_gate: string;
  ep_dir: string;
  files: OutputFileItem[];
}

export interface ProjectOutputsReport {
  project_code: string;
  project_name: string;
  project_dir: string;
  scanned_at: string;
  summary: {
    total_files: number;
    total_size_bytes: number;
    global_assets: number;
    scripts: number;
    assets: number;
    storyboards: number;
    prompts: number;
    videos: number;
    timelines: number;
    exports: number;
  };
  global_assets: OutputFileItem[];
  root_exports: OutputFileItem[];
  episodes: EpisodeOutputsGroup[];
}

const EPISODE_STAGE_SUBDIRS: Array<{
  relDir: string;
  stage: OutputStageId;
  stageLabel: string;
  skipHidden?: boolean;
}> = [
  { relDir: "01_script", stage: "script", stageLabel: "分集剧本" },
  { relDir: "02_assets", stage: "assets", stageLabel: "绑定资产" },
  { relDir: "03_storyboard", stage: "storyboard", stageLabel: "电影分镜" },
  { relDir: "04_prompts", stage: "prompts", stageLabel: "Seedance 提示词" },
  { relDir: "05_takes", stage: "takes", stageLabel: "生成视频 (Takes)", skipHidden: true },
  { relDir: "06_timeline", stage: "timeline", stageLabel: "粗剪时间线与导出", skipHidden: true },
];

const TEXT_EXTENSIONS = new Set([".md", ".txt", ".json", ".fcpxml", ".xml", ".otio", ".csv", ".yaml", ".yml", ".srt"]);

function classifyFileKind(filePath: string): OutputFileKind {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".md") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".mp4" || ext === ".mov" || ext === ".webm" || ext === ".mkv") return "video";
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") return "image";
  if (ext === ".fcpxml" || ext === ".xml") return "xml";
  if (ext === ".opentake") return "opentake";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  return "other";
}

function collectFilesRecursive(
  dirPath: string,
  baseRoot: string,
  stage: OutputStageId,
  stageLabel: string,
  opts: { maxDepth?: number; skipHidden?: boolean } = {},
  depth = 0,
): OutputFileItem[] {
  if (!fs.existsSync(dirPath)) return [];
  const maxDepth = opts.maxDepth ?? 3;
  const items: OutputFileItem[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const ent of entries) {
    if (opts.skipHidden && ent.name.startsWith(".")) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (ent.name.endsWith(".opentake")) {
        try {
          const st = fs.statSync(full);
          items.push({
            name: ent.name,
            relPath: path.relative(baseRoot, full).replace(/\\/g, "/"),
            absPath: full,
            stage,
            stageLabel,
            kind: "opentake",
            sizeBytes: st.size,
            mtimeIso: st.mtime.toISOString(),
            previewable: false,
          });
        } catch {
          // ignore
        }
        continue;
      }
      if (depth < maxDepth) {
        items.push(...collectFilesRecursive(full, baseRoot, stage, stageLabel, opts, depth + 1));
      }
      continue;
    }

    if (!ent.isFile()) continue;
    try {
      const st = fs.statSync(full);
      const ext = path.extname(ent.name).toLowerCase();
      items.push({
        name: ent.name,
        relPath: path.relative(baseRoot, full).replace(/\\/g, "/"),
        absPath: full,
        stage,
        stageLabel,
        kind: classifyFileKind(ent.name),
        sizeBytes: st.size,
        mtimeIso: st.mtime.toISOString(),
        previewable: TEXT_EXTENSIONS.has(ext),
      });
    } catch {
      // ignore stat failure
    }
  }

  return items;
}

const outputsScanCache = new Map<string, { ts: number; report: ProjectOutputsReport }>();

export function invalidateProjectOutputsCache(projectCode?: string): void {
  if (projectCode) outputsScanCache.delete(projectCode);
  else outputsScanCache.clear();
}

export function scanProjectOutputs(
  db: StudioDb,
  projectCode: string,
  opts?: { useCache?: boolean; ttlMs?: number },
): ProjectOutputsReport {
  if (opts?.useCache) {
    const ttl = opts.ttlMs ?? 5000;
    const cached = outputsScanCache.get(projectCode);
    if (cached && Date.now() - cached.ts <= ttl) {
      return cached.report;
    }
  }

  const project = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(projectCode) as ProjectRow | undefined;
  if (!project) {
    throw new Error(`未找到项目 ${projectCode}`);
  }

  const projectDir = getProjectDir(project);
  const globalAssetsDir = path.join(projectDir, "00_global_assets");
  const globalAssets = collectFilesRecursive(globalAssetsDir, projectDir, "global_assets", "全本资产库", {
    maxDepth: 3,
    skipHidden: true,
  });

  // Top-level files / exports (excluding project_meta.json/ep dirs)
  const rootExports: OutputFileItem[] = [];
  if (fs.existsSync(projectDir)) {
    for (const ent of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (ent.name === "00_global_assets" || ent.name === "episodes" || ent.name.startsWith(".")) continue;
      const full = path.join(projectDir, ent.name);
      try {
        const st = fs.statSync(full);
        if (ent.isDirectory() && ent.name.endsWith(".opentake")) {
          rootExports.push({
            name: ent.name,
            relPath: ent.name,
            absPath: full,
            stage: "exports",
            stageLabel: "工程导出包",
            kind: "opentake",
            sizeBytes: st.size,
            mtimeIso: st.mtime.toISOString(),
            previewable: false,
          });
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          rootExports.push({
            name: ent.name,
            relPath: ent.name,
            absPath: full,
            stage: "exports",
            stageLabel: "项目根产物",
            kind: classifyFileKind(ent.name),
            sizeBytes: st.size,
            mtimeIso: st.mtime.toISOString(),
            previewable: TEXT_EXTENSIONS.has(ext),
          });
        }
      } catch {
        // ignore
      }
    }
  }

  const epRows = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];

  const episodes: EpisodeOutputsGroup[] = epRows.map((ep) => {
    const epDir = getEpisodeDir(project, ep.episode_id);
    const files: OutputFileItem[] = [];
    for (const sub of EPISODE_STAGE_SUBDIRS) {
      files.push(
        ...collectFilesRecursive(path.join(epDir, sub.relDir), epDir, sub.stage, sub.stageLabel, {
          maxDepth: 3,
          skipHidden: sub.skipHidden,
        }),
      );
    }
    return {
      ep_uid: ep.ep_uid,
      episode_id: ep.episode_id,
      episode_num: ep.episode_num,
      current_gate: ep.current_gate,
      ep_dir: epDir,
      files,
    };
  });

  let scripts = 0;
  let assets = 0;
  let storyboards = 0;
  let prompts = 0;
  let videos = 0;
  let timelines = 0;
  let totalSize = 0;
  let totalFiles = globalAssets.length + rootExports.length;

  for (const item of [...globalAssets, ...rootExports]) {
    totalSize += item.sizeBytes;
  }

  for (const ep of episodes) {
    totalFiles += ep.files.length;
    for (const f of ep.files) {
      totalSize += f.sizeBytes;
      if (f.stage === "script") scripts += 1;
      else if (f.stage === "assets") assets += 1;
      else if (f.stage === "storyboard") storyboards += 1;
      else if (f.stage === "prompts") prompts += 1;
      else if (f.stage === "takes" && f.kind === "video") videos += 1;
      else if (f.stage === "timeline") timelines += 1;
    }
  }

  const report: ProjectOutputsReport = {
    project_code: project.project_code,
    project_name: project.project_name,
    project_dir: projectDir,
    scanned_at: new Date().toISOString(),
    summary: {
      total_files: totalFiles,
      total_size_bytes: totalSize,
      global_assets: globalAssets.length,
      scripts,
      assets,
      storyboards,
      prompts,
      videos,
      timelines,
      exports: rootExports.length,
    },
    global_assets: globalAssets,
    root_exports: rootExports,
    episodes,
  };
  outputsScanCache.set(projectCode, { ts: Date.now(), report });
  return report;
}

export function isPathInsideProjectRoots(db: StudioDb, candidatePath: string): boolean {
  const resolved = path.resolve(candidatePath);
  const normCandidate = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const projects = db.prepare("SELECT * FROM projects").all() as ProjectRow[];
  for (const p of projects) {
    const roots = [getProjectDir(p), path.resolve(p.nas_root_path)];
    for (const r of roots) {
      const normRoot = process.platform === "win32" ? r.toLowerCase() : r;
      if (normCandidate === normRoot || normCandidate.startsWith(`${normRoot}${path.sep}`)) {
        return true;
      }
    }
  }
  return false;
}

function normFsPath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(candidateResolved: string, dirResolved: string): boolean {
  const normCandidate = normFsPath(candidateResolved);
  const normDir = normFsPath(dirResolved);
  const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
  return normCandidate === normDir || normCandidate.startsWith(prefix);
}

export function isAllowedMediaPath(db: StudioDb, candidatePath: string): boolean {
  if (!candidatePath?.trim()) return false;
  const resolved = path.resolve(candidatePath);
  if (isPathInsideProjectRoots(db, resolved)) return true;

  const thumbsDir = path.join(os.tmpdir(), "opentake_media_thumbs");
  if (isSameOrInsideDir(resolved, thumbsDir) || isSameOrInsideDir(resolved, getStudioDataDir())) {
    return true;
  }

  const targetNorm = normFsPath(resolved);

  const assetRows = db
    .prepare(
      `SELECT a.rel_path, p.project_code, p.project_name, p.nas_root_path, p.workspace_mode, p.default_category,
              p.aspect_ratio, p.resolution, p.fps, p.default_capacity, p.default_model, p.default_takes_per_group,
              p.credit_ceiling_per_take, p.status, p.created_at, p.updated_at
       FROM assets a
       JOIN projects p ON p.project_code = a.project_code
       WHERE a.rel_path IS NOT NULL AND a.rel_path != ''`,
    )
    .all() as Array<ProjectRow & { rel_path: string }>;
  for (const row of assetRows) {
    const abs = path.isAbsolute(row.rel_path)
      ? row.rel_path
      : path.join(getProjectDir(row), row.rel_path);
    if (normFsPath(abs) === targetNorm) return true;
  }

  const sourceVideoRows = db
    .prepare("SELECT source_video_path FROM episodes WHERE source_video_path IS NOT NULL AND source_video_path != ''")
    .all() as Array<{ source_video_path: string }>;
  for (const row of sourceVideoRows) {
    if (normFsPath(row.source_video_path) === targetNorm) return true;
  }

  try {
    const libraryVideoRows = db
      .prepare("SELECT video_path FROM project_video_analyses WHERE video_path IS NOT NULL AND video_path != ''")
      .all() as Array<{ video_path: string }>;
    for (const row of libraryVideoRows) {
      if (normFsPath(row.video_path) === targetNorm) return true;
    }
  } catch {
    // ignore if table not present in legacy test fixture
  }

  const takeRows = db
    .prepare(
      `SELECT vt.rel_file_path, e.episode_id, p.project_code, p.project_name, p.nas_root_path, p.workspace_mode,
              p.default_category, p.aspect_ratio, p.resolution, p.fps, p.default_capacity, p.default_model,
              p.default_takes_per_group, p.credit_ceiling_per_take, p.status, p.created_at, p.updated_at
       FROM video_takes vt
       JOIN draw_groups g ON g.group_uid = vt.group_uid
       JOIN episodes e ON e.ep_uid = g.ep_uid
       JOIN projects p ON p.project_code = e.project_code
       WHERE vt.rel_file_path IS NOT NULL AND vt.rel_file_path != ''`,
    )
    .all() as Array<ProjectRow & { rel_file_path: string; episode_id: string }>;
  for (const row of takeRows) {
    const abs = path.isAbsolute(row.rel_file_path)
      ? row.rel_file_path
      : path.join(getEpisodeDir(row, row.episode_id), row.rel_file_path);
    if (normFsPath(abs) === targetNorm) return true;
  }

  const ticketRows = db
    .prepare("SELECT snapshot_path FROM review_tickets WHERE snapshot_path IS NOT NULL AND snapshot_path != ''")
    .all() as Array<{ snapshot_path: string }>;
  for (const row of ticketRows) {
    if (normFsPath(row.snapshot_path) === targetNorm) return true;
  }

  return false;
}

export function readProjectTextFile(
  db: StudioDb,
  targetPath: string,
  maxBytes = 262144,
): { path: string; content: string; truncated: boolean; sizeBytes: number } {
  if (!targetPath?.trim()) {
    throw new Error("请提供文件路径");
  }
  const resolved = path.resolve(targetPath);
  if (!isPathInsideProjectRoots(db, resolved)) {
    throw new Error("仅允许预览已登记短剧项目目录内的文件");
  }
  if (!fs.existsSync(resolved)) {
    throw new Error("目标文件不存在");
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new Error("目标路径不是文件");
  }

  const ext = path.extname(resolved).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) {
    throw new Error(`不支持在线文本预览的文件类型: ${ext || "未知"}`);
  }

  const buf = fs.readFileSync(resolved);
  const truncated = buf.length > maxBytes;
  const content = (truncated ? buf.subarray(0, maxBytes) : buf).toString("utf-8");
  return {
    path: resolved,
    content,
    truncated,
    sizeBytes: st.size,
  };
}
