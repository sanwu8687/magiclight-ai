import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getFfmpegBinary } from "./auto-editor.js";
import type { StudioDb } from "./db.js";
import {
  computeFileMd5,
  computeStringMd5,
  getEpisodeDir,
  getProjectDir,
  invalidateEpisodeDirtyCache,
  recomputeEpisodeDirtyState,
} from "./fingerprint.js";
import { sseHub } from "./sse.js";
import { resolveEpisodeFile } from "./episode-files.js";
import { loadStudioSettings } from "./studio-settings.js";
import type {
  AssetCategory,
  AssetLayer,
  AssetRow,
  CreativeBlueprint,
  CreativeSourceType,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
  VideoTakeRow,
  WorkspaceMode,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface CreateProjectInput {
  project_code: string;
  project_name: string;
  nas_root_path: string;
  workspace_mode?: WorkspaceMode;
  default_category?: string;
  aspect_ratio?: string;
  resolution?: string;
  fps?: number;
  default_capacity?: 15 | 30;
  default_model?: string;
  default_takes_per_group?: number;
  credit_ceiling_per_take?: number;
  total_episodes?: number;
}

export function inferAssetLayer(
  category: AssetCategory,
  opts?: { explicitLayer?: AssetLayer; remixMode?: string | null; parentAssetUids?: string[] },
): AssetLayer {
  if (opts?.explicitLayer) return opts.explicitLayer;
  if (category === "style_ref" || category === "audio_bgm") return "recipe";
  if (category === "keyframe" || category === "video_frame" || category === "patch_anchor") return "derived";
  if (opts?.remixMode || (opts?.parentAssetUids && opts.parentAssetUids.length > 0)) return "derived";
  return "master";
}

export function ensureEpisodeDirs(projectDir: string, episodeId: string): string {
  const epDir = path.join(projectDir, "episodes", episodeId);
  const subs = [
    "01_script",
    "02_assets",
    path.join("02_assets", "patches"),
    "03_storyboard",
    "04_prompts",
    path.join("05_takes", ".logs"),
    "06_timeline",
  ];
  for (const s of subs) {
    fs.mkdirSync(path.join(epDir, s), { recursive: true });
  }
  return epDir;
}

export function createProject(db: StudioDb, input: CreateProjectInput): {
  project: ProjectRow;
  projectDir: string;
} {
  const defaults = loadStudioSettings();
  const code = input.project_code.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!code) throw new Error("项目代号不能为空（建议使用字母/数字，如 FS26）");
  const name = input.project_name.trim() || code;
  const nasRoot = path.resolve((input.nas_root_path || defaults.defaultNasRoot).trim());

  const workspaceMode: WorkspaceMode = input.workspace_mode === "creative" ? "creative" : "drama";
  const defaultCategory =
    input.default_category?.trim() || (workspaceMode === "creative" ? "drama_promo" : "drama_series");

  const project: ProjectRow = {
    project_code: code,
    project_name: name,
    nas_root_path: nasRoot,
    workspace_mode: workspaceMode,
    default_category: defaultCategory,
    aspect_ratio: input.aspect_ratio || defaults.defaultAspectRatio || "9:16",
    resolution: input.resolution || defaults.defaultResolution || "480P",
    fps: input.fps || 25,
    default_capacity: input.default_capacity === 15 ? 15 : input.default_capacity === 30 ? 30 : defaults.defaultCapacity,
    default_model: input.default_model || defaults.defaultVideoModel || "dreamina_happywan",
    default_takes_per_group: input.default_takes_per_group || defaults.defaultTakesPerGroup || 1,
    credit_ceiling_per_take: input.credit_ceiling_per_take || defaults.creditCeilingPerTake || 300,
    status: "IN_PRODUCTION",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const projectDir = getProjectDir(project);
  for (const sub of [
    "characters",
    "products",
    "scenes",
    "props",
    "styles",
    "remixed",
    "keyframes",
    "frames",
    "audio",
  ]) {
    fs.mkdirSync(path.join(projectDir, "00_global_assets", sub), { recursive: true });
  }
  fs.mkdirSync(path.join(projectDir, "episodes"), { recursive: true });

  fs.writeFileSync(
    path.join(projectDir, "project_meta.json"),
    JSON.stringify(
      {
        ...project,
        total_episodes: workspaceMode === "creative" ? input.total_episodes ?? 0 : input.total_episodes || 1,
        skill_package: "script-to-seedance-25-multi",
      },
      null,
      2,
    ),
    "utf-8",
  );

  db.prepare(
    `INSERT INTO projects (
      project_code, project_name, nas_root_path, workspace_mode, default_category,
      aspect_ratio, resolution, fps, default_capacity, default_model,
      default_takes_per_group, credit_ceiling_per_take, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_code) DO UPDATE SET
      project_name=excluded.project_name,
      nas_root_path=excluded.nas_root_path,
      workspace_mode=excluded.workspace_mode,
      default_category=excluded.default_category,
      aspect_ratio=excluded.aspect_ratio,
      resolution=excluded.resolution,
      fps=excluded.fps,
      default_capacity=excluded.default_capacity,
      default_model=excluded.default_model,
      default_takes_per_group=excluded.default_takes_per_group,
      credit_ceiling_per_take=excluded.credit_ceiling_per_take,
      updated_at=CURRENT_TIMESTAMP`,
  ).run(
    project.project_code,
    project.project_name,
    project.nas_root_path,
    project.workspace_mode,
    project.default_category,
    project.aspect_ratio,
    project.resolution,
    project.fps,
    project.default_capacity,
    project.default_model,
    project.default_takes_per_group,
    project.credit_ceiling_per_take,
    project.status,
  );

  const totalEps =
    workspaceMode === "creative"
      ? Math.max(0, Math.min(200, input.total_episodes ?? 0))
      : Math.max(1, Math.min(200, input.total_episodes || 1));
  for (let i = 1; i <= totalEps; i += 1) {
    const epId = workspaceMode === "creative" ? `CR${String(i).padStart(2, "0")}` : `EP${String(i).padStart(2, "0")}`;
    const epUid = `${code}_${epId}`;
    ensureEpisodeDirs(projectDir, epId);
    db.prepare(
      `INSERT OR IGNORE INTO episodes (
        ep_uid, project_code, episode_id, episode_num, category_id, source_type, current_gate
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      epUid,
      code,
      epId,
      i,
      defaultCategory,
      workspaceMode === "creative" ? "MANUAL_BRIEF" : "DRAMA_EPISODE",
      workspaceMode === "creative" ? "STAGE_1_ASSETS_LOCKED" : "STAGE_0_INIT",
    );
  }

  // Scan existing files in 00_global_assets if mounting an existing folder
  syncGlobalAssetsFromDisk(db, project.project_code);

  const saved = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(code) as ProjectRow;
  sseHub.broadcast("project:updated", saved);
  return { project: saved, projectDir };
}

export function mountExistingProject(db: StudioDb, projectDirPath: string): {
  project: ProjectRow;
  projectDir: string;
} {
  const abs = path.resolve(projectDirPath.trim());
  const metaPath = path.join(abs, "project_meta.json");
  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as CreateProjectInput;
    const parent = path.dirname(abs);
    const res = createProject(db, { ...meta, nas_root_path: parent });
    // Also discover any EPxx folders
    const epsDir = path.join(abs, "episodes");
    if (fs.existsSync(epsDir)) {
      for (const entry of fs.readdirSync(epsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const m = entry.name.match(/^EP(\d+)$/i);
        if (!m) continue;
        const epNum = Number(m[1]);
        const epId = `EP${String(epNum).padStart(2, "0")}`;
        const epUid = `${res.project.project_code}_${epId}`;
        ensureEpisodeDirs(abs, epId);
        const scriptFile = resolveEpisodeFile(path.join(epsDir, entry.name), epId, "script");
        const scriptText = fs.existsSync(scriptFile) ? fs.readFileSync(scriptFile, "utf-8") : "";
        db.prepare(
          `INSERT INTO episodes (ep_uid, project_code, episode_id, episode_num, script_md5, script_word_count)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(ep_uid) DO UPDATE SET
             script_md5 = COALESCE(excluded.script_md5, episodes.script_md5),
             script_word_count = CASE WHEN excluded.script_word_count > 0 THEN excluded.script_word_count ELSE episodes.script_word_count END`,
        ).run(
          epUid,
          res.project.project_code,
          epId,
          epNum,
          scriptText ? computeStringMd5(scriptText) : null,
          scriptText.length,
        );
      }
    }
    return res;
  }

  // Infer from folder name: CODE_Name
  const base = path.basename(abs);
  const m = base.match(/^([A-Za-z0-9_-]+)_(.+)$/);
  const code = m ? m[1].toUpperCase() : base.toUpperCase().slice(0, 8);
  const name = m ? m[2] : base;
  return createProject(db, {
    project_code: code,
    project_name: name,
    nas_root_path: path.dirname(abs),
  });
}

const globalAssetsSyncCache = new Map<string, { ts: number; rows: AssetRow[] }>();

export function invalidateGlobalAssetsCache(projectCode?: string): void {
  if (projectCode) globalAssetsSyncCache.delete(projectCode);
  else globalAssetsSyncCache.clear();
}

export function syncGlobalAssetsFromDisk(
  db: StudioDb,
  projectCode: string,
  opts?: { maxAgeMs?: number },
): AssetRow[] {
  if (opts?.maxAgeMs && opts.maxAgeMs > 0) {
    const cached = globalAssetsSyncCache.get(projectCode);
    if (cached && Date.now() - cached.ts <= opts.maxAgeMs) {
      return cached.rows;
    }
  }

  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) return [];
  const projectDir = getProjectDir(proj);
  const globalDir = path.join(projectDir, "00_global_assets");
  const categories: Array<{ folder: string; category: AssetCategory; layer: AssetLayer; exts: RegExp }> = [
    { folder: "characters", category: "character", layer: "master", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "products", category: "product", layer: "master", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "scenes", category: "scene", layer: "master", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "props", category: "prop", layer: "master", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "styles", category: "style_ref", layer: "recipe", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "remixed", category: "character", layer: "derived", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "keyframes", category: "keyframe", layer: "derived", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "frames", category: "video_frame", layer: "derived", exts: /\.(png|jpe?g|webp)$/i },
    { folder: "audio", category: "audio_bgm", layer: "recipe", exts: /\.(mp3|wav|m4a|aac|flac)$/i },
  ];

  const existing = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL")
    .all(projectCode) as AssetRow[];
  const existingMap = new Map(existing.map((a) => [a.asset_uid, a]));

  const runSync = db.transaction(() => {
    const stmtUpsert = db.prepare(
      `INSERT INTO assets (asset_uid, project_code, episode_id, category, asset_layer, tag_name, script_alias, rel_path, file_md5, status)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'READY')
       ON CONFLICT(asset_uid) DO UPDATE SET
         rel_path=excluded.rel_path,
         file_md5=excluded.file_md5,
         status='READY',
         updated_at=CURRENT_TIMESTAMP`,
    );

    for (const { folder, category, layer, exts } of categories) {
      const dir = path.join(globalDir, folder);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!exts.test(file)) continue;
        const absPath = path.join(dir, file);
        const stem = path.basename(file, path.extname(file));
        const tagName = `@${stem}`;
        const relPath = path.relative(projectDir, absPath).replace(/\\/g, "/");
        const md5 = computeFileMd5(absPath);
        const assetUid = `${projectCode}_GLOBAL_${stem}`;
        const prev = existingMap.get(assetUid);
        if (prev && prev.rel_path === relPath && prev.file_md5 === md5 && prev.status === "READY") {
          continue;
        }
        stmtUpsert.run(assetUid, projectCode, category, layer, tagName, stem.split("_")[0], relPath, md5);
      }
    }
  });

  runSync();

  const rows = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL ORDER BY category, tag_name")
    .all(projectCode) as AssetRow[];
  globalAssetsSyncCache.set(projectCode, { ts: Date.now(), rows });
  return rows;
}

export interface RegisterAssetInput {
  project_code: string;
  episode_id?: string | null;
  category: AssetCategory;
  asset_layer?: AssetLayer;
  parent_asset_uids?: string[];
  remix_mode?: string | null;
  remix_prompt?: string | null;
  tag_name?: string;
  script_alias?: string;
  voice_profile?: string;
  filename: string;
  base64Data?: string;
  sourceFilePath?: string;
}

function getAssetSubfolder(category: AssetCategory, assetLayer: AssetLayer): string {
  if (category === "patch_anchor") return "patches";
  if (category === "keyframe") return "keyframes";
  if (category === "video_frame") return "frames";
  if (category === "style_ref") return "styles";
  if (category === "audio_bgm") return "audio";
  if (assetLayer === "derived") return "remixed";
  if (category === "product") return "products";
  if (category === "scene") return "scenes";
  if (category === "prop") return "props";
  return "characters";
}

export function registerAssetFile(db: StudioDb, input: RegisterAssetInput): {
  asset: AssetRow;
  affectedUnits: number;
} {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(input.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${input.project_code}`);
  const projectDir = getProjectDir(proj);

  const ext = path.extname(input.filename) || ".png";
  const rawStem = path.basename(input.filename, ext).replace(/[<>:"/\\|?*]+/g, "_").trim();
  const stem = input.tag_name
    ? input.tag_name.replace(/^@/, "").replace(/[<>:"/\\|?*]+/g, "_").trim()
    : rawStem;
  const tagName = `@${stem}`;
  const assetLayer = inferAssetLayer(input.category, {
    explicitLayer: input.asset_layer,
    remixMode: input.remix_mode,
    parentAssetUids: input.parent_asset_uids,
  });
  const subFolder = getAssetSubfolder(input.category, assetLayer);

  const targetDir = input.episode_id
    ? path.join(
        getEpisodeDir(proj, input.episode_id),
        "02_assets",
        subFolder === "patches" || subFolder === "keyframes" || subFolder === "frames" ? subFolder : "",
      )
    : path.join(projectDir, "00_global_assets", subFolder);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetAbs = path.join(targetDir, `${stem}${ext}`);

  if (input.base64Data) {
    const cleanB64 = input.base64Data.replace(/^data:[^;]+;base64,/, "");
    fs.writeFileSync(targetAbs, Buffer.from(cleanB64, "base64"));
  } else if (input.sourceFilePath) {
    if (path.resolve(input.sourceFilePath) !== path.resolve(targetAbs)) {
      fs.copyFileSync(input.sourceFilePath, targetAbs);
    }
  } else {
    throw new Error("必须提供 base64Data 或 sourceFilePath");
  }

  const md5 = computeFileMd5(targetAbs);
  const relPath = path.relative(projectDir, targetAbs).replace(/\\/g, "/");
  const scope = input.episode_id ? input.episode_id : "GLOBAL";
  const assetUid = `${input.project_code}_${scope}_${stem}`;
  const parentsJson = JSON.stringify(input.parent_asset_uids || []);

  db.prepare(
    `INSERT INTO assets (
       asset_uid, project_code, episode_id, category, asset_layer, tag_name,
       script_alias, voice_profile, rel_path, file_md5, status,
       parent_asset_uids, remix_mode, remix_prompt
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY', ?, ?, ?)
     ON CONFLICT(asset_uid) DO UPDATE SET
       category=excluded.category,
       asset_layer=excluded.asset_layer,
       script_alias=COALESCE(excluded.script_alias, assets.script_alias),
       voice_profile=COALESCE(excluded.voice_profile, assets.voice_profile),
       rel_path=excluded.rel_path,
       file_md5=excluded.file_md5,
       status='READY',
       parent_asset_uids=CASE WHEN excluded.parent_asset_uids != '[]' THEN excluded.parent_asset_uids ELSE assets.parent_asset_uids END,
       remix_mode=COALESCE(excluded.remix_mode, assets.remix_mode),
       remix_prompt=COALESCE(excluded.remix_prompt, assets.remix_prompt),
       updated_at=CURRENT_TIMESTAMP`,
  ).run(
    assetUid,
    input.project_code,
    input.episode_id || null,
    input.category,
    assetLayer,
    tagName,
    input.script_alias || stem.split("_")[0],
    input.voice_profile || null,
    relPath,
    md5,
    parentsJson,
    input.remix_mode || null,
    input.remix_prompt || null,
  );

  // Recompute dirty state across affected episodes
  let affectedUnits = 0;
  const eps = input.episode_id
    ? (db.prepare("SELECT ep_uid FROM episodes WHERE project_code = ? AND episode_id = ?").all(
        input.project_code,
        input.episode_id,
      ) as Array<{ ep_uid: string }>)
    : (db.prepare("SELECT ep_uid FROM episodes WHERE project_code = ?").all(
        input.project_code,
      ) as Array<{ ep_uid: string }>);

  for (const ep of eps) {
    const res = recomputeEpisodeDirtyState(db, ep.ep_uid);
    affectedUnits += res.dirtyGroups.length;
    writeEpisodeManifest(db, ep.ep_uid);
  }

  const asset = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(assetUid) as AssetRow;
  invalidateGlobalAssetsCache(input.project_code);
  sseHub.broadcast("asset:updated", asset);
  return { asset, affectedUnits };
}

export interface SplitScriptPreviewItem {
  episode_id: string;
  episode_num: number;
  title: string;
  word_count: number;
  content: string;
}

export function previewSplitScript(rawText: string, patternStr?: string): SplitScriptPreviewItem[] {
  const normalizedText = rawText.replace(/^\uFEFF/, "");
  const regex = patternStr
    ? new RegExp(patternStr, "gm")
    : /^(?:#{1,3}\s*)?(?:第\s*([0-9一二三四五六七八九十百]+)\s*[集话回]|(?:EPISODE|EP\.?)\s*0*(\d+)\b)(.*)$/gim;

  const matches: Array<{ index: number; num: number; header: string }> = [];
  let idx = 0;
  for (const m of normalizedText.matchAll(regex)) {
    idx += 1;
    const rawNum = m[1] || m[2];
    const parsedNum = rawNum && /^\d+$/.test(rawNum) ? Number(rawNum) : idx;
    matches.push({
      index: m.index ?? 0,
      num: parsedNum,
      header: m[0].trim(),
    });
  }

  if (matches.length === 0) {
    const trimmed = normalizedText.trim();
    if (!trimmed) return [];
    return [
      {
        episode_id: "EP01",
        episode_num: 1,
        title: "EP01",
        word_count: trimmed.length,
        content: trimmed,
      },
    ];
  }

  const items: SplitScriptPreviewItem[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].index : normalizedText.length;
    const content = normalizedText.slice(cur.index, end).trim();
    const epId = `EP${String(cur.num).padStart(2, "0")}`;
    items.push({
      episode_id: epId,
      episode_num: cur.num,
      title: cur.header,
      word_count: content.length,
      content,
    });
  }
  return items;
}

export function commitSplitScripts(
  db: StudioDb,
  projectCode: string,
  items: SplitScriptPreviewItem[],
): EpisodeRow[] {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  const projectDir = getProjectDir(proj);

  const saved: EpisodeRow[] = [];
  for (const item of items) {
    const epUid = `${projectCode}_${item.episode_id}`;
    const epDir = ensureEpisodeDirs(projectDir, item.episode_id);
    const scriptPath = resolveEpisodeFile(epDir, item.episode_id, "script");
    fs.writeFileSync(scriptPath, item.content, "utf-8");

    const md5 = computeStringMd5(item.content);
    db.prepare(
      `INSERT INTO episodes (ep_uid, project_code, episode_id, episode_num, script_md5, script_word_count)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(ep_uid) DO UPDATE SET
         script_md5 = excluded.script_md5,
         script_word_count = excluded.script_word_count,
         updated_at = CURRENT_TIMESTAMP`,
    ).run(epUid, projectCode, item.episode_id, item.episode_num, md5, item.content.length);

    const row = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow;
    saved.push(row);
  }
  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return saved;
}

export function scanEpisodeAssets(db: StudioDb, epUid: string): {
  assets: AssetRow[];
  detectedNames: string[];
  missingCount: number;
} {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const projectDir = getProjectDir(proj);
  const epDir = ensureEpisodeDirs(projectDir, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  const scriptText = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8") : "";

  syncGlobalAssetsFromDisk(db, proj.project_code);

  const globalAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL")
    .all(proj.project_code) as AssetRow[];

  // Extract character names & scene names from standard Chinese/English short-drama script markers
  const detectedCharacters = new Set<string>();
  const detectedScenes = new Set<string>();

  for (const line of scriptText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Scene header: 场1 内 办公室 日 / 场景：顶楼办公室 / 1-1 夜 外 雅加达城市街道·大型商场门口
    const sceneMatch =
      trimmed.match(/^(?:场景|地点|Scene)[：:\s]+([^\s，。、（）()【】]{2,20})/i) ||
      trimmed.match(/^第?\s*\d+\s*场\s+(?:内|外|日|夜)?\s*([^\s，。、（）()]{2,20})/) ||
      trimmed.match(/^\d+-\d+\s+(?:日|夜|晨|暮|黄昏|清晨|傍晚)\s+(?:内|外|内外)\s+(.+)$/);
    if (sceneMatch?.[1]) {
      detectedScenes.add(sceneMatch[1].trim());
    }

    // Cast list line: 人物：梅拉蒂、阿尔坎、保镖若干
    const castMatch = trimmed.match(/^人物[：:]\s*(.+)$/);
    if (castMatch?.[1]) {
      for (const rawPart of castMatch[1].split(/[、，,；;]/)) {
        const person = rawPart.trim();
        if (person && !/(?:若干|众人|群众|群演|路人)$/.test(person)) {
          detectedCharacters.add(person);
        }
      }
      continue;
    }

    // Bilingual speaker header: 梅拉蒂 / MELATI
    const bilingualSpkMatch = trimmed.match(/^([\u4e00-\u9fa5]{1,10})\s*[/／]\s*[A-Z][A-Z0-9\s.'-]{1,30}$/);
    if (bilingualSpkMatch?.[1]) {
      detectedCharacters.add(bilingualSpkMatch[1].trim());
      continue;
    }

    // Dialogue speaker: 顾沉：xxx or 顾沉（冷笑）：xxx
    const spkMatch = trimmed.match(/^([A-Za-z0-9_\u4e00-\u9fa5]{1,12})(?:（[^）]*）|\([^)]*\))?[：:]\s*\S+/);
    if (spkMatch?.[1]) {
      const name = spkMatch[1].trim();
      if (!/^(场|场景|时间|人物|备注|旁白|画外音|字幕|OS|VO|第\d+集|EP\d+|Scene)$/i.test(name)) {
        detectedCharacters.add(name);
      }
    }
  }

  const existingEpAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ?")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

  // Helper to find matching global asset (by exact tag, alias, or prefix)
  const findGlobalMatch = (name: string, cat: AssetCategory): AssetRow | undefined =>
    globalAssets.find((g) => g.category === cat && matchesAssetAlias(g, name));

  const ensureEpisodeAsset = (name: string, cat: AssetCategory) => {
    const alreadyReady = existingEpAssets.find(
      (a) => (a.status === "READY" || a.status === "EXEMPT") && matchesAssetAlias(a, name),
    );
    if (alreadyReady) return;

    const existing = existingEpAssets.find((a) => a.script_alias === name && a.category === cat);
    if (existing && existing.status === "EXEMPT") return;

    const match = findGlobalMatch(name, cat);
    if (match) {
      // Reference global asset in-place (zero copy / zero SMB hardlink risk)
      const epAssetUid = `${proj.project_code}_${ep.episode_id}_${match.tag_name.replace(/^@/, "")}`;
      db.prepare(
        `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, voice_profile, rel_path, file_md5, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_uid) DO UPDATE SET
           rel_path=excluded.rel_path,
           file_md5=excluded.file_md5,
           voice_profile=COALESCE(excluded.voice_profile, assets.voice_profile),
           status=excluded.status,
           updated_at=CURRENT_TIMESTAMP`,
      ).run(
        epAssetUid,
        proj.project_code,
        ep.episode_id,
        cat,
        match.tag_name,
        name,
        match.voice_profile,
        match.rel_path,
        match.file_md5,
        match.status,
      );
      // Clean up previous MISSING placeholder if any
      db.prepare(
        "DELETE FROM assets WHERE project_code = ? AND episode_id = ? AND script_alias = ? AND status = 'MISSING'",
      ).run(proj.project_code, ep.episode_id, name);
    } else if (!existing) {
      const uid = `${proj.project_code}_${ep.episode_id}_MISSING_${cat}_${name}`;
      db.prepare(
        `INSERT OR IGNORE INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, rel_path, file_md5, status)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'MISSING')`,
      ).run(uid, proj.project_code, ep.episode_id, cat, `@${name}`, name);
    }
  };

  for (const ch of detectedCharacters) ensureEpisodeAsset(ch, "character");
  for (const sc of detectedScenes) ensureEpisodeAsset(sc, "scene");

  writeEpisodeManifest(db, epUid);

  const epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ? ORDER BY status DESC, category, tag_name")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

  const missingCount = epAssets.filter((a) => a.status === "MISSING").length;
  return {
    assets: epAssets,
    detectedNames: [...detectedCharacters, ...detectedScenes],
    missingCount,
  };
}

export function writeEpisodeManifest(db: StudioDb, epUid: string): string {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const projectDir = getProjectDir(proj);
  const epDir = ensureEpisodeDirs(projectDir, ep.episode_id);
  const includeGlobal = proj.workspace_mode === "creative" || (Boolean(ep.source_type) && ep.source_type !== "DRAMA_EPISODE");
  const rawAssets = includeGlobal
    ? (db
        .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL) ORDER BY category, tag_name")
        .all(proj.project_code, ep.episode_id) as AssetRow[])
    : (db
        .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ? ORDER BY category, tag_name")
        .all(proj.project_code, ep.episode_id) as AssetRow[]);

  const dedupMap = new Map<string, AssetRow>();
  for (const a of rawAssets) {
    if (!dedupMap.has(a.tag_name) || a.episode_id !== null) {
      dedupMap.set(a.tag_name, a);
    }
  }
  const epAssets = [...dedupMap.values()];

  const manifestEntries = epAssets
    .filter((a) => a.status === "READY" && a.rel_path)
    .map((a) => {
      const absPath = path.isAbsolute(a.rel_path!) ? a.rel_path! : path.join(projectDir, a.rel_path!);
      return {
        asset_uid: a.asset_uid,
        category: a.category,
        tag_name: a.tag_name,
        tag: a.tag_name,
        script_alias: a.script_alias,
        voice_profile: a.voice_profile,
        filename: path.basename(absPath),
        rel_path: a.rel_path,
        abs_path: absPath,
        file_md5: a.file_md5,
        status: a.status,
      };
    });

  const manifestPath = resolveEpisodeFile(epDir, ep.episode_id, "assets_manifest");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ ep_uid: epUid, updated_at: new Date().toISOString(), assets: manifestEntries }, null, 2),
    "utf-8",
  );
  return manifestPath;
}

function matchesAssetAlias(asset: AssetRow, name: string): boolean {
  return (
    asset.script_alias === name ||
    asset.tag_name === `@${name}` ||
    asset.tag_name.startsWith(`@${name}_`) ||
    asset.tag_name.startsWith(`@${name}-`)
  );
}

export interface LockAllAssetsResult {
  locked: string[];
  skipped: Array<{ episode_id: string; missing: number }>;
  total: number;
}

export function lockAllProjectEpisodeAssets(db: StudioDb, projectCode: string): LockAllAssetsResult {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const globalAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL AND status = 'READY'")
    .all(projectCode) as AssetRow[];
  const episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];

  const epAssetsStmt = db.prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ?");
  const upsertEpAssetStmt = db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, voice_profile, rel_path, file_md5, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_uid) DO UPDATE SET
       rel_path=excluded.rel_path,
       file_md5=excluded.file_md5,
       voice_profile=COALESCE(excluded.voice_profile, assets.voice_profile),
       status=excluded.status,
       updated_at=CURRENT_TIMESTAMP`,
  );
  const deleteMissingStmt = db.prepare("DELETE FROM assets WHERE asset_uid = ?");
  const updateGateStmt = db.prepare(
    "UPDATE episodes SET current_gate = 'STAGE_1_ASSETS_LOCKED', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND current_gate = 'STAGE_0_INIT'",
  );

  const locked: string[] = [];
  const skipped: Array<{ episode_id: string; missing: number }> = [];

  for (const ep of episodes) {
    let epAssets = epAssetsStmt.all(projectCode, ep.episode_id) as AssetRow[];
    const missingRows = epAssets.filter((a) => a.status === "MISSING");
    if (missingRows.length > 0 && globalAssets.length > 0) {
      let resolvedAny = false;
      for (const m of missingRows) {
        const name = (m.script_alias || m.tag_name.replace(/^@/, "")).trim();
        if (!name) continue;
        const match = globalAssets.find((g) => g.category === m.category && matchesAssetAlias(g, name));
        if (!match) continue;
        const epAssetUid = `${projectCode}_${ep.episode_id}_${match.tag_name.replace(/^@/, "")}`;
        upsertEpAssetStmt.run(
          epAssetUid,
          projectCode,
          ep.episode_id,
          m.category,
          match.tag_name,
          name,
          match.voice_profile,
          match.rel_path,
          match.file_md5,
          match.status,
        );
        deleteMissingStmt.run(m.asset_uid);
        resolvedAny = true;
      }
      if (resolvedAny) {
        epAssets = epAssetsStmt.all(projectCode, ep.episode_id) as AssetRow[];
      }
    }

    const missingCount = epAssets.filter((a) => a.status === "MISSING").length;
    const readyCount = epAssets.filter((a) => a.status === "READY" || a.status === "EXEMPT").length;
    if (missingCount === 0 && (readyCount > 0 || ep.script_word_count > 0)) {
      writeEpisodeManifest(db, ep.ep_uid);
      updateGateStmt.run(ep.ep_uid);
      locked.push(ep.episode_id);
    } else {
      skipped.push({ episode_id: ep.episode_id, missing: missingCount });
    }
  }

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return { locked, skipped, total: episodes.length };
}

export interface LinkExternalAssetsResult {
  externalDir: string;
  linkedGlobalCount: number;
  linkedEpisodeCount: number;
  episodesTouched: string[];
  categoryCounts: Record<string, number>;
}

function mapCategoryFolderName(folderName: string): AssetCategory | null {
  const s = folderName.trim();
  if (!s) return null;
  if (/人物|角色|模特|演员|主角|character|char|actor|model/i.test(s)) return "character";
  if (/商品|产品|主图|货品|单品|product|sku|goods/i.test(s)) return "product";
  if (/场景|背景|环境|地点|scene|bg|background|env/i.test(s)) return "scene";
  if (/道具|物品|配饰|prop|item/i.test(s)) return "prop";
  if (/风格|画风|色调|参考图|style|mood|ref/i.test(s)) return "style_ref";
  if (/首尾帧|首帧|尾帧|定帧|keyframe/i.test(s)) return "keyframe";
  return null;
}

function parseEpisodeFolderId(folderName: string): string | null {
  const m = folderName.trim().match(/^(?:第\s*0*(\d+)\s*[集话回]|(?:EPISODE|EP\.?)\s*0*(\d+))$/i);
  if (!m) return null;
  const num = Number(m[1] || m[2]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return `EP${String(num).padStart(2, "0")}`;
}

export function linkExternalAssetsDir(
  db: StudioDb,
  projectCode: string,
  externalDir: string,
  opts?: { defaultCategory?: AssetCategory | "auto"; recursive?: boolean },
): LinkExternalAssetsResult {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const trimmed = externalDir.trim();
  if (!trimmed) throw new Error("请输入本地或 NAS 资产根目录路径");
  const absDir = path.resolve(trimmed);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`目录不存在或不可访问: ${absDir}`);
  }

  const forcedCategory = opts?.defaultCategory && opts.defaultCategory !== "auto" ? opts.defaultCategory : null;
  const rootCategory: AssetCategory = forcedCategory || mapCategoryFolderName(path.basename(absDir)) || "character";
  const recursive = opts?.recursive !== false;

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  const episodeDirs: Array<{ epId: string; dirPath: string }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const epId = parseEpisodeFolderId(entry.name);
    if (epId) {
      episodeDirs.push({ epId, dirPath: path.join(absDir, entry.name) });
    }
  }

  episodeDirs.sort((a, b) => a.epId.localeCompare(b.epId));

  const upsertStmt = db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, asset_layer, tag_name, script_alias, rel_path, file_md5, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY')
     ON CONFLICT(asset_uid) DO UPDATE SET
       category = excluded.category,
       asset_layer = excluded.asset_layer,
       tag_name = excluded.tag_name,
       script_alias = COALESCE(excluded.script_alias, assets.script_alias),
       rel_path = excluded.rel_path,
       file_md5 = excluded.file_md5,
       status = 'READY',
       updated_at = CURRENT_TIMESTAMP`,
  );
  const cleanupMissingStmt = db.prepare(
    `DELETE FROM assets
     WHERE project_code = ? AND episode_id = ? AND status = 'MISSING'
       AND (script_alias IN (?, ?) OR tag_name IN (?, ?))`,
  );

  const globalLinkedTags = new Set<string>();
  const touchedEpIds = new Set<string>();
  const categoryCounts: Record<string, number> = {};
  let linkedEpisodeCount = 0;

  const linkImageFile = (filePath: string, category: AssetCategory, epId: string | null) => {
    const ext = path.extname(filePath);
    const stem = path.basename(filePath, ext).trim();
    if (!stem) return;
    const tagName = `@${stem}`;
    const scriptAlias = stem.split(/[-_]/)[0].trim() || stem;
    const md5 = computeFileMd5(filePath);
    const layer = inferAssetLayer(category);

    upsertStmt.run(`${projectCode}_GLOBAL_${stem}`, projectCode, null, category, layer, tagName, scriptAlias, filePath, md5);
    if (!globalLinkedTags.has(tagName)) {
      globalLinkedTags.add(tagName);
      categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    }

    if (epId) {
      upsertStmt.run(`${projectCode}_${epId}_${stem}`, projectCode, epId, category, layer, tagName, scriptAlias, filePath, md5);
      cleanupMissingStmt.run(projectCode, epId, stem, scriptAlias, tagName, `@${scriptAlias}`);
      touchedEpIds.add(epId);
      linkedEpisodeCount += 1;
    }
  };

  const scanImagesRecursive = (dirPath: string, activeCategory: AssetCategory, epId: string | null) => {
    let dirEntries: fs.Dirent[] = [];
    try {
      dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of dirEntries) {
      if (item.name.startsWith(".")) continue;
      const fullPath = path.join(dirPath, item.name);
      if (item.isDirectory()) {
        if (!recursive) continue;
        const nextCat = forcedCategory || mapCategoryFolderName(item.name) || activeCategory;
        scanImagesRecursive(fullPath, nextCat, epId);
      } else if (item.isFile() && /\.(png|jpe?g|webp)$/i.test(item.name)) {
        linkImageFile(fullPath, activeCategory, epId);
      }
    }
  };

  const runTx = db.transaction(() => {
    if (episodeDirs.length > 0) {
      for (const epEntry of episodeDirs) {
        scanImagesRecursive(epEntry.dirPath, rootCategory, epEntry.epId);
      }
    } else {
      scanImagesRecursive(absDir, rootCategory, null);
    }
  });
  runTx();

  const existingEpisodes = db
    .prepare("SELECT ep_uid, episode_id, script_word_count FROM episodes WHERE project_code = ?")
    .all(projectCode) as Array<{ ep_uid: string; episode_id: string; script_word_count: number }>;

  if (episodeDirs.length > 0) {
    const epUidById = new Map(existingEpisodes.map((e) => [e.episode_id, e.ep_uid]));
    for (const epId of touchedEpIds) {
      const epUid = epUidById.get(epId);
      if (epUid) {
        recomputeEpisodeDirtyState(db, epUid);
        writeEpisodeManifest(db, epUid);
      }
    }
  } else {
    for (const ep of existingEpisodes) {
      if (ep.script_word_count > 0) {
        scanEpisodeAssets(db, ep.ep_uid);
        touchedEpIds.add(ep.episode_id);
      }
    }
  }

  invalidateGlobalAssetsCache(projectCode);
  sseHub.broadcast("asset:updated", { project_code: projectCode, externalDir: absDir });
  return {
    externalDir: absDir,
    linkedGlobalCount: globalLinkedTags.size,
    linkedEpisodeCount,
    episodesTouched: [...touchedEpIds].sort(),
    categoryCounts,
  };
}

