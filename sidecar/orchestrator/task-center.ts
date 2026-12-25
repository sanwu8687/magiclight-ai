import { cancelAutopilotRun, listAutopilotRuns } from "../workers/autopilot-runner.js";
import { cancelCreativeBatchRun, listAllCreativeBatches } from "../workers/creative-batch-runner.js";
import { cancelEngineDeployJob, listEngineDeployJobs } from "../workers/engine-deployer.js";
import type { StudioDb } from "./db.js";
import { getEngineCenterOverview } from "./engine-center.js";
import { sseHub } from "./sse.js";
import type {
  EpisodeRow,
  JobRow,
  TaskActionItem,
  TaskCategory,
  TaskCenterItem,
  TaskCenterSnapshot,
  TaskEffectiveStatus,
} from "./types.js";

export type TaskQueueGroup = "llm" | "vision" | "image" | "dreamina" | "media" | "system";

interface TaskTypeMeta {
  category: TaskCategory;
  categoryLabel: string;
  defaultTitle: string;
  queueGroup: TaskQueueGroup;
  defaultTab: number | null;
}

const CATEGORY_LABELS: Record<TaskCategory, string> = {
  CREATIVE_PLAN: "创意策划",
  VIDEO_ANALYSIS: "视频反推",
  STORYBOARD_PROMPT: "分镜与提示词",
  ASSET_IMAGE: "资产与生图",
  DREAMINA_RENDER: "即梦与成片",
  MODEL_ENV: "模型与环境",
  PIPELINE_SYSTEM: "批量与系统",
};

const TASK_TYPE_META: Record<string, TaskTypeMeta> = {
  SCRIPT_IDEATE: {
    category: "CREATIVE_PLAN",
    categoryLabel: CATEGORY_LABELS.CREATIVE_PLAN,
    defaultTitle: "AI 剧本发散创意提案",
    queueGroup: "llm",
    defaultTab: 2,
  },
  PROPOSAL_EXPAND: {
    category: "CREATIVE_PLAN",
    categoryLabel: CATEGORY_LABELS.CREATIVE_PLAN,
    defaultTitle: "展开提案为分镜脚本",
    queueGroup: "llm",
    defaultTab: 3,
  },
  TEMPLATE_REMIX: {
    category: "CREATIVE_PLAN",
    categoryLabel: CATEGORY_LABELS.CREATIVE_PLAN,
    defaultTitle: "爆款模板二创生成",
    queueGroup: "llm",
    defaultTab: 3,
  },
  CREATIVE_COMPILE: {
    category: "CREATIVE_PLAN",
    categoryLabel: CATEGORY_LABELS.CREATIVE_PLAN,
    defaultTitle: "AI 编译手动创意方案",
    queueGroup: "llm",
    defaultTab: 3,
  },
  VIDEO_SEGMENT: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "本机视频预处理（拉片 + ASR + 识图）",
    queueGroup: "media",
    defaultTab: 2,
  },
  VIDEO_RETRANSCRIBE: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "本机 Faster-Whisper 重新识别对白",
    queueGroup: "media",
    defaultTab: 2,
  },
  VIDEO_LOCAL_CAPTION: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "本机 Ollama 逐段视觉识图",
    queueGroup: "vision",
    defaultTab: 2,
  },
  VIDEO_ANALYZE: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "AI 反推参考视频分镜蓝图",
    queueGroup: "vision",
    defaultTab: 3,
  },
  VIDEO_GROUP_PREPROCESS: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "视频反推组：本机预处理（拉片+ASR+识图）",
    queueGroup: "vision",
    defaultTab: 2,
  },
  VIDEO_GROUP_RETRANSCRIBE: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "视频反推组：本机重新识别语音",
    queueGroup: "media",
    defaultTab: 2,
  },
  VIDEO_GROUP_RECAPTION: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "视频反推组：本机 Ollama 逐段识图",
    queueGroup: "vision",
    defaultTab: 2,
  },
  VIDEO_GROUP_ANALYZE: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "视频反推组：AI 反推分镜脚本",
    queueGroup: "llm",
    defaultTab: 2,
  },
  BLUEPRINT_REMIX: {
    category: "VIDEO_ANALYSIS",
    categoryLabel: CATEGORY_LABELS.VIDEO_ANALYSIS,
    defaultTitle: "按二创强度改写反推蓝图",
    queueGroup: "llm",
    defaultTab: 3,
  },
  AUTO_CAST_ROLES: {
    category: "STORYBOARD_PROMPT",
    categoryLabel: CATEGORY_LABELS.STORYBOARD_PROMPT,
    defaultTitle: "AI 自动识别角色并预选参考资产",
    queueGroup: "llm",
    defaultTab: 3,
  },
  CAST_GENERATE_ASSETS: {
    category: "ASSET_IMAGE",
    categoryLabel: CATEGORY_LABELS.ASSET_IMAGE,
    defaultTitle: "批量补齐缺失角色/场景参考图",
    queueGroup: "image",
    defaultTab: 3,
  },
  SHOT_GENERATE_ASSET: {
    category: "ASSET_IMAGE",
    categoryLabel: CATEGORY_LABELS.ASSET_IMAGE,
    defaultTitle: "单镜缺图/首帧站位图一键生图",
    queueGroup: "image",
    defaultTab: 3,
  },
  COMPILE_PROMPTS: {
    category: "STORYBOARD_PROMPT",
    categoryLabel: CATEGORY_LABELS.STORYBOARD_PROMPT,
    defaultTitle: "AI 精修编译 Seedance 提示词",
    queueGroup: "llm",
    defaultTab: 3,
  },
  ASSET_REMIX: {
    category: "ASSET_IMAGE",
    categoryLabel: CATEGORY_LABELS.ASSET_IMAGE,
    defaultTitle: "AI 定妆照 / 资产二创生成",
    queueGroup: "image",
    defaultTab: 1,
  },
  BATCH_AI_REPAIR: {
    category: "STORYBOARD_PROMPT",
    categoryLabel: CATEGORY_LABELS.STORYBOARD_PROMPT,
    defaultTitle: "批量 AI 修复阻塞分镜",
    queueGroup: "llm",
    defaultTab: 3,
  },
  DREAMINA_STAGE_BATCH: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "推送分镜草稿到即梦画布",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_STAGE_ALL: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "全项目一键推送即梦画布草稿",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_DRAW: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "提交即梦 CLI 视频生成抽卡",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_DRAW_DRYRUN: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "即梦抽卡预演 (Dry-Run)",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_DRY_RUN: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "即梦抽卡预演 (Dry-Run)",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_STAGE: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "推送分镜草稿到即梦画布",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_DRAW_EXTRA: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "单镜追加抽卡",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DREAMINA_MATRIX_PUSH: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "换资产矩阵裂变批量推送/抽卡",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  SYNC_CANVAS_TAKES: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "拉取即梦远端已完成成片到本地",
    queueGroup: "dreamina",
    defaultTab: 4,
  },
  DELIVERY_PACKAGE: {
    category: "DREAMINA_RENDER",
    categoryLabel: CATEGORY_LABELS.DREAMINA_RENDER,
    defaultTitle: "粗剪合成并导出交付成片包",
    queueGroup: "media",
    defaultTab: 5,
  },
  ENGINE_DEPLOY: {
    category: "MODEL_ENV",
    categoryLabel: CATEGORY_LABELS.MODEL_ENV,
    defaultTitle: "本地 AI 模型镜像部署",
    queueGroup: "system",
    defaultTab: null,
  },
  AUTOPILOT_RUN: {
    category: "PIPELINE_SYSTEM",
    categoryLabel: CATEGORY_LABELS.PIPELINE_SYSTEM,
    defaultTitle: "AI 全自动批量流水线 (Autopilot)",
    queueGroup: "system",
    defaultTab: 3,
  },
  CREATIVE_BATCH: {
    category: "PIPELINE_SYSTEM",
    categoryLabel: CATEGORY_LABELS.PIPELINE_SYSTEM,
    defaultTitle: "多视频并发反推批处理",
    queueGroup: "system",
    defaultTab: 2,
  },
};

