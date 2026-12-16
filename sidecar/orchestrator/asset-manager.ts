import fs from "node:fs";
import path from "node:path";
import type { StudioDb } from "./db.js";
import {
  computeFileMd5,
  computeStringMd5,
  getEpisodeDir,
  getProjectDir,
  recomputeEpisodeDirtyState,
} from "./fingerprint.js";
import { sseHub } from "./sse.js";
import { resolveEpisodeFile } from "./episode-files.js";
import { loadStudioSettings } from "./studio-settings.js";
import type { AssetCategory, AssetRow, EpisodeRow, ProjectRow } from "./types.js";

export interface CreateProjectInput {
  project_code: string;
  project_name: string;
  nas_root_path: string;
  aspect_ratio?: string;
  resolution?: string;
  fps?: number;
  default_capacity?: 15 | 30;
  default_model?: string;
  default_takes_per_group?: number;
  credit_ceiling_per_take?: number;
  total_episodes?: number;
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

  const project: ProjectRow = {
    project_code: code,
    project_name: name,
    nas_root_path: nasRoot,
    aspect_ratio: input.aspect_ratio || defaults.defaultAspectRatio || "9:16",
    resolution: input.resolution || defaults.defaultResolution || "720P",
    fps: input.fps || 25,
    default_capacity: input.default_capacity === 15 ? 15 : input.default_capacity === 30 ? 30 : defaults.defaultCapacity,
    default_model: input.default_model || defaults.defaultVideoModel || "seedance_2.5",
    default_takes_per_group: input.default_takes_per_group || defaults.defaultTakesPerGroup || 1,
    credit_ceiling_per_take: input.credit_ceiling_per_take || defaults.creditCeilingPerTake || 300,
    status: "IN_PRODUCTION",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const projectDir = getProjectDir(project);
  fs.mkdirSync(path.join(projectDir, "00_global_assets", "characters"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "00_global_assets", "scenes"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "00_global_assets", "props"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "episodes"), { recursive: true });

  fs.writeFileSync(
    path.join(projectDir, "project_meta.json"),
    JSON.stringify(
      {
        ...project,
        total_episodes: input.total_episodes || 1,
        skill_package: "script-to-seedance-25-multi",
      },
      null,
      2,
    ),
    "utf-8",
  );

  db.prepare(
    `INSERT INTO projects (
      project_code, project_name, nas_root_path, aspect_ratio, resolution, fps,
      default_capacity, default_model, default_takes_per_group, credit_ceiling_per_take, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_code) DO UPDATE SET
      project_name=excluded.project_name,
      nas_root_path=excluded.nas_root_path,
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
    project.aspect_ratio,
    project.resolution,
    project.fps,
    project.default_capacity,
    project.default_model,
    project.default_takes_per_group,
    project.credit_ceiling_per_take,
    project.status,
  );

  const totalEps = Math.max(1, Math.min(200, input.total_episodes || 1));
  for (let i = 1; i <= totalEps; i += 1) {
    const epId = `EP${String(i).padStart(2, "0")}`;
    const epUid = `${code}_${epId}`;
    ensureEpisodeDirs(projectDir, epId);
    db.prepare(
      `INSERT OR IGNORE INTO episodes (ep_uid, project_code, episode_id, episode_num) VALUES (?, ?, ?, ?)`,
    ).run(epUid, code, epId, i);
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
  const categories: Array<{ folder: string; category: AssetCategory }> = [
    { folder: "characters", category: "character" },
    { folder: "scenes", category: "scene" },
    { folder: "props", category: "prop" },
  ];

  const existing = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL")
    .all(projectCode) as AssetRow[];
  const existingMap = new Map(existing.map((a) => [a.asset_uid, a]));

  const runSync = db.transaction(() => {
    const stmtUpsert = db.prepare(
      `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, rel_path, file_md5, status)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'READY')
       ON CONFLICT(asset_uid) DO UPDATE SET
         rel_path=excluded.rel_path,
         file_md5=excluded.file_md5,
         status='READY',
         updated_at=CURRENT_TIMESTAMP`,
    );

    for (const { folder, category } of categories) {
      const dir = path.join(globalDir, folder);
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!/\.(png|jpe?g|webp)$/i.test(file)) continue;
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
        stmtUpsert.run(assetUid, projectCode, category, tagName, stem.split("_")[0], relPath, md5);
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
  tag_name?: string;
  script_alias?: string;
  voice_profile?: string;
  filename: string;
  base64Data?: string;
  sourceFilePath?: string;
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
  const subFolder =
    input.category === "character"
      ? "characters"
      : input.category === "scene"
        ? "scenes"
        : input.category === "patch_anchor"
          ? "patches"
          : "props";

  const targetDir = input.episode_id
    ? path.join(getEpisodeDir(proj, input.episode_id), "02_assets", subFolder === "patches" ? "patches" : "")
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

  db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, voice_profile, rel_path, file_md5, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'READY')
     ON CONFLICT(asset_uid) DO UPDATE SET
       category=excluded.category,
       script_alias=COALESCE(excluded.script_alias, assets.script_alias),
       voice_profile=COALESCE(excluded.voice_profile, assets.voice_profile),
       rel_path=excluded.rel_path,
       file_md5=excluded.file_md5,
       status='READY',
       updated_at=CURRENT_TIMESTAMP`,
  ).run(
    assetUid,
    input.project_code,
    input.episode_id || null,
    input.category,
    tagName,
    input.script_alias || stem.split("_")[0],
    input.voice_profile || null,
    relPath,
    md5,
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
  const epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ? ORDER BY category, tag_name")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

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
}

