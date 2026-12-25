import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type StudioDb = Database.Database;

export function getDefaultDbPath(): string {
  if (process.env.OPENTAKE_STUDIO_DB && process.env.OPENTAKE_STUDIO_DB.trim()) {
    return process.env.OPENTAKE_STUDIO_DB.trim();
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "OpenTakeStudio", "state.db");
}

export function initDatabase(dbPath: string = getDefaultDbPath()): StudioDb {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  if (dbPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  db.pragma("synchronous = NORMAL");
  db.pragma("temp_store = MEMORY");
  db.pragma("cache_size = -32000");
  db.pragma("mmap_size = 134217728");
  db.pragma("busy_timeout = 5000");

  const schemaPath = path.join(__dirname, "schema.sql");
  const schemaSql = fs.readFileSync(schemaPath, "utf-8");
  db.exec(schemaSql);

  // Idempotent migration for existing databases missing new rework columns
  const ensureCols = (table: string, colsToAdd: Array<[string, string]>) => {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const existingSet = new Set(existing.map((c) => c.name));
    for (const [col, def] of colsToAdd) {
      if (!existingSet.has(col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
  };

  ensureCols("review_tickets", [
    ["defect_tags", "TEXT NOT NULL DEFAULT '[]'"],
    ["snapshot_path", "TEXT"],
    ["original_prompt", "TEXT"],
    ["suggested_prompt", "TEXT"],
    ["source_take_uid", "TEXT"],
    ["replacement_take_uid", "TEXT"],
    ["updated_at", "DATETIME"],
  ]);

  ensureCols("projects", [
    ["workspace_mode", "TEXT NOT NULL DEFAULT 'drama'"],
    ["default_category", "TEXT NOT NULL DEFAULT 'drama_series'"],
  ]);

  ensureCols("episodes", [
    ["title", "TEXT"],
    ["category_id", "TEXT NOT NULL DEFAULT 'drama_series'"],
    ["source_type", "TEXT NOT NULL DEFAULT 'DRAMA_EPISODE'"],
    ["source_video_path", "TEXT"],
    ["blueprint_json", "TEXT"],
    ["template_id", "TEXT"],
  ]);

  ensureCols("draw_groups", [
    ["video_mode", "TEXT NOT NULL DEFAULT 'multimodal_ref'"],
    ["keyframe_asset_uid", "TEXT"],
    ["endframe_asset_uid", "TEXT"],
    ["source_clip_json", "TEXT"],
  ]);

  ensureCols("video_takes", [
    ["variant_key", "TEXT NOT NULL DEFAULT ''"],
    ["variant_label", "TEXT NOT NULL DEFAULT ''"],
    ["variant_meta_json", "TEXT"],
  ]);

  // Rebuild assets table if legacy CHECK constraint lacks new creative asset categories
  const assetsMaster = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'assets'")
    .get() as { sql?: string } | undefined;
  const assetCols = (db.prepare("PRAGMA table_info(assets)").all() as Array<{ name: string }>).map((c) => c.name);
  const assetColSet = new Set(assetCols);
  if (
    assetsMaster?.sql &&
    (!assetsMaster.sql.includes("'product'") || !assetColSet.has("asset_layer") || !assetColSet.has("parent_asset_uids"))
  ) {
    db.pragma("foreign_keys = OFF");
    try {
      const migrateAssets = db.transaction(() => {
        db.exec("DROP TABLE IF EXISTS assets_new");
        db.exec(`
          CREATE TABLE assets_new (
              asset_uid TEXT PRIMARY KEY,
              project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
              episode_id TEXT,
              category TEXT NOT NULL CHECK(category IN ('character', 'product', 'scene', 'prop', 'style_ref', 'keyframe', 'video_frame', 'patch_anchor', 'audio_bgm')),
              asset_layer TEXT NOT NULL DEFAULT 'master' CHECK(asset_layer IN ('master', 'recipe', 'derived')),
              tag_name TEXT NOT NULL,
              script_alias TEXT,
              voice_profile TEXT,
              rel_path TEXT,
              file_md5 TEXT,
              resolution TEXT,
              status TEXT NOT NULL DEFAULT 'READY' CHECK(status IN ('READY', 'MISSING', 'EXEMPT')),
              parent_asset_uids TEXT NOT NULL DEFAULT '[]',
              remix_mode TEXT,
              remix_prompt TEXT,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          )
        `);
        const layerExpr = assetColSet.has("asset_layer")
          ? "asset_layer"
          : "CASE WHEN category = 'patch_anchor' THEN 'derived' ELSE 'master' END";
        const parentsExpr = assetColSet.has("parent_asset_uids") ? "parent_asset_uids" : "'[]'";
        const remixModeExpr = assetColSet.has("remix_mode") ? "remix_mode" : "NULL";
        const remixPromptExpr = assetColSet.has("remix_prompt") ? "remix_prompt" : "NULL";
        db.exec(`
          INSERT INTO assets_new (
            asset_uid, project_code, episode_id, category, asset_layer, tag_name,
            script_alias, voice_profile, rel_path, file_md5, resolution, status,
            parent_asset_uids, remix_mode, remix_prompt, updated_at
          )
          SELECT
            asset_uid, project_code, episode_id, category, ${layerExpr}, tag_name,
            script_alias, voice_profile, rel_path, file_md5, resolution, status,
            ${parentsExpr}, ${remixModeExpr}, ${remixPromptExpr}, updated_at
          FROM assets
        `);
        db.exec("DROP TABLE assets");
        db.exec("ALTER TABLE assets_new RENAME TO assets");
        db.exec("CREATE INDEX IF NOT EXISTS idx_assets_proj_ep ON assets(project_code, episode_id)");
      });
      migrateAssets();
    } finally {
      db.pragma("foreign_keys = ON");
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS project_script_episodes (
      script_ep_uid TEXT PRIMARY KEY,
      project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
      episode_num INTEGER NOT NULL,
      episode_label TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0,
      scene_count INTEGER NOT NULL DEFAULT 0,
      characters_json TEXT NOT NULL DEFAULT '[]',
      hook_score INTEGER NOT NULL DEFAULT 0,
      tags_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_proj_script_eps_proj ON project_script_episodes(project_code, episode_num);

    CREATE TABLE IF NOT EXISTS autopilot_runs (
      run_id TEXT PRIMARY KEY,
      project_code TEXT NOT NULL,
      status TEXT NOT NULL,
      state_json TEXT NOT NULL,
      params_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_autopilot_runs_proj ON autopilot_runs(project_code, started_at DESC);

    CREATE TABLE IF NOT EXISTS ai_engines (
      id TEXT PRIMARY KEY,
      engine_type TEXT NOT NULL CHECK(engine_type IN ('llm', 'vlm', 'asr', 'image', 'runtime')),
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      model_name TEXT NOT NULL DEFAULT '',
      api_key TEXT NOT NULL DEFAULT '',
      api_key_masked TEXT NOT NULL DEFAULT '',
      has_api_key INTEGER NOT NULL DEFAULT 0,
      is_local INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 0,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      cost_tier TEXT NOT NULL DEFAULT 'paid' CHECK(cost_tier IN ('free', 'paid', 'quota')),
      status TEXT NOT NULL DEFAULT 'NOT_CONFIGURED' CHECK(status IN ('READY', 'ACTIVE', 'ONLINE', 'NOT_CONFIGURED', 'ERROR')),
      last_tested_at TEXT,
      last_error TEXT,
      extra_config_json TEXT NOT NULL DEFAULT '{}',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ai_engines_type ON ai_engines(engine_type, is_active DESC, id ASC);

    CREATE TABLE IF NOT EXISTS project_video_analyses (
      va_uid TEXT PRIMARY KEY,
      project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
      title TEXT NOT NULL,
      video_path TEXT NOT NULL,
      file_hash TEXT NOT NULL DEFAULT '',
      duration_sec REAL NOT NULL DEFAULT 0,
      resolution TEXT NOT NULL DEFAULT '',
      cover_frame_path TEXT NOT NULL DEFAULT '',
      contact_sheet_path TEXT NOT NULL DEFAULT '',
      category_id TEXT NOT NULL DEFAULT 'drama_promo',
      status TEXT NOT NULL DEFAULT 'UPLOADED' CHECK(status IN ('UPLOADED', 'PREPROCESSING', 'PREPROCESSED', 'ANALYZING', 'ANALYZED', 'FAILED')),
      analysis_meta_json TEXT NOT NULL DEFAULT '{}',
      blueprint_json TEXT,
      vision_engine TEXT NOT NULL DEFAULT '',
      used_provider_id TEXT NOT NULL DEFAULT '',
      linked_ep_uids_json TEXT NOT NULL DEFAULT '[]',
      last_job_id TEXT,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_proj_video_analyses_proj ON project_video_analyses(project_code, created_at DESC);
  `);

  // Non-destructive migration of existing jobs table for Unified Task Center metadata
  const jobsCols = new Set(
    (db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  const jobMigrations: Array<[string, string]> = [
    ["category", "TEXT NOT NULL DEFAULT 'PIPELINE_SYSTEM'"],
    ["title", "TEXT NOT NULL DEFAULT ''"],
    ["project_code", "TEXT"],
    ["progress_pct", "INTEGER NOT NULL DEFAULT 0"],
    ["stage_detail", "TEXT NOT NULL DEFAULT ''"],
    ["target_tab", "INTEGER"],
    ["result_json", "TEXT"],
    ["cancel_requested", "INTEGER NOT NULL DEFAULT 0"],
    ["finished_at", "TEXT"],
  ];
  for (const [col, ddl] of jobMigrations) {
    if (!jobsCols.has(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${ddl}`);
    }
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_jobs_status_updated ON jobs(status, updated_at DESC); CREATE INDEX IF NOT EXISTS idx_jobs_project_created ON jobs(project_code, created_at DESC);",
  );

  return db;
}

export function getStudioDataDir(): string {
  const override = process.env.OPENTAKE_STUDIO_DATA_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".opentake-studio");
}

export function getRepoRoot(): string {
  if (process.env.OPENTAKE_REPO_ROOT && process.env.OPENTAKE_REPO_ROOT.trim()) {
    return path.resolve(process.env.OPENTAKE_REPO_ROOT.trim());
  }
  return path.resolve(__dirname, "..", "..");
}

export function resolveBundledConfigPath(filename: string): string {
  const bundled = path.join(__dirname, "config", filename);
  if (fs.existsSync(bundled)) return bundled;
  const repoCfg = path.join(getRepoRoot(), "sidecar", "config", filename);
  if (fs.existsSync(repoCfg)) return repoCfg;
  return bundled;
}

export function resolveBundledSkillDir(skillName: string): string {
  const bundled = path.join(__dirname, "skills", skillName);
  if (fs.existsSync(bundled)) return bundled;
  const repoSkill = path.join(getRepoRoot(), "skills", skillName);
  if (fs.existsSync(repoSkill)) return repoSkill;
  return repoSkill;
}

/**
 * Resolve the FFmpeg binary in priority order for packaged Tauri apps, dev repos, and user settings.
 */
export function resolveFfmpegBinary(customPath?: string): string {
  const envPath = process.env.OPENTAKE_FFMPEG?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const packagedExe = path.resolve(
    __dirname,
    "..",
    "..",
    process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
  );
  if (fs.existsSync(packagedExe)) return packagedExe;

  const devSidecar = path.join(
    getRepoRoot(),
    "src-tauri",
    "binaries",
    "ffmpeg-x86_64-pc-windows-msvc.exe",
  );
  if (fs.existsSync(devSidecar)) return devSidecar;

  if (customPath?.trim()) return customPath.trim();
  return "ffmpeg";
}

/**
 * Resolve the FFprobe binary in priority order for packaged Tauri apps, dev repos, and custom FFmpeg sibling paths.
 */
export function resolveFfprobeBinary(customFfmpegPath?: string): string {
  const envPath = process.env.OPENTAKE_FFPROBE?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const packagedExe = path.resolve(
    __dirname,
    "..",
    "..",
    process.platform === "win32" ? "ffprobe.exe" : "ffprobe",
  );
  if (fs.existsSync(packagedExe)) return packagedExe;

  const devSidecar = path.join(
    getRepoRoot(),
    "src-tauri",
    "binaries",
    "ffprobe-x86_64-pc-windows-msvc.exe",
  );
  if (fs.existsSync(devSidecar)) return devSidecar;

  const customTrim = customFfmpegPath?.trim();
  if (customTrim && (customTrim.includes("/") || customTrim.includes("\\"))) {
    const dir = path.dirname(customTrim);
    const base = path.basename(customTrim).replace(/ffmpeg/i, "ffprobe");
    const candidate = path.join(dir, base);
    if (fs.existsSync(candidate)) return candidate;
  }

  return "ffprobe";
}