export function resolveTaskMeta(type: string): TaskTypeMeta {
  return (
    TASK_TYPE_META[type] || {
      category: "PIPELINE_SYSTEM",
      categoryLabel: CATEGORY_LABELS.PIPELINE_SYSTEM,
      defaultTitle: type || "后台任务",
      queueGroup: "system",
      defaultTab: null,
    }
  );
}

export interface CreateTrackedJobOpts {
  type: string;
  epUid?: string | null;
  groupUid?: string | null;
  projectCode?: string | null;
  title?: string;
  stageDetail?: string;
  targetTab?: number | null;
  status?: "QUEUED" | "RUNNING";
  progressPct?: number;
}

function resolveEpisodeContext(
  db: StudioDb,
  epUid?: string | null,
  explicitProjectCode?: string | null,
): { projectCode: string | null; epUid: string | null; episodeId: string | null; epTitle: string | null } {
  const cleanEp = (epUid || "").trim();
  if (cleanEp) {
    const ep = db
      .prepare("SELECT ep_uid, project_code, episode_id, title FROM episodes WHERE ep_uid = ?")
      .get(cleanEp) as Pick<EpisodeRow, "ep_uid" | "project_code" | "episode_id" | "title"> | undefined;
    if (ep) {
      return {
        projectCode: explicitProjectCode || ep.project_code,
        epUid: ep.ep_uid,
        episodeId: ep.episode_id,
        epTitle: ep.title || ep.episode_id,
      };
    }
    // Sometimes route passes projectCode in epUid slot (e.g. projects/:code routes)
    const proj = db
      .prepare("SELECT project_code FROM projects WHERE project_code = ?")
      .get(cleanEp) as { project_code: string } | undefined;
    if (proj) {
      return {
        projectCode: explicitProjectCode || proj.project_code,
        epUid: null,
        episodeId: null,
        epTitle: null,
      };
    }
  }
  return {
    projectCode: explicitProjectCode || null,
    epUid: cleanEp || null,
    episodeId: null,
    epTitle: null,
  };
}

