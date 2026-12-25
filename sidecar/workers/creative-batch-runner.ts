import type { StudioDb } from "../orchestrator/db.js";
import { sseHub } from "../orchestrator/sse.js";
import type {
  CreativeBatchItem,
  CreativeBatchMode,
  CreativeBatchRunState,
  CreativeBlueprint,
  EpisodeRow,
  ProjectRow,
} from "../orchestrator/types.js";
import { compileManualCreativeBrief } from "./creative-planner.js";
import {
  analyzeReferenceVideoToBlueprint,
  probeAndSegmentReferenceVideo,
  remixBlueprintWithSlots,
} from "./video-analyzer.js";

export interface StartCreativeBatchParams {
  projectCode: string;
  mode: CreativeBatchMode;
  epUids?: string[];
  concurrency?: number;
  skipExisting?: boolean;
  autoRemix?: boolean;
  rewriteLevel?: "light" | "medium" | "deep";
  customNote?: string;
  autoLock?: boolean;
  providerId?: string;
  extraInstruction?: string;
}

const batchById = new Map<string, CreativeBatchRunState>();
const projectBatchIds = new Map<string, string[]>();

function cloneState(state: CreativeBatchRunState): CreativeBatchRunState {
  return {
    ...state,
    items: state.items.map((i) => ({ ...i })),
  };
}

function broadcast(state: CreativeBatchRunState): void {
  sseHub.broadcast("creative-batch:updated", cloneState(state));
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const n = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        await worker(items[idx]);
      }
    }),
  );
}

export function getCreativeBatchStatus(projectCode: string): {
  active: CreativeBatchRunState | null;
  latest: CreativeBatchRunState | null;
  recent: CreativeBatchRunState[];
} {
  const ids = projectBatchIds.get(projectCode) || [];
  const recent: CreativeBatchRunState[] = [];
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const found = batchById.get(ids[i]);
    if (found) recent.push(cloneState(found));
  }
  return {
    active: recent.find((b) => b.status === "RUNNING") || null,
    latest: recent[0] || null,
    recent,
  };
}

export function listAllCreativeBatches(): CreativeBatchRunState[] {
  return [...batchById.values()].map((b) => cloneState(b)).reverse();
}

export function cancelCreativeBatchRun(batchId: string): CreativeBatchRunState {
  const state = batchById.get(batchId);
  if (!state) throw new Error(`未找到批量任务 ${batchId}`);
  state.cancel_requested = true;
  broadcast(state);
  return cloneState(state);
}

