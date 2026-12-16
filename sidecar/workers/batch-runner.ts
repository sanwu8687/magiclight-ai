import fs from "node:fs";
import path from "node:path";
import type { StudioDb } from "../orchestrator/db.js";
import { resolveEpisodeFile } from "../orchestrator/episode-files.js";
import { getEpisodeDir, getProjectDir } from "../orchestrator/fingerprint.js";
import { sseHub } from "../orchestrator/sse.js";
import type { EpisodeRow, ProjectRow } from "../orchestrator/types.js";
import { generateEpisodePrompts, generateEpisodeStoryboard } from "./skill-runner.js";

export type BatchMode = "storyboards" | "prompts" | "pipeline";

export type BatchItemStatus =
  | "PENDING"
  | "RUNNING"
  | "DONE"
  | "SKIPPED"
  | "FAILED"
  | "CANCELLED";

export interface BatchEpisodeItem {
  ep_uid: string;
  episode_id: string;
  episode_num: number;
  storyboard_status: BatchItemStatus;
  prompts_status: BatchItemStatus;
  storyboard_chars?: number;
  groups_count?: number;
  blocked_count?: number;
  error?: string;
  updated_at: string;
}

export interface BatchRunState {
  batch_id: string;
  project_code: string;
  mode: BatchMode;
  status: "RUNNING" | "COMPLETED" | "PARTIAL_FAILED" | "CANCELLED";
  current_stage: "STORYBOARDS" | "PROMPTS" | "DONE";
  capacity: 15 | 30;
  concurrency: number;
  skip_existing: boolean;
  total_episodes: number;
  completed_units: number;
  total_units: number;
  cancel_requested: boolean;
  started_at: string;
  finished_at: string | null;
  items: BatchEpisodeItem[];
}

export interface StartBatchParams {
  projectCode: string;
  mode: BatchMode;
  epUids?: string[];
  capacity?: 15 | 30;
  concurrency?: number;
  skipExisting?: boolean;
  extraInstruction?: string;
  providerId?: string;
  jobId?: string;
}

export interface BatchRunnerDeps {
  generateStoryboard?: typeof generateEpisodeStoryboard;
  generatePrompts?: typeof generateEpisodePrompts;
  onFinishJob?: (jobId: string, ok: boolean, error?: string) => void;
}

const batchById = new Map<string, BatchRunState>();
const projectBatchIds = new Map<string, string[]>();

function cloneState(state: BatchRunState): BatchRunState {
  return {
    ...state,
    items: state.items.map((item) => ({ ...item })),
  };
}

function broadcastState(state: BatchRunState): void {
  sseHub.broadcast("batch:updated", cloneState(state));
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

export function getProjectBatchStatus(projectCode: string): {
  active: BatchRunState | null;
  latest: BatchRunState | null;
  recent: BatchRunState[];
} {
  const ids = projectBatchIds.get(projectCode) || [];
  const recent: BatchRunState[] = [];
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const found = batchById.get(ids[i]);
    if (found) recent.push(cloneState(found));
  }
  const active = recent.find((b) => b.status === "RUNNING") || null;
  const latest = recent[0] || null;
  return { active, latest, recent };
}

export function cancelBatchRun(batchId: string): BatchRunState {
  const state = batchById.get(batchId);
  if (!state) {
    throw new Error(`未找到批量任务 ${batchId}`);
  }
  if (state.status !== "RUNNING") {
    return cloneState(state);
  }
  state.cancel_requested = true;
  const now = new Date().toISOString();
  for (const item of state.items) {
    if (item.storyboard_status === "PENDING") {
      item.storyboard_status = "CANCELLED";
      item.updated_at = now;
    }
    if (item.prompts_status === "PENDING") {
      item.prompts_status = "CANCELLED";
      item.updated_at = now;
    }
  }
  broadcastState(state);
  return cloneState(state);
}