function parseLogsSafe(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-80);
}

export function mapJobRowToTaskItem(db: StudioDb, row: JobRow): TaskCenterItem {
  const meta = resolveTaskMeta(row.type);
  const category = (row.category || meta.category) as TaskCategory;
  const ctx = resolveEpisodeContext(db, row.ep_uid, row.project_code);
  const isCancelled = Boolean(row.cancel_requested) && row.status === "FAILED";
  const effectiveStatus: TaskEffectiveStatus = isCancelled ? "CANCELLED" : row.status;

  return {
    task_id: row.job_id,
    source: "job",
    type: row.type,
    category,
    category_label: CATEGORY_LABELS[category] || meta.categoryLabel,
    title: row.title?.trim() || meta.defaultTitle,
    project_code: row.project_code || ctx.projectCode,
    ep_uid: ctx.epUid || row.ep_uid,
    episode_id: ctx.episodeId,
    group_uid: row.group_uid,
    status: row.status,
    effective_status: effectiveStatus,
    progress_pct:
      row.status === "SUCCEEDED"
        ? 100
        : typeof row.progress_pct === "number"
          ? row.progress_pct
          : row.status === "RUNNING"
            ? 25
            : 0,
    stage_detail:
      row.stage_detail?.trim() ||
      (isCancelled
        ? "已取消"
        : row.status === "SUCCEEDED"
          ? "已完成"
          : row.status === "FAILED"
            ? row.error || "执行失败"
            : row.status === "QUEUED"
              ? "排队等待调度..."
              : "执行中..."),
    target_tab: row.target_tab ?? meta.defaultTab,
    can_cancel: row.status === "QUEUED" || row.status === "RUNNING",
    cancel_requested: Boolean(row.cancel_requested),
    error: isCancelled ? null : row.error,
    logs: parseLogsSafe(row.log_text),
    result_summary: row.result_json || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at || null,
  };
}

function broadcastTaskUpdate(db: StudioDb, jobId: string): void {
  const row = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow | undefined;
  if (!row) return;
  const task = mapJobRowToTaskItem(db, row);
  sseHub.broadcast("job:updated", {
    job_id: row.job_id,
    type: row.type,
    ep_uid: task.ep_uid,
    project_code: task.project_code,
    status: row.status,
    effective_status: task.effective_status,
    error: row.error,
    task,
  });
}

export function createTrackedJob(db: StudioDb, opts: CreateTrackedJobOpts): string {
  const jobId = `JOB_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const meta = resolveTaskMeta(opts.type);
  const ctx = resolveEpisodeContext(db, opts.epUid, opts.projectCode);
  const status = opts.status || "RUNNING";
  const prefix = ctx.episodeId ? `[${ctx.episodeId}] ` : "";
  const title = (opts.title?.trim() || `${prefix}${meta.defaultTitle}`).trim();
  const stageDetail = opts.stageDetail?.trim() || (status === "QUEUED" ? "排队等待调度..." : "正在执行...");
  const pct = typeof opts.progressPct === "number" ? opts.progressPct : status === "RUNNING" ? 15 : 0;

  db.prepare(
    `INSERT INTO jobs (
      job_id, type, ep_uid, group_uid, status,
      category, title, project_code, progress_pct, stage_detail, target_tab
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    jobId,
    opts.type,
    ctx.epUid,
    opts.groupUid || null,
    status,
    meta.category,
    title,
    ctx.projectCode,
    pct,
    stageDetail,
    opts.targetTab !== undefined ? opts.targetTab : meta.defaultTab,
  );

  broadcastTaskUpdate(db, jobId);
  return jobId;
}

export function updateTrackedJobProgress(
  db: StudioDb,
  jobId: string,
  patch: {
    status?: "QUEUED" | "RUNNING";
    progressPct?: number;
    stageDetail?: string;
    appendLog?: string;
  },
): void {
  const row = db.prepare("SELECT log_text FROM jobs WHERE job_id = ?").get(jobId) as { log_text?: string } | undefined;
  if (!row) return;
  const sets: string[] = ["updated_at = CURRENT_TIMESTAMP"];
  const vals: unknown[] = [];

  if (patch.status) {
    sets.push("status = ?");
    vals.push(patch.status);
  }
  if (typeof patch.progressPct === "number") {
    sets.push("progress_pct = ?");
    vals.push(Math.max(0, Math.min(99, Math.round(patch.progressPct))));
  }
  if (patch.stageDetail !== undefined) {
    sets.push("stage_detail = ?");
    vals.push(patch.stageDetail.slice(0, 260));
  }
  if (patch.appendLog?.trim()) {
    const existing = parseLogsSafe(row.log_text);
    existing.push(patch.appendLog.trim());
    sets.push("log_text = ?");
    vals.push(existing.slice(-80).join("\n"));
  }
  vals.push(jobId);

  db.prepare(`UPDATE jobs SET ${sets.join(", ")} WHERE job_id = ?`).run(...vals);
  broadcastTaskUpdate(db, jobId);
}