function mapCategoryFolderName(folderName: string): AssetCategory | null {
  const lower = folderName.trim().toLowerCase();
  if (lower === "人物" || lower === "角色" || lower === "characters" || lower === "character") {
    return "character";
  }
  if (lower === "场景" || lower === "scenes" || lower === "scene") {
    return "scene";
  }
  if (lower === "道具" || lower === "props" || lower === "prop") {
    return "prop";
  }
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
): LinkExternalAssetsResult {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  const trimmed = externalDir.trim();
  if (!trimmed) throw new Error("请输入本地或 NAS 资产根目录路径");
  const absDir = path.resolve(trimmed);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`目录不存在或不可访问: ${absDir}`);
  }

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  const episodeDirs: Array<{ epId: string; dirPath: string }> = [];
  const flatCategoryDirs: Array<{ category: AssetCategory; dirPath: string }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const epId = parseEpisodeFolderId(entry.name);
    if (epId) {
      episodeDirs.push({ epId, dirPath: path.join(absDir, entry.name) });
      continue;
    }
    const cat = mapCategoryFolderName(entry.name);
    if (cat) {
      flatCategoryDirs.push({ category: cat, dirPath: path.join(absDir, entry.name) });
    }
  }

  episodeDirs.sort((a, b) => a.epId.localeCompare(b.epId));

  const upsertStmt = db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, rel_path, file_md5, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'READY')
     ON CONFLICT(asset_uid) DO UPDATE SET
       category = excluded.category,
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
  let linkedEpisodeCount = 0;

  const linkImageFile = (filePath: string, category: AssetCategory, epId: string | null) => {
    const ext = path.extname(filePath);
    const stem = path.basename(filePath, ext).trim();
    if (!stem) return;
    const tagName = `@${stem}`;
    const scriptAlias = stem.split(/[-_]/)[0].trim() || stem;
    const md5 = computeFileMd5(filePath);

    upsertStmt.run(`${projectCode}_GLOBAL_${stem}`, projectCode, null, category, tagName, scriptAlias, filePath, md5);
    globalLinkedTags.add(tagName);

    if (epId) {
      upsertStmt.run(`${projectCode}_${epId}_${stem}`, projectCode, epId, category, tagName, scriptAlias, filePath, md5);
      cleanupMissingStmt.run(projectCode, epId, stem, scriptAlias, tagName, `@${scriptAlias}`);
      touchedEpIds.add(epId);
      linkedEpisodeCount += 1;
    }
  };

  const scanImagesInDir = (dirPath: string, category: AssetCategory, epId: string | null) => {
    for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!item.isFile() || !/\.(png|jpe?g|webp)$/i.test(item.name)) continue;
      linkImageFile(path.join(dirPath, item.name), category, epId);
    }
  };

  const runTx = db.transaction(() => {
    if (episodeDirs.length > 0) {
      for (const epEntry of episodeDirs) {
        for (const sub of fs.readdirSync(epEntry.dirPath, { withFileTypes: true })) {
          if (sub.isDirectory()) {
            const cat = mapCategoryFolderName(sub.name);
            if (cat) {
              scanImagesInDir(path.join(epEntry.dirPath, sub.name), cat, epEntry.epId);
            }
          } else if (sub.isFile() && /\.(png|jpe?g|webp)$/i.test(sub.name)) {
            linkImageFile(path.join(epEntry.dirPath, sub.name), "character", epEntry.epId);
          }
        }
      }
    } else if (flatCategoryDirs.length > 0) {
      for (const dirEntry of flatCategoryDirs) {
        scanImagesInDir(dirEntry.dirPath, dirEntry.category, null);
      }
    } else {
      scanImagesInDir(absDir, "character", null);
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

  sseHub.broadcast("asset:updated", { project_code: projectCode, externalDir: absDir });
  return {
    externalDir: absDir,
    linkedGlobalCount: globalLinkedTags.size,
    linkedEpisodeCount,
    episodesTouched: [...touchedEpIds].sort(),
  };
}