export function startBatchRun(
  db: StudioDb,
  params: StartBatchParams,
  deps: BatchRunnerDeps = {},
): { state: BatchRunState; done: Promise<BatchRunState> } {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(params.projectCode) as ProjectRow | undefined;
  if (!proj) {
    throw new Error(`未找到项目 ${params.projectCode}`);
  }

  const existingActive = getProjectBatchStatus(params.projectCode).active;
  if (existingActive) {
    throw new Error("当前项目已有正在执行的批量任务，请等待完成或先取消");
  }

  if (params.mode !== "storyboards" && params.mode !== "prompts" && params.mode !== "pipeline") {
    throw new Error(`无效的批量模式: ${String(params.mode)}`);
  }

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(params.projectCode) as EpisodeRow[];

  if (Array.isArray(params.epUids) && params.epUids.length > 0) {
    const wanted = new Set(params.epUids);
    episodes = episodes.filter((ep) => wanted.has(ep.ep_uid));
  }

  if (episodes.length === 0) {
    throw new Error("请至少选择一集再启动批量任务");
  }

  const concurrency = Math.max(1, Math.min(5, Math.round(params.concurrency ?? 2)));
  const capacity: 15 | 30 = params.capacity === 15 || params.capacity === 30 ? params.capacity : proj.default_capacity;
  const skipExisting = params.skipExisting !== false;
  const now = new Date().toISOString();
  const batchId = `BATCH_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const items: BatchEpisodeItem[] = episodes.map((ep) => ({
    ep_uid: ep.ep_uid,
    episode_id: ep.episode_id,
    episode_num: ep.episode_num,
    storyboard_status: params.mode === "prompts" ? "SKIPPED" : "PENDING",
    prompts_status: params.mode === "storyboards" ? "SKIPPED" : "PENDING",
    updated_at: now,
  }));

  const state: BatchRunState = {
    batch_id: batchId,
    project_code: params.projectCode,
    mode: params.mode,
    status: "RUNNING",
    current_stage: params.mode === "prompts" ? "PROMPTS" : "STORYBOARDS",
    capacity,
    concurrency,
    skip_existing: skipExisting,
    total_episodes: items.length,
    completed_units: 0,
    total_units: params.mode === "pipeline" ? items.length * 2 : items.length,
    cancel_requested: false,
    started_at: now,
    finished_at: null,
    items,
  };

  batchById.set(batchId, state);
  const hist = projectBatchIds.get(params.projectCode) || [];
  hist.push(batchId);
  while (hist.length > 10) {
    const oldest = hist.shift();
    if (oldest) batchById.delete(oldest);
  }
  projectBatchIds.set(params.projectCode, hist);

  broadcastState(state);

  const runStoryboard = deps.generateStoryboard || generateEpisodeStoryboard;
  const runPrompts = deps.generatePrompts || generateEpisodePrompts;
  const projectDir = getProjectDir(proj);

  const done = (async (): Promise<BatchRunState> => {
    try {
      // Stage 1: Batch Cinema Storyboards
      if (state.mode === "storyboards" || state.mode === "pipeline") {
        state.current_stage = "STORYBOARDS";
        broadcastState(state);

        await runPool(state.items, state.concurrency, async (item) => {
          if (state.cancel_requested) {
            if (item.storyboard_status === "PENDING") {
              item.storyboard_status = "CANCELLED";
              item.updated_at = new Date().toISOString();
            }
            return;
          }

          const epDir = getEpisodeDir(proj, item.episode_id);
          const scriptPath = resolveEpisodeFile(epDir, item.episode_id, "script");
          if (!fs.existsSync(scriptPath)) {
            item.storyboard_status = "FAILED";
            item.error = `缺少本集剧本文件 ${path.basename(scriptPath)}`;
            item.updated_at = new Date().toISOString();
            state.completed_units += 1;
            broadcastState(state);
            return;
          }

          const sbPath = resolveEpisodeFile(epDir, item.episode_id, "storyboard");
          if (state.skip_existing && fs.existsSync(sbPath)) {
            const existingChars = fs.readFileSync(sbPath, "utf-8").trim().length;
            if (existingChars >= 50) {
              item.storyboard_status = "SKIPPED";
              item.storyboard_chars = existingChars;
              item.updated_at = new Date().toISOString();
              state.completed_units += 1;
              broadcastState(state);
              return;
            }
          }

          item.storyboard_status = "RUNNING";
          item.error = undefined;
          item.updated_at = new Date().toISOString();
          broadcastState(state);

          try {
            const res = await runStoryboard(db, {
              epUid: item.ep_uid,
              providerId: params.providerId,
              extraInstruction: params.extraInstruction,
              jobId: params.jobId,
            });
            item.storyboard_status = "DONE";
            item.storyboard_chars = res.storyboardText.trim().length;
          } catch (err) {
            item.storyboard_status = "FAILED";
            item.error = err instanceof Error ? err.message : String(err);
          }
          item.updated_at = new Date().toISOString();
          state.completed_units += 1;
          broadcastState(state);
        });
      }

      // Stage 2: Batch Seedance Prompts
      if ((state.mode === "prompts" || state.mode === "pipeline") && !state.cancel_requested) {
        state.current_stage = "PROMPTS";
        broadcastState(state);

        await runPool(state.items, state.concurrency, async (item) => {
          if (state.cancel_requested) {
            if (item.prompts_status === "PENDING") {
              item.prompts_status = "CANCELLED";
              item.updated_at = new Date().toISOString();
            }
            return;
          }

          if (state.mode === "pipeline" && item.storyboard_status === "FAILED") {
            item.prompts_status = "FAILED";
            item.error = item.error || "前置分镜生成失败，已跳过提示词生成";
            item.updated_at = new Date().toISOString();
            state.completed_units += 1;
            broadcastState(state);
            return;
          }

          const epDir = path.join(projectDir, "episodes", item.episode_id);
          const scriptPath = resolveEpisodeFile(epDir, item.episode_id, "script");
          if (!fs.existsSync(scriptPath)) {
            item.prompts_status = "FAILED";
            item.error = `缺少本集剧本文件 ${path.basename(scriptPath)}`;
            item.updated_at = new Date().toISOString();
            state.completed_units += 1;
            broadcastState(state);
            return;
          }

          if (state.skip_existing) {
            const row = db
              .prepare(
                "SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN status = 'BLOCKED' THEN 1 ELSE 0 END), 0) as blocked FROM draw_groups WHERE ep_uid = ?",
              )
              .get(item.ep_uid) as { total: number; blocked: number };
            if (row && row.total > 0 && row.blocked === 0) {
              item.prompts_status = "SKIPPED";
              item.groups_count = row.total;
              item.blocked_count = 0;
              item.updated_at = new Date().toISOString();
              state.completed_units += 1;
              broadcastState(state);
              return;
            }
          }

          item.prompts_status = "RUNNING";
          item.error = undefined;
          item.updated_at = new Date().toISOString();
          broadcastState(state);

          try {
            db.prepare("UPDATE episodes SET capacity_override = ? WHERE ep_uid = ?").run(
              state.capacity,
              item.ep_uid,
            );
            const res = await runPrompts(db, {
              epUid: item.ep_uid,
              capacity: state.capacity,
              providerId: params.providerId,
              extraInstruction: params.extraInstruction,
              jobId: params.jobId,
            });
            const row = db
              .prepare(
                "SELECT COALESCE(SUM(CASE WHEN status = 'BLOCKED' THEN 1 ELSE 0 END), 0) as blocked FROM draw_groups WHERE ep_uid = ?",
              )
              .get(item.ep_uid) as { blocked: number };
            item.prompts_status = "DONE";
            item.groups_count = res.groupsCount;
            item.blocked_count = row?.blocked ?? 0;
          } catch (err) {
            item.prompts_status = "FAILED";
            item.error = err instanceof Error ? err.message : String(err);
          }
          item.updated_at = new Date().toISOString();
          state.completed_units += 1;
          broadcastState(state);
        });
      }
    } finally {
      const finishedAt = new Date().toISOString();
      for (const item of state.items) {
        if (state.cancel_requested) {
          if (item.storyboard_status === "PENDING") item.storyboard_status = "CANCELLED";
          if (item.prompts_status === "PENDING") item.prompts_status = "CANCELLED";
        }
      }
      const anyFailed = state.items.some(
        (i) => i.storyboard_status === "FAILED" || i.prompts_status === "FAILED",
      );
      state.current_stage = "DONE";
      state.finished_at = finishedAt;
      state.status = state.cancel_requested
        ? "CANCELLED"
        : anyFailed
          ? "PARTIAL_FAILED"
          : "COMPLETED";

      if (params.jobId && deps.onFinishJob) {
        const jobOk = state.status === "COMPLETED";
        const errMsg = state.cancel_requested
          ? "批量任务已取消"
          : anyFailed
            ? "部分集数批量生成失败"
            : undefined;
        deps.onFinishJob(params.jobId, jobOk, errMsg);
      }
      broadcastState(state);
      sseHub.broadcast("episodes:updated", { project_code: params.projectCode });
    }
    return cloneState(state);
  })();

  return { state: cloneState(state), done };
}