export function finishTrackedJob(
  db: StudioDb,
  jobId: string,
  ok: boolean,
  opts?: {
    error?: string;
    cancelled?: boolean;
    stageDetail?: string;
    resultSummary?: string;
    targetTab?: number | null;
  },
): void {
  const nowIso = new Date().toISOString();
  const isCancelled = Boolean(opts?.cancelled);
  const status = ok && !isCancelled ? "SUCCEEDED" : "FAILED";
  const stageDetail =
    opts?.stageDetail ||
    (isCancelled ? "已由用户取消" : ok ? "执行完成" : opts?.error || "执行失败");

  db.prepare(
    `UPDATE jobs
     SET status = ?,
         error = ?,
         progress_pct = ?,
         stage_detail = ?,
         cancel_requested = CASE WHEN ? = 1 THEN 1 ELSE cancel_requested END,
         result_json = COALESCE(?, result_json),
         target_tab = COALESCE(?, target_tab),
         finished_at = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE job_id = ?`,
  ).run(
    status,
    isCancelled ? null : opts?.error || null,
    ok && !isCancelled ? 100 : 0,
    stageDetail.slice(0, 260),
    isCancelled ? 1 : 0,
    opts?.resultSummary ?? null,
    opts?.targetTab ?? null,
    nowIso,
    jobId,
  );

  broadcastTaskUpdate(db, jobId);
}

export function recoverInterruptedJobs(db: StudioDb): number {
  const nowIso = new Date().toISOString();
  const res = db
    .prepare(
      `UPDATE jobs
       SET status = 'FAILED',
           stage_detail = '服务重启导致后台任务中断，请重新发起',
           error = COALESCE(error, '服务重启中断'),
           finished_at = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('QUEUED', 'RUNNING')`,
    )
    .run(nowIso);
  return Number(res.changes || 0);
}

// ==================== Bounded Per-Queue Async Background Execution ====================

interface QueuedTaskEntry {
  db: StudioDb;
  jobId: string;
  queueGroup: TaskQueueGroup;
  opts: CreateTrackedJobOpts & {
    refreshEvents?: Array<"episodes" | "assets" | "prompts" | "templates" | "storyboard" | "delivery" | "video-library">;
  };
  runner: (ctx: { jobId: string; isCancelled: () => boolean }) => Promise<unknown>;
}

const QUEUE_CONCURRENCY: Record<TaskQueueGroup, number> = {
  llm: 2,
  vision: 1,
  image: 2,
  dreamina: 2,
  media: 2,
  system: 2,
};

const pendingQueues = new Map<TaskQueueGroup, QueuedTaskEntry[]>();
const activeCounts = new Map<TaskQueueGroup, number>();

function pumpQueue(group: TaskQueueGroup): void {
  const limit = QUEUE_CONCURRENCY[group] || 2;
  const q = pendingQueues.get(group);
  if (!q || q.length === 0) return;

  while ((activeCounts.get(group) || 0) < limit && q.length > 0) {
    const next = q.shift()!;
    const row = next.db
      .prepare("SELECT status, cancel_requested, project_code, ep_uid FROM jobs WHERE job_id = ?")
      .get(next.jobId) as
      | { status: string; cancel_requested: number; project_code: string | null; ep_uid: string | null }
      | undefined;

    if (!row || row.cancel_requested) {
      if (row) {
        finishTrackedJob(next.db, next.jobId, false, { cancelled: true, stageDetail: "排队阶段已取消" });
      }
      continue;
    }

    activeCounts.set(group, (activeCounts.get(group) || 0) + 1);
    updateTrackedJobProgress(next.db, next.jobId, {
      status: "RUNNING",
      progressPct: 18,
      stageDetail: next.opts.stageDetail || "正在执行中...",
    });

    const isCancelled = () => {
      try {
        const cur = next.db
          .prepare("SELECT cancel_requested FROM jobs WHERE job_id = ?")
          .get(next.jobId) as { cancel_requested: number } | undefined;
        return Boolean(cur?.cancel_requested);
      } catch {
        return false;
      }
    };

    void Promise.resolve()
      .then(() => next.runner({ jobId: next.jobId, isCancelled }))
      .then((result) => {
        if (isCancelled()) {
          finishTrackedJob(next.db, next.jobId, false, { cancelled: true, stageDetail: "任务已取消" });
          return;
        }
        const meta = resolveTaskMeta(next.opts.type);
        let summaryStr: string | undefined;
        if (result && typeof result === "object") {
          try {
            const r = result as Record<string, unknown>;
            if (Array.isArray(r.proposals)) summaryStr = `已生成 ${r.proposals.length} 组创意提案`;
            else if (Array.isArray(r.groups)) summaryStr = `已更新 ${r.groups.length} 组镜头`;
            else if (typeof r.succeededGroups === "number") summaryStr = `已成功提交 ${r.succeededGroups} 组`;
            else if (typeof r.syncedCount === "number") summaryStr = `已同步 ${r.syncedCount} 条远端视频`;
          } catch {
            summaryStr = undefined;
          }
        }
        finishTrackedJob(next.db, next.jobId, true, {
          stageDetail: summaryStr || "执行完成",
          resultSummary: summaryStr,
          targetTab: next.opts.targetTab !== undefined ? next.opts.targetTab : meta.defaultTab,
        });

        const epUid = row.ep_uid || next.opts.epUid || undefined;
        const projCode = row.project_code || next.opts.projectCode || undefined;
        for (const ev of next.opts.refreshEvents || ["episodes"]) {
          if (ev === "episodes") sseHub.broadcast("episodes:updated", { project_code: projCode, ep_uid: epUid });
          else if (ev === "assets") sseHub.broadcast("asset:updated", { project_code: projCode });
          else if (ev === "prompts") sseHub.broadcast("prompts:updated", { project_code: projCode, ep_uid: epUid });
          else if (ev === "templates") sseHub.broadcast("templates:updated", {});
          else if (ev === "storyboard") sseHub.broadcast("storyboard:updated", { ep_uid: epUid });
          else if (ev === "delivery") sseHub.broadcast("delivery:packaged", { ep_uid: epUid });
          else if (ev === "video-library") sseHub.broadcast("video-library:updated", { project_code: projCode });
        }
      })
      .catch((err) => {
        if (isCancelled()) {
          finishTrackedJob(next.db, next.jobId, false, { cancelled: true, stageDetail: "任务已取消" });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          finishTrackedJob(next.db, next.jobId, false, { error: msg, stageDetail: msg });
        }
      })
      .finally(() => {
        activeCounts.set(group, Math.max(0, (activeCounts.get(group) || 1) - 1));
        pumpQueue(group);
      });
  }
}