export function startCreativeBatchRun(
  db: StudioDb,
  params: StartCreativeBatchParams,
  deps?: { waitForCompletion?: boolean },
): CreativeBatchRunState | Promise<CreativeBatchRunState> {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(params.projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${params.projectCode}`);

  const active = getCreativeBatchStatus(params.projectCode).active;
  if (active) {
    throw new Error(`项目 ${params.projectCode} 已有正在运行的创意批处理任务 (${active.batch_id})`);
  }

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(params.projectCode) as EpisodeRow[];

  if (params.epUids && params.epUids.length > 0) {
    const set = new Set(params.epUids);
    episodes = episodes.filter((e) => set.has(e.ep_uid));
  }
  if (episodes.length === 0) {
    throw new Error("未选择任何可批量处理的创意单");
  }

  const batchId = `CBAT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const concurrency = Math.min(3, Math.max(1, Math.round(params.concurrency || 2)));
  const skipExisting = params.skipExisting !== false;

  const countGroupsStmt = db.prepare("SELECT COUNT(*) AS c FROM draw_groups WHERE ep_uid = ?");

  const items: CreativeBatchItem[] = episodes.map((ep) => ({
    ep_uid: ep.ep_uid,
    episode_id: ep.episode_id,
    title: ep.title || ep.episode_id,
    source_type: ep.source_type || "MANUAL_BRIEF",
    status: "PENDING",
    stage_detail: "排队等待中",
    groups_count: (countGroupsStmt.get(ep.ep_uid) as { c: number }).c,
    updated_at: new Date().toISOString(),
  }));

  const state: CreativeBatchRunState = {
    batch_id: batchId,
    project_code: params.projectCode,
    mode: params.mode,
    status: "RUNNING",
    concurrency,
    skip_existing: skipExisting,
    total_items: items.length,
    completed_items: 0,
    cancel_requested: false,
    started_at: new Date().toISOString(),
    finished_at: null,
    items,
  };

  batchById.set(batchId, state);
  const hist = projectBatchIds.get(params.projectCode) || [];
  hist.push(batchId);
  projectBatchIds.set(params.projectCode, hist);
  broadcast(state);

  const lockNonBlocked = (epUid: string) => {
    db.prepare(
      "UPDATE draw_groups SET human_locked = 1, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ? AND status != 'BLOCKED'",
    ).run(epUid);
    const counts = db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'BLOCKED' THEN 1 ELSE 0 END) AS blocked FROM draw_groups WHERE ep_uid = ?",
      )
      .get(epUid) as { total: number; blocked: number | null };
    if ((counts.total || 0) > 0 && (counts.blocked || 0) === 0) {
      db.prepare(
        "UPDATE episodes SET current_gate = 'STAGE_2_PROMPTS_LOCKED', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
      ).run(epUid);
    }
  };

  const workerPromise = (async () => {
    await runPool(items, concurrency, async (item) => {
      if (state.cancel_requested) {
        item.status = "CANCELLED";
        item.stage_detail = "已取消";
        item.updated_at = new Date().toISOString();
        state.completed_items += 1;
        broadcast(state);
        return;
      }

      item.status = "RUNNING";
      item.stage_detail = "开始处理...";
      item.updated_at = new Date().toISOString();
      broadcast(state);

      try {
        const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(item.ep_uid) as EpisodeRow | undefined;
        if (!ep) throw new Error(`未找到创意单 ${item.ep_uid}`);
        const groupsCount = (countGroupsStmt.get(item.ep_uid) as { c: number }).c;

        if (params.mode === "lock_ready") {
          if (groupsCount === 0) {
            item.status = "SKIPPED";
            item.stage_detail = "暂无镜头卡，跳过锁本";
          } else {
            const blockedCnt = (
              db
                .prepare("SELECT COUNT(*) AS c FROM draw_groups WHERE ep_uid = ? AND status = 'BLOCKED'")
                .get(item.ep_uid) as { c: number }
            ).c;
            if (blockedCnt > 0) {
              throw new Error(`含 ${blockedCnt} 个阻塞报错镜头卡，无法自动锁本`);
            }
            lockNonBlocked(item.ep_uid);
            item.groups_count = groupsCount;
            item.status = "DONE";
            item.stage_detail = `已锁本放行 ${groupsCount} 张卡`;
          }
        } else if (params.mode === "compile_manual") {
          let bp: CreativeBlueprint | null = null;
          if (ep.blueprint_json) {
            try {
              bp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
            } catch {
              bp = null;
            }
          }
          if (skipExisting && groupsCount > 0) {
            if (params.autoLock) lockNonBlocked(item.ep_uid);
            item.groups_count = groupsCount;
            item.status = "SKIPPED";
            item.stage_detail = `已有 ${groupsCount} 镜（已跳过重编译）`;
          } else {
            const brief = (bp?.brief_text || ep.title || ep.episode_id || "").trim();
            if (!brief) {
              item.status = "SKIPPED";
              item.stage_detail = "缺少创意 Brief 描述";
            } else {
              item.stage_detail = "AI 编译节拍与首帧提示词...";
              broadcast(state);
              const compiled = await compileManualCreativeBrief(db, {
                epUid: ep.ep_uid,
                briefText: brief,
                categoryId: ep.category_id,
                targetTotalSeconds: bp?.target_total_seconds || 35,
                providerId: params.providerId,
                extraInstruction: params.extraInstruction,
              });
              if (params.autoLock) lockNonBlocked(ep.ep_uid);
              item.groups_count = compiled.groups.length;
              item.status = "DONE";
              item.stage_detail = `生成 ${compiled.groups.length} 个镜头卡`;
            }
          }
        } else {
          // video_pipeline
          let bp: CreativeBlueprint | null = null;
          if (ep.blueprint_json) {
            try {
              bp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
            } catch {
              bp = null;
            }
          }
          const hasSegments = Boolean(bp?.analysis_meta?.segments && bp.analysis_meta.segments.length > 0);
          if (skipExisting && groupsCount > 0 && !params.autoRemix) {
            if (params.autoLock) lockNonBlocked(item.ep_uid);
            item.groups_count = groupsCount;
            item.status = "SKIPPED";
            item.stage_detail = `已生成 ${groupsCount} 镜（跳过）`;
          } else {
            if (!hasSegments) {
              if (!ep.source_video_path) {
                item.status = "SKIPPED";
                item.stage_detail = "未绑定参考视频路径";
              } else {
                item.stage_detail = "① FFmpeg 物理拉片切镜...";
                broadcast(state);
                await probeAndSegmentReferenceVideo(db, ep.ep_uid, {
                  videoPath: ep.source_video_path,
                });
              }
            }

            if (item.status !== "SKIPPED") {
              let latestGroups = groupsCount;
              if (groupsCount === 0 || !skipExisting) {
                item.stage_detail = "② 多模态反推结构蓝图...";
                broadcast(state);
                const analyzed = await analyzeReferenceVideoToBlueprint(db, {
                  epUid: ep.ep_uid,
                  categoryId: ep.category_id,
                  extraInstruction: params.extraInstruction || params.customNote,
                  providerId: params.providerId,
                });
                latestGroups = analyzed.groups.length;
              }

              if (params.autoRemix) {
                item.stage_detail = "③ 二次改写结构与提示词...";
                broadcast(state);
                const remixed = await remixBlueprintWithSlots(db, {
                  epUid: ep.ep_uid,
                  rewriteLevel: params.rewriteLevel || "light",
                  customNote: params.customNote,
                  providerId: params.providerId,
                });
                latestGroups = remixed.groups.length;
              }

              if (params.autoLock) {
                lockNonBlocked(ep.ep_uid);
              }
              item.groups_count = latestGroups;
              item.status = "DONE";
              item.stage_detail = `完成 ${latestGroups} 镜生成${params.autoLock ? "并已锁本" : ""}`;
            }
          }
        }
      } catch (e) {
        item.status = "FAILED";
        item.error = e instanceof Error ? e.message : String(e);
        item.stage_detail = "执行失败";
      } finally {
        item.updated_at = new Date().toISOString();
        state.completed_items += 1;
        broadcast(state);
      }
    });

    const anyFailed = state.items.some((i) => i.status === "FAILED");
    state.status = state.cancel_requested
      ? "CANCELLED"
      : anyFailed
        ? "PARTIAL_FAILED"
        : "COMPLETED";
    state.finished_at = new Date().toISOString();
    broadcast(state);
    sseHub.broadcast("episodes:updated", { project_code: params.projectCode });
    return cloneState(state);
  })();

  if (deps?.waitForCompletion) {
    return workerPromise;
  }
  return cloneState(state);
}
