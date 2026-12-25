import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { StudioDb } from "./db.js";
import { sseHub } from "./sse.js";
import type { AssetRow, DrawGroupRow, EpisodeRow, GroupBinding, ProjectRow } from "./types.js";

const md5StatCache = new Map<string, { mtimeMs: number; size: number; md5: string }>();
const recomputeCache = new Map<string, { ts: number; result: { dirtyGroups: string[]; syncedGroups: string[] } }>();

export function invalidateEpisodeDirtyCache(epUid?: string): void {
  if (epUid) recomputeCache.delete(epUid);
  else recomputeCache.clear();
}

export function computeStringMd5(text: string): string {
  return crypto.createHash("md5").update(text, "utf-8").digest("hex");
}

export function computeFileMd5(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    const cached = md5StatCache.get(absPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.md5;
    }
    const buf = fs.readFileSync(absPath);
    const md5 = crypto.createHash("md5").update(buf).digest("hex");
    md5StatCache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, md5 });
    return md5;
  } catch {
    return null;
  }
}

export function clearMd5Cache(): void {
  md5StatCache.clear();
}

export function getProjectDir(project: Pick<ProjectRow, "nas_root_path" | "project_code" | "project_name">): string {
  const safeName = project.project_name.replace(/[<>:"/\\|?*]+/g, "_").trim() || project.project_code;
  const folder = `${project.project_code}_${safeName}`;
  if (path.basename(project.nas_root_path) === folder) {
    return project.nas_root_path;
  }
  return path.join(project.nas_root_path, folder);
}

export function getEpisodeDir(
  project: Pick<ProjectRow, "nas_root_path" | "project_code" | "project_name">,
  episodeId: string,
): string {
  return path.join(getProjectDir(project), "episodes", episodeId);
}

export function computeDrawHash(
  group: Pick<DrawGroupRow, "prompt_text" | "model" | "resolution" | "seconds"> & {
    video_mode?: string | null;
    keyframe_md5?: string | null;
    endframe_md5?: string | null;
  },
  assetMd5s: Array<string | null | undefined>,
): string {
  const parts = [
    group.prompt_text,
    group.model,
    group.resolution,
    String(Math.ceil(group.seconds)),
    ...assetMd5s.map((m) => m || ""),
  ];
  if ((group.video_mode && group.video_mode !== "multimodal_ref") || group.keyframe_md5 || group.endframe_md5) {
    parts.push(group.video_mode || "multimodal_ref", group.keyframe_md5 || "", group.endframe_md5 || "");
  }
  return computeStringMd5(parts.join("||"));
}

export function computeCompileHash(
  scriptText: string,
  assetTags: string[],
  capacity: number,
): string {
  const sortedTags = [...assetTags].sort();
  return computeStringMd5([scriptText, sortedTags.join(","), String(capacity)].join("||"));
}

export function recomputeEpisodeDirtyState(
  db: StudioDb,
  epUid: string,
  opts?: { maxAgeMs?: number },
): { dirtyGroups: string[]; syncedGroups: string[] } {
  if (opts?.maxAgeMs && opts.maxAgeMs > 0) {
    const cached = recomputeCache.get(epUid);
    if (cached && Date.now() - cached.ts <= opts.maxAgeMs) {
      return cached.result;
    }
  }

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) return { dirtyGroups: [], syncedGroups: [] };

  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) return { dirtyGroups: [], syncedGroups: [] };

  const projectDir = getProjectDir(proj);

  // Refresh file MD5 for all assets relevant to this project/episode inside 1 transaction
  const assets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?)")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

  const assetByUid = new Map<string, AssetRow>();
  const assetByTag = new Map<string, AssetRow>();

  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  const dirtyGroups: string[] = [];
  const syncedGroups: string[] = [];
  const broadcasts: Array<Record<string, unknown>> = [];
  let dbMutated = false;

  const runTx = db.transaction(() => {
    const stmtAssetReady = db.prepare(
      "UPDATE assets SET file_md5 = ?, status = 'READY', updated_at = CURRENT_TIMESTAMP WHERE asset_uid = ?",
    );
    const stmtAssetMissing = db.prepare(
      "UPDATE assets SET status = 'MISSING', updated_at = CURRENT_TIMESTAMP WHERE asset_uid = ?",
    );
    const stmtGroupStatus = db.prepare(
      "UPDATE draw_groups SET status = ?, dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    );
    const stmtStaleTakes = db.prepare(
      "UPDATE video_takes SET is_stale = 1 WHERE group_uid = ? AND status = 'COMPLETED' AND is_stale != 1",
    );

    for (const a of assets) {
      if (a.rel_path) {
        const abs = path.isAbsolute(a.rel_path) ? a.rel_path : path.join(projectDir, a.rel_path);
        const freshMd5 = computeFileMd5(abs);
        if (freshMd5 && freshMd5 !== a.file_md5) {
          stmtAssetReady.run(freshMd5, a.asset_uid);
          a.file_md5 = freshMd5;
          a.status = "READY";
          dbMutated = true;
        } else if (!freshMd5 && a.status === "READY") {
          stmtAssetMissing.run(a.asset_uid);
          a.status = "MISSING";
          dbMutated = true;
        }
      }
      assetByUid.set(a.asset_uid, a);
      // Prefer episode-level asset over global if same tag
      if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
        assetByTag.set(a.tag_name, a);
      }
    }

    for (const g of groups) {
      let bindings: GroupBinding[] = [];
      try {
        bindings = JSON.parse(g.bindings_json) as GroupBinding[];
      } catch {
        bindings = [];
      }

      const currentMd5s: Array<string | null> = [];
      let changedAssetName: string | null = null;
      let missingAssetName: string | null = null;

      for (const b of bindings) {
        const matched =
          (b.asset_uid ? assetByUid.get(b.asset_uid) : undefined) ||
          assetByTag.get(b.tag);
        const freshMd5 = matched?.file_md5 ?? null;
        currentMd5s.push(freshMd5);
        if (!matched || matched.status === "MISSING") {
          missingAssetName = b.tag;
        } else if (b.file_md5 && freshMd5 && b.file_md5 !== freshMd5) {
          changedAssetName = b.tag;
        }
      }

      const keyframeAsset = g.keyframe_asset_uid ? assetByUid.get(g.keyframe_asset_uid) : undefined;
      const endframeAsset = g.endframe_asset_uid ? assetByUid.get(g.endframe_asset_uid) : undefined;
      if (g.keyframe_asset_uid && (!keyframeAsset || keyframeAsset.status === "MISSING" || !keyframeAsset.file_md5)) {
        missingAssetName = `首帧定妆图(${g.keyframe_asset_uid})`;
      } else if (g.endframe_asset_uid && (!endframeAsset || endframeAsset.status === "MISSING" || !endframeAsset.file_md5)) {
        missingAssetName = `尾帧定妆图(${g.endframe_asset_uid})`;
      }

      const currentDrawHash = computeDrawHash(
        {
          ...g,
          keyframe_md5: keyframeAsset?.file_md5 ?? null,
          endframe_md5: endframeAsset?.file_md5 ?? null,
        },
        currentMd5s,
      );

      if (missingAssetName) {
        const nextReason = `缺失绑定资产 ${missingAssetName}`;
        if (g.status !== "BLOCKED" || g.dirty_reason !== nextReason) {
          stmtGroupStatus.run("BLOCKED", nextReason, g.group_uid);
          broadcasts.push({ ep_uid: epUid, group_uid: g.group_uid, gid: g.gid, status: "BLOCKED" });
          dbMutated = true;
        }
        continue;
      }

      if (g.status === "BLOCKED" && (!g.dirty_reason || g.dirty_reason.startsWith("缺失绑定资产"))) {
        if (!g.h_draw_recorded) {
          const recoveredStatus = g.prompt_text?.trim() ? "LOCKED" : "SYNCED";
          stmtGroupStatus.run(recoveredStatus, null, g.group_uid);
          broadcasts.push({ ep_uid: epUid, group_uid: g.group_uid, gid: g.gid, status: recoveredStatus });
          dbMutated = true;
        } else if (g.h_draw_recorded === currentDrawHash) {
          stmtGroupStatus.run("SYNCED", null, g.group_uid);
          broadcasts.push({ ep_uid: epUid, group_uid: g.group_uid, gid: g.gid, status: "SYNCED" });
          syncedGroups.push(g.group_uid);
          dbMutated = true;
        }
      }

      if (g.h_draw_recorded && g.h_draw_recorded !== currentDrawHash) {
        const reason = changedAssetName
          ? `绑定参考图 ${changedAssetName} 文件内容已更新`
          : g.keyframe_asset_uid || g.endframe_asset_uid
            ? "首/尾帧定妆图、提示词或参数已变更，待重新抽卡"
            : "提示词或参数已变更，待重新抽卡";
        if (g.status !== "DIRTY" || g.dirty_reason !== reason) {
          stmtGroupStatus.run("DIRTY", reason, g.group_uid);
          broadcasts.push({
            ep_uid: epUid,
            group_uid: g.group_uid,
            gid: g.gid,
            status: "DIRTY",
            dirty_reason: reason,
          });
          dbMutated = true;
        }
        const resStale = stmtStaleTakes.run(g.group_uid);
        if (resStale.changes > 0) dbMutated = true;
        dirtyGroups.push(g.group_uid);
      } else if (g.h_draw_recorded && g.h_draw_recorded === currentDrawHash && g.status === "DIRTY") {
        stmtGroupStatus.run("SYNCED", null, g.group_uid);
        syncedGroups.push(g.group_uid);
        dbMutated = true;
      }
    }
  });

  runTx();

  for (const payload of broadcasts) {
    sseHub.broadcast("group:status", payload);
  }
  if (dbMutated) {
    writeEpisodeStateSnapshot(db, epUid);
  }

  const result = { dirtyGroups, syncedGroups };
  recomputeCache.set(epUid, { ts: Date.now(), result });
  return result;
}

export function writeEpisodeStateSnapshot(db: StudioDb, epUid: string): void {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) return;
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) return;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  if (!fs.existsSync(epDir)) return;

  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid);
  const takes = db
    .prepare(
      "SELECT vt.* FROM video_takes vt JOIN draw_groups dg ON vt.group_uid = dg.group_uid WHERE dg.ep_uid = ?",
    )
    .all(epUid);

  const snapshot = {
    saved_at: new Date().toISOString(),
    episode: ep,
    draw_groups: groups,
    video_takes: takes,
  };
  try {
    fs.writeFileSync(path.join(epDir, ".state.json"), JSON.stringify(snapshot, null, 2), "utf-8");
  } catch {
    // ignore snapshot failure
  }
}