export function enqueueBackgroundTask(
  db: StudioDb,
  opts: CreateTrackedJobOpts & {
    queueGroup?: TaskQueueGroup;
    refreshEvents?: Array<"episodes" | "assets" | "prompts" | "templates" | "storyboard" | "delivery" | "video-library">;
  },
  runner: (ctx: { jobId: string; isCancelled: () => boolean }) => Promise<unknown>,
): { ok: true; async: true; jobId: string; task: TaskCenterItem } {
  const meta = resolveTaskMeta(opts.type);
  const queueGroup = opts.queueGroup || meta.queueGroup;
  const jobId = createTrackedJob(db, {
    ...opts,
    status: "QUEUED",
    progressPct: 0,
    stageDetail: "已进入后台队列，等待执行...",
  });
  const row = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as JobRow;
  const task = mapJobRowToTaskItem(db, row);

  const q = pendingQueues.get(queueGroup) || [];
  q.push({ db, jobId, queueGroup, opts, runner });
  pendingQueues.set(queueGroup, q);

  setImmediate(() => pumpQueue(queueGroup));
  return { ok: true, async: true, jobId, task };
}

// ==================== Live Progress & Cache Invalidation Hooks ====================

let actionItemsCache: { at: number; items: TaskActionItem[] } | null = null;

export function invalidateTaskActionCache(): void {
  actionItemsCache = null;
}

export function bindJobProgressListener(db: StudioDb): () => void {
  const lastWriteAt = new Map<string, number>();

  return sseHub.onBroadcast((type, payload) => {
    const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;

    if (type === "engines:updated" || type === "engine-deploy:updated") {
      invalidateTaskActionCache();
    }

    if (type !== "job:progress" && type !== "llm:stream") return;

    const jobId = typeof p.job_id === "string" ? p.job_id : "";
    const epUid = typeof p.ep_uid === "string" ? p.ep_uid : "";
    const stage = typeof p.stage === "string" ? p.stage : "";
    if (!stage) return;

    let targetJobId = jobId;
    if (!targetJobId && epUid) {
      const running = db
        .prepare("SELECT job_id FROM jobs WHERE ep_uid = ? AND status = 'RUNNING' ORDER BY created_at DESC LIMIT 1")
        .get(epUid) as { job_id: string } | undefined;
      targetJobId = running?.job_id || "";
    }
    if (!targetJobId) return;

    const now = Date.now();
    const prevAt = lastWriteAt.get(targetJobId) || 0;
    if (type === "llm:stream" && now - prevAt < 900) return;
    lastWriteAt.set(targetJobId, now);

    const chars = typeof p.totalChars === "number" ? p.totalChars : null;
    const detail = chars !== null ? `${stage}（已接收 ${chars} 字）` : stage;
    const pct =
      typeof p.progress_pct === "number"
        ? p.progress_pct
        : chars !== null
          ? Math.min(88, 25 + Math.floor(chars / 80))
          : undefined;

    try {
      db.prepare(
        `UPDATE jobs
         SET stage_detail = ?,
             progress_pct = COALESCE(?, progress_pct),
             updated_at = CURRENT_TIMESTAMP
         WHERE job_id = ? AND status = 'RUNNING'`,
      ).run(detail.slice(0, 260), pct ?? null, targetJobId);
      broadcastTaskUpdate(db, targetJobId);
    } catch {
      // ignore if db closed
    }
  });
}

