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
  const cols = db.prepare("PRAGMA table_info(review_tickets)").all() as Array<{ name: string }>;
  const colSet = new Set(cols.map((c) => c.name));
  const extraTicketCols: Array<[string, string]> = [
    ["defect_tags", "TEXT NOT NULL DEFAULT '[]'"],
    ["snapshot_path", "TEXT"],
    ["original_prompt", "TEXT"],
    ["suggested_prompt", "TEXT"],
    ["source_take_uid", "TEXT"],
    ["replacement_take_uid", "TEXT"],
    ["updated_at", "DATETIME"],
  ];
  for (const [col, def] of extraTicketCols) {
    if (!colSet.has(col)) {
      db.exec(`ALTER TABLE review_tickets ADD COLUMN ${col} ${def}`);
    }
  }
  return db;
}

export function getRepoRoot(): string {
  if (process.env.OPENTAKE_REPO_ROOT && process.env.OPENTAKE_REPO_ROOT.trim()) {
    return path.resolve(process.env.OPENTAKE_REPO_ROOT.trim());
  }
  return path.resolve(__dirname, "..", "..");
}