export function deleteAssetRecord(db: StudioDb, assetUid: string): { ok: true; asset_uid: string; deleted: number } {
  const row = db.prepare("SELECT asset_uid, project_code FROM assets WHERE asset_uid = ?").get(assetUid) as
    | { asset_uid: string; project_code: string }
    | undefined;
  if (!row) throw new Error(`未找到资产 ${assetUid}`);
  const info = db.prepare("DELETE FROM assets WHERE asset_uid = ?").run(assetUid);
  invalidateGlobalAssetsCache(row.project_code);
  sseHub.broadcast("asset:updated", { project_code: row.project_code, deletedAssetUid: assetUid });
  return { ok: true, asset_uid: assetUid, deleted: info.changes };
}

export function batchDeleteAssetRecords(
  db: StudioDb,
  projectCode: string,
  assetUids: string[],
): { ok: true; deleted: number } {
  const uniqueUids = [...new Set(assetUids.map((u) => u.trim()).filter(Boolean))];
  if (uniqueUids.length === 0) return { ok: true, deleted: 0 };
  const delStmt = db.prepare("DELETE FROM assets WHERE asset_uid = ? AND project_code = ?");
  let deleted = 0;
  const runTx = db.transaction(() => {
    for (const uid of uniqueUids) {
      const info = delStmt.run(uid, projectCode);
      deleted += info.changes;
    }
  });
  runTx();
  invalidateGlobalAssetsCache(projectCode);
  sseHub.broadcast("asset:updated", { project_code: projectCode, deletedCount: deleted });
  return { ok: true, deleted };
}