// ==================== Cancel & Clear ====================

export function cancelTrackedTask(db: StudioDb, taskId: string): { ok: true; task_id: string } {
  if (taskId.startsWith("deploy_")) {
    cancelEngineDeployJob(taskId);
    return { ok: true, task_id: taskId };
  }
  if (taskId.startsWith("AUTO_")) {
    cancelAutopilotRun(taskId, db);
    return { ok: true, task_id: taskId };
  }
  if (taskId.startsWith("CBATCH_")) {
    cancelCreativeBatchRun(taskId);
    return { ok: true, task_id: taskId };
  }

  const row = db.prepare("SELECT * FROM jobs WHERE job_id = ?").get(taskId) as JobRow | undefined;
  if (!row) throw new Error(`未找到任务 ${taskId}`);

  if (row.status === "QUEUED") {
    finishTrackedJob(db, taskId, false, { cancelled: true, stageDetail: "已从队列中取消" });
  } else if (row.status === "RUNNING") {
    db.prepare(
      "UPDATE jobs SET cancel_requested = 1, stage_detail = '正在取消...', updated_at = CURRENT_TIMESTAMP WHERE job_id = ?",
    ).run(taskId);
    broadcastTaskUpdate(db, taskId);
  }
  return { ok: true, task_id: taskId };
}

export function clearCompletedTasks(db: StudioDb, projectCode?: string): { ok: true; deleted: number } {
  const res = projectCode
    ? db
        .prepare("DELETE FROM jobs WHERE status IN ('SUCCEEDED', 'FAILED') AND project_code = ?")
        .run(projectCode)
    : db.prepare("DELETE FROM jobs WHERE status IN ('SUCCEEDED', 'FAILED')").run();
  sseHub.broadcast("job:updated", { cleared: true });
  return { ok: true, deleted: Number(res.changes || 0) };
}

// ==================== Unified Snapshot & Model Action Items ====================

async function computeTaskActionItems(db: StudioDb): Promise<TaskActionItem[]> {
  if (actionItemsCache && Date.now() - actionItemsCache.at < 12_000) {
    return actionItemsCache.items;
  }

  const overview = await getEngineCenterOverview(db);
  const deployJobs = listEngineDeployJobs();
  const runningDeploys = new Set(deployJobs.filter((j) => j.status === "RUNNING").map((j) => j.engine_id));

  const items: TaskActionItem[] = [];

  // 1. Required LLM missing or unavailable
  const activeLlm = overview.active_by_type.llm;
  const anyLlmAvail = overview.engines.some((e) => e.engine_type === "llm" && e.detected_available);
  if (!anyLlmAvail || (activeLlm && !activeLlm.detected_available)) {
    items.push({
      action_id: "action_llm_missing",
      category: "MODEL_ENV",
      severity: !anyLlmAvail ? "error" : "warning",
      title: !anyLlmAvail
        ? "未就绪：尚无可用的文本大模型 (LLM)"
        : `当前激活文本模型不可用：${activeLlm?.name}`,
      description: !anyLlmAvail
        ? "AI 发散创意、拆解分镜与生成提示词需要至少 1 个在线 LLM（如本机 Codex CLI 或 DeepSeek/方舟 API Key）。"
        : `诊断：${activeLlm?.detected_reason || "请检查本机 CLI 登录或 API Key 配置"}`,
      action_type: "open_engines",
      action_label: "前往 AI 引擎中心配置",
      engine_id: activeLlm?.id,
      engine_type: "llm",
      dismissible: anyLlmAvail,
    });
  }

  // 2. Runtime Dreamina CLI missing
  const rtDreamina = overview.engines.find((e) => e.id === "rt_dreamina_canvas_cli");
  if (rtDreamina && !rtDreamina.detected_available) {
    items.push({
      action_id: "action_dreamina_cli",
      category: "MODEL_ENV",
      severity: "warning",
      title: "待配置：即梦 Dreamina-Canvas CLI 运行时",
      description: "提交视频生成与多节点画布抽卡需本机安装并登录 dreamina-canvas CLI。",
      action_type: "open_engines",
      action_label: "前往引擎中心查看",
      engine_id: rtDreamina.id,
      engine_type: "runtime",
      dismissible: true,
    });
  }

  // 3. Active Ark image engine missing API key
  const activeImg = overview.active_by_type.image;
  if (activeImg?.id === "img_volcengine_ark_seedream" && !activeImg.has_api_key) {
    items.push({
      action_id: "action_ark_image_key",
      category: "MODEL_ENV",
      severity: "warning",
      title: "待配置密钥：火山方舟 Seedream 4.5 生图 API",
      description: "当前生图引擎已激活为火山方舟 Seedream，请填写 ARK_API_KEY 后即可高速出图。",
      action_type: "open_engines",
      action_label: "配置 API Key",
      engine_id: activeImg.id,
      engine_type: "image",
      dismissible: false,
    });
  }

  // 4. Optional local VLM model deployable (hide if deploy already running or already installed)
  const vlm3b = overview.engines.find((e) => e.id === "vlm_ollama_qwen25vl_3b");
  const vlm7b = overview.engines.find((e) => e.id === "vlm_ollama_qwen25vl_7b");
  const anyLocalVlmReady = Boolean(vlm3b?.detected_available || vlm7b?.detected_available);
  if (!anyLocalVlmReady) {
    const prefer7b = Boolean(overview.hardware.vram_total_mb && overview.hardware.vram_total_mb >= 7500);
    const targetVlm = prefer7b && vlm7b ? vlm7b : vlm3b;
    if (targetVlm && !runningDeploys.has(targetVlm.id)) {
      items.push({
        action_id: "action_vlm_deploy",
        category: "MODEL_ENV",
        severity: "info",
        title: `可安装本地视觉模型：${targetVlm.model_name}`,
        description: overview.hardware.ollama_installed
          ? "本地 Ollama 已就绪，通过国内 ModelScope 镜像一键部署后可免费看图拉片。"
          : "安装本机 Ollama 后可零成本离线反推参考视频（也可使用已激活的云端/Codex VLM）。",
        action_type: overview.hardware.ollama_installed ? "deploy_engine" : "open_engines",
        action_label: overview.hardware.ollama_installed ? "一键镜像部署" : "查看安装与部署",
        engine_id: targetVlm.id,
        engine_type: "vlm",
        dismissible: true,
      });
    }
  }

  // 5. Optional Faster-Whisper local ASR deployable
  const asrLocal = overview.engines.find((e) => e.id === "asr_faster_whisper_local");
  if (asrLocal && !asrLocal.detected_available && !runningDeploys.has(asrLocal.id)) {
    items.push({
      action_id: "action_asr_deploy",
      category: "MODEL_ENV",
      severity: "info",
      title: "可安装本地语音识别：Faster-Whisper (small)",
      description: "通过清华源与 hf-mirror 一键安装，实现离线高精度音轨转写与镜头对齐。",
      action_type: overview.hardware.python_available ? "deploy_engine" : "open_engines",
      action_label: overview.hardware.python_available ? "一键镜像安装" : "检查 Python 环境",
      engine_id: asrLocal.id,
      engine_type: "asr",
      dismissible: true,
    });
  }

  actionItemsCache = { at: Date.now(), items };
  return items;
}