export interface CreateCreativeInput {
  title: string;
  category_id?: string;
  source_type?: CreativeSourceType;
  brief_text?: string;
  source_video_path?: string | null;
  template_id?: string | null;
  blueprint?: CreativeBlueprint | null;
}

export function createCreativeItem(
  db: StudioDb,
  projectCode: string,
  input: CreateCreativeInput,
): EpisodeRow {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const projectDir = getProjectDir(proj);
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(episode_num), 0) AS max_num FROM episodes WHERE project_code = ?")
    .get(projectCode) as { max_num: number };
  let num = (maxRow?.max_num || 0) + 1;
  let episodeId = `CR${String(num).padStart(2, "0")}`;
  let epUid = `${projectCode}_${episodeId}`;
  while (db.prepare("SELECT 1 FROM episodes WHERE ep_uid = ?").get(epUid)) {
    num += 1;
    episodeId = `CR${String(num).padStart(2, "0")}`;
    epUid = `${projectCode}_${episodeId}`;
  }

  const epDir = ensureEpisodeDirs(projectDir, episodeId);
  const categoryId = input.category_id?.trim() || proj.default_category || "drama_promo";
  const sourceType: CreativeSourceType = input.source_type || "MANUAL_BRIEF";
  const title = input.title?.trim() || `创意作品 ${episodeId}`;
  const briefText = input.brief_text?.trim() || "";
  let scriptMd5: string | null = null;
  let scriptWordCount = 0;

  if (briefText) {
    const scriptPath = resolveEpisodeFile(epDir, episodeId, "script");
    fs.writeFileSync(scriptPath, briefText, "utf-8");
    scriptMd5 = computeStringMd5(briefText);
    scriptWordCount = briefText.length;
  }

  const blueprintJson = input.blueprint
    ? JSON.stringify(input.blueprint)
    : JSON.stringify({
        category_id: categoryId,
        source_type: sourceType,
        title,
        hook: "",
        style_dna: "",
        brief_text: briefText,
        beats: [],
      } satisfies CreativeBlueprint);

  db.prepare(
    `INSERT INTO episodes (
       ep_uid, project_code, episode_id, episode_num, title, category_id,
       source_type, source_video_path, blueprint_json, template_id,
       script_md5, script_word_count, current_gate
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STAGE_1_ASSETS_LOCKED')`,
  ).run(
    epUid,
    projectCode,
    episodeId,
    num,
    title,
    categoryId,
    sourceType,
    input.source_video_path || null,
    blueprintJson,
    input.template_id || null,
    scriptMd5,
    scriptWordCount,
  );

  const created = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow;
  sseHub.broadcast("episodes:updated", { project_code: projectCode, ep_uid: epUid });
  return created;
}

export interface UpdateProjectInput {
  project_name?: string;
  default_category?: string;
  aspect_ratio?: string;
  resolution?: string;
  fps?: number;
  default_capacity?: 15 | 30;
  default_model?: string;
  default_takes_per_group?: number;
  credit_ceiling_per_take?: number;
  status?: "PREPARING" | "IN_PRODUCTION" | "POST_FINISHING" | "ARCHIVED";
}

export function updateProject(
  db: StudioDb,
  projectCode: string,
  input: UpdateProjectInput,
): { project: ProjectRow; projectDir: string } {
  const existing = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(projectCode) as ProjectRow | undefined;
  if (!existing) throw new Error(`未找到项目 ${projectCode}`);

  const nextName = (input.project_name ?? existing.project_name).trim();
  if (!nextName) throw new Error("项目名称不能为空");

  const nextDefaultCategory = (input.default_category ?? existing.default_category).trim() || existing.default_category;
  const nextAspect = (input.aspect_ratio ?? existing.aspect_ratio).trim() || existing.aspect_ratio;
  const nextResolution = (input.resolution ?? existing.resolution).trim() || existing.resolution;
  const nextFps = typeof input.fps === "number" && input.fps > 0 ? input.fps : existing.fps;
  const nextCap: 15 | 30 =
    input.default_capacity === 15 ? 15 : input.default_capacity === 30 ? 30 : existing.default_capacity;
  const nextModel = (input.default_model ?? existing.default_model).trim() || existing.default_model;
  const nextTakes =
    typeof input.default_takes_per_group === "number" && input.default_takes_per_group > 0
      ? Math.round(input.default_takes_per_group)
      : existing.default_takes_per_group;
  const nextCeiling =
    typeof input.credit_ceiling_per_take === "number" && input.credit_ceiling_per_take >= 0
      ? Math.round(input.credit_ceiling_per_take)
      : existing.credit_ceiling_per_take;
  const nextStatus = input.status ?? existing.status;

  const oldDir = getProjectDir(existing);
  const nextNasRoot =
    path.basename(existing.nas_root_path) === path.basename(oldDir)
      ? path.dirname(existing.nas_root_path)
      : existing.nas_root_path;
  const nextDir = getProjectDir({
    nas_root_path: nextNasRoot,
    project_code: existing.project_code,
    project_name: nextName,
  });

  if (oldDir !== nextDir && fs.existsSync(oldDir)) {
    if (fs.existsSync(nextDir)) {
      throw new Error(`目标项目目录已存在，无法重命名: ${nextDir}`);
    }
    try {
      fs.renameSync(oldDir, nextDir);
    } catch (err) {
      throw new Error(
        `重命名项目目录失败（请确认目录未被其他程序占用）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  db.prepare(
    `UPDATE projects SET
       project_name = ?,
       nas_root_path = ?,
       default_category = ?,
       aspect_ratio = ?,
       resolution = ?,
       fps = ?,
       default_capacity = ?,
       default_model = ?,
       default_takes_per_group = ?,
       credit_ceiling_per_take = ?,
       status = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE project_code = ?`,
  ).run(
    nextName,
    nextNasRoot,
    nextDefaultCategory,
    nextAspect,
    nextResolution,
    nextFps,
    nextCap,
    nextModel,
    nextTakes,
    nextCeiling,
    nextStatus,
    projectCode,
  );

  const saved = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow;
  if (fs.existsSync(nextDir)) {
    const metaPath = path.join(nextDir, "project_meta.json");
    let prevMeta: Record<string, unknown> = {};
    if (fs.existsSync(metaPath)) {
      try {
        prevMeta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
      } catch {
        prevMeta = {};
      }
    }
    fs.writeFileSync(metaPath, JSON.stringify({ ...prevMeta, ...saved }, null, 2), "utf-8");
  }

  invalidateGlobalAssetsCache(projectCode);
  sseHub.broadcast("project:updated", saved);
  return { project: saved, projectDir: nextDir };
}

export function deleteProject(
  db: StudioDb,
  projectCode: string,
  opts?: { deleteFiles?: boolean },
): { ok: true; project_code: string; deleted_files: boolean; project_dir: string } {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const projectDir = getProjectDir(proj);
  const runTx = db.transaction(() => {
    db.prepare(
      "DELETE FROM jobs WHERE ep_uid IN (SELECT ep_uid FROM episodes WHERE project_code = ?)",
    ).run(projectCode);
    db.prepare("DELETE FROM projects WHERE project_code = ?").run(projectCode);
  });
  runTx();

  let deletedFiles = false;
  if (opts?.deleteFiles && fs.existsSync(projectDir)) {
    const parent = path.dirname(projectDir);
    if (parent && parent !== projectDir) {
      fs.rmSync(projectDir, { recursive: true, force: true });
      deletedFiles = !fs.existsSync(projectDir);
    }
  }

  invalidateGlobalAssetsCache(projectCode);
  invalidateEpisodeDirtyCache();
  sseHub.broadcast("project:deleted", { project_code: projectCode });
  return { ok: true, project_code: projectCode, deleted_files: deletedFiles, project_dir: projectDir };
}

export async function harvestFrameFromTake(
  db: StudioDb,
  takeUid: string,
  opts?: {
    timecodeSec?: number;
    tagName?: string;
    category?: AssetCategory;
    scope?: "global" | "episode";
  },
): Promise<{ asset: AssetRow; timecodeSec: number }> {
  const take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(takeUid) as VideoTakeRow | undefined;
  if (!take || !take.rel_file_path) {
    throw new Error(`未找到成片 Take ${takeUid} 或视频尚未落盘`);
  }
  const group = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(take.group_uid) as DrawGroupRow | undefined;
  if (!group) throw new Error(`未找到所属单元 ${take.group_uid}`);
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(group.ep_uid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单/分集 ${group.ep_uid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const absMp4 = path.isAbsolute(take.rel_file_path)
    ? take.rel_file_path
    : path.join(epDir, take.rel_file_path);
  if (!fs.existsSync(absMp4)) {
    throw new Error(`视频文件不存在: ${absMp4}`);
  }

  const maxDur = Math.max(0.5, take.actual_duration_sec || group.seconds || 4);
  const targetSec =
    typeof opts?.timecodeSec === "number" && Number.isFinite(opts.timecodeSec) && opts.timecodeSec >= 0
      ? Math.min(Math.max(0, opts.timecodeSec), Math.max(0.1, maxDur - 0.1))
      : Math.min(Math.max(0.15, maxDur * 0.5), Math.max(0.15, maxDur - 0.1));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opentake_harvest_"));
  const stem = (opts?.tagName || `${ep.episode_id}_${group.gid}_T${take.take_num}_截帧_${Date.now().toString().slice(-4)}`)
    .replace(/^@/, "")
    .replace(/[<>:"/\\|?*]+/g, "_")
    .trim();
  const outPng = path.join(tmpDir, `${stem}.png`);

  try {
    const ff = getFfmpegBinary();
    await execFileAsync(
      ff,
      [
        "-y",
        "-loglevel",
        "error",
        "-ss",
        targetSec.toFixed(2),
        "-i",
        absMp4,
        "-frames:v",
        "1",
        outPng,
      ],
      { timeout: 20_000, windowsHide: true },
    );
    if (!fs.existsSync(outPng)) {
      throw new Error("FFmpeg 截帧未生成图像文件");
    }

    const scope = opts?.scope === "episode" ? ep.episode_id : null;
    const category: AssetCategory = opts?.category || "video_frame";
    const reg = registerAssetFile(db, {
      project_code: proj.project_code,
      episode_id: scope,
      category,
      asset_layer: "derived",
      remix_mode: "take_harvest",
      remix_prompt: `截自 ${takeUid} @${targetSec.toFixed(2)}s`,
      tag_name: `@${stem}`,
      script_alias: stem,
      filename: `${stem}.png`,
      sourceFilePath: outPng,
    });
    return { asset: reg.asset, timecodeSec: Number(targetSec.toFixed(2)) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