export async function getTaskCenterSnapshot(
  db: StudioDb,
  opts?: { projectCode?: string; includeActions?: boolean },
): Promise<TaskCenterSnapshot> {
  const filterProj = opts?.projectCode?.trim() || "";
  const jobRows = filterProj
    ? (db
        .prepare("SELECT * FROM jobs WHERE project_code = ? OR project_code IS NULL ORDER BY created_at DESC LIMIT 60")
        .all(filterProj) as JobRow[])
    : (db.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 60").all() as JobRow[]);

  const tasks: TaskCenterItem[] = jobRows.map((r) => mapJobRowToTaskItem(db, r));

  // Merge Engine Deploy background jobs
  for (const d of listEngineDeployJobs()) {
    const mappedStatus: TaskCenterItem["status"] =
      d.status === "SUCCEEDED" ? "SUCCEEDED" : d.status === "RUNNING" ? "RUNNING" : "FAILED";
    const effectiveStatus: TaskEffectiveStatus = d.status === "CANCELLED" ? "CANCELLED" : mappedStatus;
    tasks.push({
      task_id: d.job_id,
      source: "engine_deploy",
      type: "ENGINE_DEPLOY",
      category: "MODEL_ENV",
      category_label: CATEGORY_LABELS.MODEL_ENV,
      title: `模型部署：${d.title} (${d.mirror === "cn" ? "国内镜像" : "官方源"})`,
      project_code: null,
      ep_uid: null,
      episode_id: null,
      group_uid: null,
      status: mappedStatus,
      effective_status: effectiveStatus,
      progress_pct: d.progress_pct,
      stage_detail: d.stage_detail,
      target_tab: null,
      can_cancel: d.status === "RUNNING",
      cancel_requested: d.status === "CANCELLED",
      error: d.error,
      logs: d.logs.slice(-40),
      result_summary: d.status === "SUCCEEDED" ? "模型部署完成并已刷新" : null,
      created_at: d.started_at,
      updated_at: d.finished_at || d.started_at,
      finished_at: d.finished_at,
    });
  }

  // Merge Autopilot runs (latest 15)
  const autoList = listAutopilotRuns(filterProj || undefined, db).runs.slice(0, 15);
  for (const a of autoList) {
    const mappedStatus: TaskCenterItem["status"] =
      a.status === "RUNNING"
        ? "RUNNING"
        : a.status === "COMPLETED" || a.status === "PAUSED_AT_CHECKPOINT" || a.status === "AWAITING_APPROVAL"
          ? "SUCCEEDED"
          : "FAILED";
    const effectiveStatus: TaskEffectiveStatus =
      a.status === "CANCELLED" ? "CANCELLED" : mappedStatus;
    const pct =
      a.total_items > 0 ? Math.min(100, Math.round((a.completed_items / a.total_items) * 100)) : 0;
    const stageText =
      a.status === "RUNNING"
        ? `正在推进 ${a.completed_items}/${a.total_items} 条`
        : a.status === "PAUSED_AT_CHECKPOINT" || a.status === "AWAITING_APPROVAL"
          ? `已到达卡点 (${a.stop_at}) · 完成 ${a.completed_items}/${a.total_items}`
          : a.status === "COMPLETED"
            ? `全部 ${a.total_items} 条流水线完成`
            : a.status === "CANCELLED"
              ? "已取消"
              : `失败 ${a.failed_items} 条`;

    tasks.push({
      task_id: a.run_id,
      source: "autopilot",
      type: "AUTOPILOT_RUN",
      category: "PIPELINE_SYSTEM",
      category_label: CATEGORY_LABELS.PIPELINE_SYSTEM,
      title: `AI 自动驾驶流水线 (${a.source}) · ${a.total_items} 条`,
      project_code: a.project_code,
      ep_uid: null,
      episode_id: null,
      group_uid: null,
      status: mappedStatus,
      effective_status: effectiveStatus,
      progress_pct: pct,
      stage_detail: stageText,
      target_tab: null,
      can_cancel: a.status === "RUNNING",
      cancel_requested: Boolean(a.cancel_requested),
      error: a.failed_items > 0 && a.status === "FAILED" ? `${a.failed_items} 条子任务失败` : null,
      logs: [],
      result_summary: `${a.completed_items}/${a.total_items}`,
      created_at: a.started_at,
      updated_at: a.finished_at || a.started_at,
      finished_at: a.finished_at,
    });
  }

  // Merge active/recent Creative Batch runs
  for (const cb of listAllCreativeBatches().slice(0, 10)) {
    if (filterProj && cb.project_code !== filterProj) continue;
    const mappedStatus: TaskCenterItem["status"] =
      cb.status === "RUNNING"
        ? "RUNNING"
        : cb.status === "COMPLETED"
          ? "SUCCEEDED"
          : "FAILED";
    const effectiveStatus: TaskEffectiveStatus = cb.status === "CANCELLED" ? "CANCELLED" : mappedStatus;
    const pct =
      cb.total_items > 0 ? Math.min(100, Math.round((cb.completed_items / cb.total_items) * 100)) : 0;

    tasks.push({
      task_id: cb.batch_id,
      source: "creative_batch",
      type: "CREATIVE_BATCH",
      category: "PIPELINE_SYSTEM",
      category_label: CATEGORY_LABELS.PIPELINE_SYSTEM,
      title: `多视频批量反推 (${cb.mode}) · ${cb.completed_items}/${cb.total_items}`,
      project_code: cb.project_code,
      ep_uid: null,
      episode_id: null,
      group_uid: null,
      status: mappedStatus,
      effective_status: effectiveStatus,
      progress_pct: pct,
      stage_detail:
        cb.status === "RUNNING"
          ? `并发执行中 ${cb.completed_items}/${cb.total_items}`
          : cb.status === "COMPLETED"
            ? `全部 ${cb.total_items} 条处理完成`
            : cb.status,
      target_tab: 2,
      can_cancel: cb.status === "RUNNING",
      cancel_requested: cb.cancel_requested,
      error: cb.status === "PARTIAL_FAILED" ? "部分创意单处理失败，请在批量面板查看" : null,
      logs: [],
      result_summary: `${cb.completed_items}/${cb.total_items}`,
      created_at: cb.started_at,
      updated_at: cb.finished_at || cb.started_at,
      finished_at: cb.finished_at,
    });
  }

  // Sort: RUNNING -> QUEUED -> newest timestamp
  const rank = (s: TaskEffectiveStatus) => (s === "RUNNING" ? 0 : s === "QUEUED" ? 1 : 2);
  tasks.sort((a, b) => {
    const rDiff = rank(a.effective_status) - rank(b.effective_status);
    if (rDiff !== 0) return rDiff;
    return String(b.updated_at).localeCompare(String(a.updated_at));
  });

  const actionItems = opts?.includeActions === false ? [] : await computeTaskActionItems(db);

  const summary = {
    running: tasks.filter((t) => t.effective_status === "RUNNING").length,
    queued: tasks.filter((t) => t.effective_status === "QUEUED").length,
    succeeded: tasks.filter((t) => t.effective_status === "SUCCEEDED").length,
    failed: tasks.filter((t) => t.effective_status === "FAILED").length,
    cancelled: tasks.filter((t) => t.effective_status === "CANCELLED").length,
    pending_actions: actionItems.filter((a) => a.severity !== "info").length,
  };

  return {
    summary,
    tasks: tasks.slice(0, 80),
    action_items: actionItems,
  };
}
