import { createCreativeItem } from "../orchestrator/asset-manager.js";
import { smartAutoRoughCut } from "../orchestrator/auto-editor.js";
import type { StudioDb } from "../orchestrator/db.js";
import { packageEpisodeDelivery } from "../orchestrator/delivery-service.js";
import { sseHub } from "../orchestrator/sse.js";
import type {
  CreativeBlueprint,
  DrawGroupRow,
  EpisodeRow,
  GroupBinding,
  ProjectRow,
  RoleCastingEntry,
} from "../orchestrator/types.js";
import {
  autoPrecastEpisodeRoles,
  compileManualCreativeBrief,
  compileStoryboardToPrompts,
  generateMissingCastingAssets,
  generateShotMissingAsset,
  ideateFromScript,
  isChineseLanguage,
  remixEpisodeFromTemplate,
  saveBlueprintAndGroups,
  stripEpisodePromptGlosses,
} from "./creative-planner.js";
import { runDrawForGroup, syncEpisodeTakesFromCanvas } from "./dreamina-worker.js";

export type AutopilotStopStage =
  | "storyboard"
  | "prompts"
  | "canvas_draft"
  | "video_submitted"
  | "delivered";

export type AutopilotSourceMode = "existing_episodes" | "script_episodes" | "manual_briefs" | "template_remix";

export interface StartAutopilotParams {
  projectCode: string;
  source: AutopilotSourceMode;
  epUids?: string[];
  episodeNums?: number[];
  manualBriefs?: Array<{ title: string; briefText: string; categoryId?: string }>;
  templateUid?: string;
  rewriteLevel?: "slot_swap" | "ai_remix";
  slotMapping?: Record<string, string>;
  categoryId?: string;
  dialogueLanguage?: string;
  targetTotalSeconds?: number;
  defaultBeatSeconds?: number;
  maxCreatives?: number;
  generateMissingAssets?: boolean;
  stripGlossesBeforeCanvas?: boolean;
  stopAt?: AutopilotStopStage;
  maxTotalCredits?: number;
  concurrency?: number;
  providerId?: string;
  extraInstruction?: string;
  dryRun?: boolean;
}

export interface AutopilotItemState {
  ep_uid: string;
  episode_id: string;
  title: string;
  status:
    | "PENDING"
    | "RUNNING"
    | "PAUSED_AT_CHECKPOINT"
    | "AWAITING_APPROVAL"
    | "DONE"
    | "FAILED"
    | "CANCELLED";
  reached_stage: AutopilotStopStage | "init";
  stage_detail: string;
  estimated_credits: number;
  error?: string;
  updated_at: string;
}

export interface AutopilotRunState {
  run_id: string;
  project_code: string;
  source: AutopilotSourceMode;
  stop_at: AutopilotStopStage;
  status:
    | "RUNNING"
    | "PAUSED_AT_CHECKPOINT"
    | "AWAITING_APPROVAL"
    | "COMPLETED"
    | "FAILED"
    | "CANCELLED";
  max_total_credits: number;
  spent_credits_est: number;
  total_items: number;
  completed_items: number;
  failed_items: number;
  cancel_requested: boolean;
  started_at: string;
  finished_at: string | null;
  params_snapshot: Omit<StartAutopilotParams, "manualBriefs"> & { manualBriefCount?: number };
  items: AutopilotItemState[];
}

const STAGE_ORDER: AutopilotStopStage[] = [
  "storyboard",
  "prompts",
  "canvas_draft",
  "video_submitted",
  "delivered",
];

function stageIndex(stage: AutopilotStopStage | "init"): number {
  if (stage === "init") return -1;
  return STAGE_ORDER.indexOf(stage);
}

interface AutopilotDbStore {
  hydrated: boolean;
  runById: Map<string, AutopilotRunState>;
  runsByProject: Map<string, string[]>;
  runDbParamsById: Map<string, StartAutopilotParams>;
}

const storesByDb = new WeakMap<StudioDb, AutopilotDbStore>();
const runOwnerDb = new Map<string, StudioDb>();
let lastActiveDb: StudioDb | null = null;

function getDbStore(db: StudioDb): AutopilotDbStore {
  let store = storesByDb.get(db);
  if (!store) {
    store = {
      hydrated: false,
      runById: new Map(),
      runsByProject: new Map(),
      runDbParamsById: new Map(),
    };
    storesByDb.set(db, store);
  }
  return store;
}

function cloneRun(state: AutopilotRunState): AutopilotRunState {
  return {
    ...state,
    params_snapshot: { ...state.params_snapshot },
    items: state.items.map((i) => ({ ...i })),
  };
}

function persistRun(db: StudioDb, state: AutopilotRunState, params?: StartAutopilotParams): void {
  const store = getDbStore(db);
  const effectiveParams = params || store.runDbParamsById.get(state.run_id) || {
    ...state.params_snapshot,
    projectCode: state.project_code,
    source: state.source,
  };
  try {
    db.prepare(
      `INSERT INTO autopilot_runs (run_id, project_code, status, state_json, params_json, started_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(run_id) DO UPDATE SET
         status = excluded.status,
         state_json = excluded.state_json,
         params_json = excluded.params_json,
         updated_at = CURRENT_TIMESTAMP`,
    ).run(
      state.run_id,
      state.project_code,
      state.status,
      JSON.stringify(state),
      JSON.stringify(effectiveParams),
      state.started_at,
    );
  } catch {
    // Tolerate synthetic mock DBs without autopilot_runs table
  }
}

export function hydrateAutopilotRunsFromDb(db: StudioDb): number {
  const store = getDbStore(db);
  if (store.hydrated) return store.runById.size;
  store.hydrated = true;
  lastActiveDb = db;

  let rows: Array<{ run_id: string; project_code: string; state_json: string; params_json: string }> = [];
  try {
    rows = db
      .prepare(
        "SELECT run_id, project_code, state_json, params_json FROM autopilot_runs ORDER BY started_at DESC LIMIT 50",
      )
      .all() as Array<{ run_id: string; project_code: string; state_json: string; params_json: string }>;
  } catch {
    return 0;
  }

  // Insert oldest first so runsByProject keeps chronological push order (latest = end of array)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (store.runById.has(row.run_id)) continue;
    try {
      const state = JSON.parse(row.state_json) as AutopilotRunState;
      const params = JSON.parse(row.params_json) as StartAutopilotParams;
      let changed = false;
      if (state.status === "RUNNING") {
        changed = true;
        state.status = "PAUSED_AT_CHECKPOINT";
        state.finished_at = state.finished_at || new Date().toISOString();
        for (const item of state.items) {
          if (item.status === "RUNNING" || item.status === "PENDING") {
            item.status = "PAUSED_AT_CHECKPOINT";
            item.stage_detail = "服务重启后已暂停，可点击审批继续";
            item.updated_at = new Date().toISOString();
          }
        }
      }
      store.runById.set(state.run_id, state);
      store.runDbParamsById.set(state.run_id, params);
      runOwnerDb.set(state.run_id, db);
      const list = store.runsByProject.get(state.project_code) || [];
      if (!list.includes(state.run_id)) list.push(state.run_id);
      store.runsByProject.set(state.project_code, list);
      if (changed) {
        persistRun(db, state, params);
      }
    } catch {
      // skip corrupt row
    }
  }
  return store.runById.size;
}

function broadcastRun(db: StudioDb, state: AutopilotRunState, params?: StartAutopilotParams): void {
  persistRun(db, state, params);
  sseHub.broadcast("autopilot:updated", cloneRun(state));
}

function parseBpSafe(raw?: string | null): CreativeBlueprint | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CreativeBlueprint;
  } catch {
    return null;
  }
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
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

export function getAutopilotRun(runId: string, db?: StudioDb): AutopilotRunState | null {
  const ownerDb = db || runOwnerDb.get(runId) || lastActiveDb;
  if (!ownerDb) return null;
  hydrateAutopilotRunsFromDb(ownerDb);
  const found = getDbStore(ownerDb).runById.get(runId);
  return found ? cloneRun(found) : null;
}

export function listAutopilotRuns(
  projectCode?: string,
  db?: StudioDb,
): {
  active: AutopilotRunState | null;
  latest: AutopilotRunState | null;
  runs: AutopilotRunState[];
} {
  const ownerDb = db || lastActiveDb;
  if (!ownerDb) {
    return { active: null, latest: null, runs: [] };
  }
  hydrateAutopilotRunsFromDb(ownerDb);
  const store = getDbStore(ownerDb);
  const ids = projectCode
    ? store.runsByProject.get(projectCode) || []
    : [...store.runById.keys()];
  const runs: AutopilotRunState[] = [];
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const r = store.runById.get(ids[i]);
    if (r) runs.push(cloneRun(r));
  }
  return {
    active: runs.find((r) => r.status === "RUNNING") || null,
    latest: runs[0] || null,
    runs,
  };
}

export function cancelAutopilotRun(runId: string, db?: StudioDb): AutopilotRunState {
  const ownerDb = db || runOwnerDb.get(runId) || lastActiveDb;
  if (!ownerDb) throw new Error(`未找到 Autopilot 任务 ${runId}`);
  hydrateAutopilotRunsFromDb(ownerDb);
  const state = getDbStore(ownerDb).runById.get(runId);
  if (!state) throw new Error(`未找到 Autopilot 任务 ${runId}`);
  state.cancel_requested = true;
  broadcastRun(ownerDb, state);
  return cloneRun(state);
}

async function prepareTargetEpisodes(
  db: StudioDb,
  proj: ProjectRow,
  params: StartAutopilotParams,
): Promise<EpisodeRow[]> {
  if (params.source === "existing_episodes") {
    const all = db
      .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
      .all(proj.project_code) as EpisodeRow[];
    const filtered =
      params.epUids && params.epUids.length > 0
        ? all.filter((e) => params.epUids!.includes(e.ep_uid))
        : all;
    const cap = params.maxCreatives && params.maxCreatives > 0 ? params.maxCreatives : filtered.length;
    return filtered.slice(0, cap);
  }

  if (params.source === "manual_briefs") {
    const briefs = (params.manualBriefs || []).filter((b) => Boolean(b?.title?.trim() && b?.briefText?.trim()));
    if (briefs.length === 0) {
      throw new Error("manual_briefs 模式至少需要提供 1 条包含 title 和 briefText 的创意方案");
    }
    const cap = params.maxCreatives && params.maxCreatives > 0 ? params.maxCreatives : briefs.length;
    const created: EpisodeRow[] = [];
    for (const brief of briefs.slice(0, cap)) {
      const ep = createCreativeItem(db, proj.project_code, {
        title: brief.title.trim(),
        category_id: brief.categoryId || params.categoryId || proj.default_category || "drama_promo",
        source_type: "MANUAL_BRIEF",
        brief_text: brief.briefText.trim(),
        blueprint: {
          category_id: brief.categoryId || params.categoryId || proj.default_category || "drama_promo",
          source_type: "MANUAL_BRIEF",
          title: brief.title.trim(),
          hook: "",
          style_dna: "",
          dialogue_language: params.dialogueLanguage || "中文",
          target_total_seconds: params.targetTotalSeconds || 30,
          brief_text: brief.briefText.trim(),
          beats: [],
        },
      });
      created.push(ep);
    }
    return created;
  }

  if (params.source === "template_remix") {
    const templateUid = params.templateUid?.trim();
    if (!templateUid) {
      throw new Error("template_remix 模式至少需要提供 templateUid");
    }
    const selectedEpNums = Array.isArray(params.episodeNums)
      ? [...new Set(params.episodeNums.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b)
      : [];
    const cap =
      params.maxCreatives && params.maxCreatives > 0
        ? params.maxCreatives
        : Math.max(1, selectedEpNums.length || 1);
    const created: EpisodeRow[] = [];

    if (selectedEpNums.length > 1 && cap > 1) {
      for (const epNum of selectedEpNums.slice(0, cap)) {
        const remixed = await remixEpisodeFromTemplate(db, {
          projectCode: proj.project_code,
          templateUid,
          mode: params.rewriteLevel || "ai_remix",
          slotMapping: params.slotMapping,
          scriptEpisodeNums: [epNum],
          customBrief: params.extraInstruction,
          title: undefined,
          dialogueLanguage: params.dialogueLanguage,
          storyboardOnly: true,
          dryRun: params.dryRun,
          providerId: params.providerId,
        });
        created.push(remixed.episode);
      }
      return created;
    }

    const total = Math.min(5, Math.max(1, cap));
    for (let i = 0; i < total; i += 1) {
      const remixed = await remixEpisodeFromTemplate(db, {
        projectCode: proj.project_code,
        templateUid,
        mode: params.rewriteLevel || "ai_remix",
        slotMapping: params.slotMapping,
        scriptEpisodeNums: selectedEpNums,
        customBrief: params.extraInstruction,
        title: total > 1 ? `模板二创 · 变体 ${i + 1}` : undefined,
        dialogueLanguage: params.dialogueLanguage,
        storyboardOnly: true,
        dryRun: params.dryRun,
        providerId: params.providerId,
      });
      created.push(remixed.episode);
    }
    return created;
  }

  // script_episodes: pick an anchor creative to run ideation on selected episodes, then materialize N new creative items
  const selectedEpNums = Array.isArray(params.episodeNums)
    ? [...new Set(params.episodeNums.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b)
    : [];
  const existingAnchor = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC LIMIT 1")
    .get(proj.project_code) as EpisodeRow | undefined;
  const anchorEp =
    existingAnchor ||
    createCreativeItem(db, proj.project_code, {
      title: `剧本发散工作台${selectedEpNums.length > 0 ? `_第${selectedEpNums.join(",")}集` : ""}`,
      category_id: params.categoryId || proj.default_category || "drama_promo",
      source_type: "SCRIPT_EXTEND",
    });

  const ideated = await ideateFromScript(db, {
    epUid: anchorEp.ep_uid,
    selectedEpisodeNums: selectedEpNums.length > 0 ? selectedEpNums : undefined,
    categoryId: params.categoryId || proj.default_category || "drama_promo",
    dialogueLanguage: params.dialogueLanguage,
    providerId: params.providerId,
    dryRun: params.dryRun,
  });

  const maxTake = Math.max(1, Math.min(50, params.maxCreatives || ideated.addedProposals.length || 4));
  const chosenProposals = ideated.addedProposals.slice(0, maxTake);
  const refreshedAnchor = db
    .prepare("SELECT * FROM episodes WHERE ep_uid = ?")
    .get(anchorEp.ep_uid) as EpisodeRow | undefined;
  const anchorBp = parseBpSafe(refreshedAnchor?.blueprint_json);

  const created: EpisodeRow[] = [];
  for (const proposal of chosenProposals) {
    const outlineText = proposal.outline_beats
      .map((ob, idx) => `${idx + 1}. [${ob.seconds}s] ${ob.title}: ${ob.desc}`)
      .join("\n");
    const combinedBrief = [
      `【衍生方向】${proposal.angle_label}：${proposal.title}`,
      `【前3秒Hook】${proposal.hook}`,
      `【故事与创意方案】${proposal.pitch}`,
      outlineText ? `【参考节拍骨架】\n${outlineText}` : "",
      selectedEpNums.length > 0 ? `【来源分集】第 ${selectedEpNums.join("、")} 集` : "",
      anchorBp?.script_source_text ? `【原剧本上下文】\n${anchorBp.script_source_text.slice(0, 4000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const ep = createCreativeItem(db, proj.project_code, {
      title: proposal.title,
      category_id: params.categoryId || proj.default_category || "drama_promo",
      source_type: "SCRIPT_EXTEND",
      brief_text: combinedBrief,
      blueprint: {
        category_id: params.categoryId || proj.default_category || "drama_promo",
        source_type: "SCRIPT_EXTEND",
        title: proposal.title,
        hook: proposal.hook,
        style_dna: "",
        dialogue_language: params.dialogueLanguage || proposal.dialogue_language || "中文",
        target_total_seconds: params.targetTotalSeconds || proposal.target_seconds || 30,
        brief_text: combinedBrief,
        selected_episode_nums: selectedEpNums.length > 0 ? selectedEpNums : undefined,
        script_source_text: anchorBp?.script_source_text,
        proposals: [proposal],
        beats: [],
      },
    });
    created.push(ep);
  }
  return created;
}

async function processSingleItem(
  db: StudioDb,
  proj: ProjectRow,
  state: AutopilotRunState,
  item: AutopilotItemState,
  params: StartAutopilotParams,
): Promise<void> {
  if (state.cancel_requested) {
    item.status = "CANCELLED";
    item.stage_detail = "任务已取消";
    item.updated_at = new Date().toISOString();
    broadcastRun(db, state);
    return;
  }

  const targetStopIdx = stageIndex(state.stop_at);
  item.status = "RUNNING";
  item.error = undefined;
  item.updated_at = new Date().toISOString();
  broadcastRun(db, state);

  const loadEp = (): EpisodeRow => {
    const row = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(item.ep_uid) as EpisodeRow | undefined;
    if (!row) throw new Error(`未找到创意单 ${item.ep_uid}`);
    return row;
  };
  const loadGroups = (): DrawGroupRow[] =>
    db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(item.ep_uid) as DrawGroupRow[];

  // STAGE 1: storyboard + role casting + missing scene/casting assets
  if (stageIndex(item.reached_stage) < stageIndex("storyboard")) {
    let ep = loadEp();
    let bp = parseBpSafe(ep.blueprint_json);
    let groups = loadGroups();

    if (groups.length === 0) {
      item.stage_detail = "① 生成分镜脚本...";
      broadcastRun(db, state);

      if (params.dryRun) {
        const beatSec = Math.max(25, Math.min(30, params.defaultBeatSeconds || 25));
        const lang = params.dialogueLanguage || bp?.dialogue_language || "中文";
        const isForeign = Boolean(lang) && !isChineseLanguage(lang) && lang !== "无对白";
        const sampleLine =
          lang === "无对白"
            ? ""
            : isForeign
              ? "“Stop pushing her!”〔译：别推她！〕"
              : "“站住，别碰她！”";
        const briefDesc = (bp?.brief_text || ep.title || "镜头核心冲突推进").trim();
        saveBlueprintAndGroups(
          db,
          ep.ep_uid,
          {
            category_id: ep.category_id || proj.default_category || "drama_promo",
            source_type: ep.source_type === "DRAMA_EPISODE" ? "MANUAL_BRIEF" : ep.source_type,
            title: ep.title || ep.episode_id,
            hook: bp?.hook || "前3秒高能冲突开场",
            style_dna: bp?.style_dna || "9:16竖屏短剧质感，强光影对比",
            dialogue_language: lang,
            target_total_seconds: params.targetTotalSeconds || 25,
            brief_text: briefDesc,
            beats: [
              {
                gid: "G1",
                seconds: beatSec,
                title: ep.title || "高能开场",
                visual_desc: `${briefDesc}，主角与配角在镜头前景形成强烈对峙。`,
                camera_move: "中近景稳推",
                audio_narration: sampleLine,
                keyframe_prompt: "",
                video_prompt: "",
                bound_asset_tags: [],
                recommended_video_mode: "multimodal_ref",
              },
            ],
          },
          { storyboardOnly: true },
        );
      } else {
        const briefText = (bp?.brief_text || ep.title || ep.episode_id).trim();
        await compileManualCreativeBrief(db, {
          epUid: ep.ep_uid,
          briefText,
          categoryId: ep.category_id || params.categoryId,
          targetTotalSeconds: params.targetTotalSeconds || bp?.target_total_seconds || 30,
          defaultBeatSeconds: params.defaultBeatSeconds || 25,
          storyboardOnly: true,
          dialogueLanguage: params.dialogueLanguage || bp?.dialogue_language,
          providerId: params.providerId,
          extraInstruction: params.extraInstruction,
        });
      }
    }

    ep = loadEp();
    bp = parseBpSafe(ep.blueprint_json);
    groups = loadGroups();

    if (!bp?.role_casting || bp.role_casting.length === 0) {
      item.stage_detail = "① AI 识别角色与预选资产...";
      broadcastRun(db, state);
      await autoPrecastEpisodeRoles(db, {
        epUid: ep.ep_uid,
        applyToGroups: true,
        allowCrossDramaFallback: true,
        providerId: params.providerId,
        dryRun: params.dryRun,
      });
      ep = loadEp();
      bp = parseBpSafe(ep.blueprint_json);
      groups = loadGroups();
    }

    if (params.generateMissingAssets !== false) {
      const casting = (bp?.role_casting || []) as RoleCastingEntry[];
      if (casting.some((rc) => !rc.asset_uid)) {
        item.stage_detail = "① 补齐缺失角色参考图...";
        broadcastRun(db, state);
        await generateMissingCastingAssets(db, {
          epUid: ep.ep_uid,
          dryRun: params.dryRun,
        });
      }

      groups = loadGroups();
      for (const g of groups) {
        let bindings: GroupBinding[] = [];
        try {
          bindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
        } catch {
          bindings = [];
        }
        const boundTags = bindings.map((b) => (b.tag || "").replace(/^@+/, "")).filter(Boolean);
        let hasSceneOrStaging = bindings.some((b) => /场景|站位|首帧/.test(b.tag || b.name || ""));
        if (!hasSceneOrStaging && boundTags.length > 0) {
          const placeholders = boundTags.map(() => "?").join(",");
          const sceneRow = db
            .prepare(
              `SELECT 1 FROM assets WHERE project_code = ? AND category = 'scene'
               AND REPLACE(tag_name, '@', '') IN (${placeholders}) LIMIT 1`,
            )
            .get(proj.project_code, ...boundTags);
          hasSceneOrStaging = Boolean(sceneRow);
        }
        if (!hasSceneOrStaging) {
          item.stage_detail = `① 为 ${g.gid} 生成缺失场景参考图...`;
          broadcastRun(db, state);
          await generateShotMissingAsset(db, {
            epUid: ep.ep_uid,
            gid: g.gid,
            kind: "scene",
            dryRun: params.dryRun,
          });
        }
      }
    }

    item.reached_stage = "storyboard";
    item.updated_at = new Date().toISOString();
    if (targetStopIdx <= stageIndex("storyboard")) {
      item.status = "PAUSED_AT_CHECKPOINT";
      item.stage_detail = "已完成分镜与素材补齐，停在人工审校卡点";
      broadcastRun(db, state);
      return;
    }
  }

  if (state.cancel_requested) {
    item.status = "CANCELLED";
    item.stage_detail = "任务已取消";
    item.updated_at = new Date().toISOString();
    broadcastRun(db, state);
    return;
  }

  // STAGE 2: Seedance prompts compilation
  if (stageIndex(item.reached_stage) < stageIndex("prompts")) {
    const groups = loadGroups();
    const ep = loadEp();
    const bp = parseBpSafe(ep.blueprint_json);
    const needPrompts = groups.length > 0 && groups.some((g) => !g.prompt_text?.trim());
    if (needPrompts) {
      item.stage_detail = "② 编译《cn.34》Seedance 提示词...";
      broadcastRun(db, state);
      await compileStoryboardToPrompts(db, {
        epUid: ep.ep_uid,
        dialogueLanguage: params.dialogueLanguage || bp?.dialogue_language,
        providerId: params.providerId,
        extraInstruction: params.extraInstruction,
        dryRun: params.dryRun,
      });
    }
    item.reached_stage = "prompts";
    item.updated_at = new Date().toISOString();
    if (targetStopIdx <= stageIndex("prompts")) {
      item.status = "PAUSED_AT_CHECKPOINT";
      item.stage_detail = "已完成 Seedance 提示词编译，停在卡点";
      broadcastRun(db, state);
      return;
    }
  }

  if (state.cancel_requested) {
    item.status = "CANCELLED";
    item.stage_detail = "任务已取消";
    item.updated_at = new Date().toISOString();
    broadcastRun(db, state);
    return;
  }

  // STAGE 3: Push free draft nodes to single shared canvas
  if (stageIndex(item.reached_stage) < stageIndex("canvas_draft")) {
    if (params.stripGlossesBeforeCanvas) {
      stripEpisodePromptGlosses(db, item.ep_uid);
    }
    const groups = loadGroups();
    item.stage_detail = `③ 推送 ${groups.length} 镜草稿节点到共享画布...`;
    broadcastRun(db, state);

    if (!params.dryRun) {
      for (const g of groups) {
        await runDrawForGroup(db, g.group_uid, { stageOnly: true, skipPostStageVerify: true });
      }
    }
    item.reached_stage = "canvas_draft";
    item.updated_at = new Date().toISOString();
    if (targetStopIdx <= stageIndex("canvas_draft")) {
      item.status = "PAUSED_AT_CHECKPOINT";
      item.stage_detail = "已推送共享画布草稿（零扣费），等待审批启动生视频";
      broadcastRun(db, state);
      return;
    }
  }

  if (state.cancel_requested) {
    item.status = "CANCELLED";
    item.stage_detail = "任务已取消";
    item.updated_at = new Date().toISOString();
    broadcastRun(db, state);
    return;
  }

  // STAGE 4: Budget-guarded paid Dreamina video submission
  if (stageIndex(item.reached_stage) < stageIndex("video_submitted")) {
    const groups = loadGroups();
    const estCredits = Math.max(1, groups.length) * Math.max(50, proj.credit_ceiling_per_take || 100);
    // Synchronous budget reservation prevents overspend across concurrent workers
    if (state.spent_credits_est + estCredits > state.max_total_credits) {
      item.status = "AWAITING_APPROVAL";
      item.estimated_credits = estCredits;
      item.stage_detail = `触发预算上限熔断（已预估 ${state.spent_credits_est}/${state.max_total_credits} 积分，本单需 ${estCredits}），等待审批提高预算后继续`;
      item.updated_at = new Date().toISOString();
      broadcastRun(db, state);
      return;
    }
    state.spent_credits_est += estCredits;
    item.estimated_credits = estCredits;
    item.stage_detail = `④ 启动即梦视频生成（预计消耗 ≤ ${estCredits} 积分）...`;
    broadcastRun(db, state);

    if (!params.dryRun) {
      for (const g of groups) {
        await runDrawForGroup(db, g.group_uid, { stageOnly: false });
      }
    }
    item.reached_stage = "video_submitted";
    item.updated_at = new Date().toISOString();
    if (targetStopIdx <= stageIndex("video_submitted")) {
      item.status = "DONE";
      item.stage_detail = "已提交即梦视频生成（后台轮询将自动下载并设为主用 V1）";
      broadcastRun(db, state);
      return;
    }
  }

  // STAGE 5: Sync + smart rough cut + delivery package
  if (stageIndex(item.reached_stage) < stageIndex("delivered")) {
    item.stage_detail = "⑤ 同步成片、智能粗剪并打包交付...";
    broadcastRun(db, state);
    if (!params.dryRun) {
      await syncEpisodeTakesFromCanvas(db, item.ep_uid);
      await smartAutoRoughCut(db, item.ep_uid, { autoSelectBestTake: true, generateSrt: true });
      await packageEpisodeDelivery(db, item.ep_uid);
    }
    item.reached_stage = "delivered";
  }

  item.status = "DONE";
  item.stage_detail = params.dryRun ? "全链路演练完成 (dryRun)" : "已完成成片同步、粗剪与交付打包";
  item.updated_at = new Date().toISOString();
  broadcastRun(db, state);
}

function finalizeRunStatus(db: StudioDb, state: AutopilotRunState): void {
  state.completed_items = state.items.filter(
    (i) => i.status === "DONE" || i.status === "PAUSED_AT_CHECKPOINT",
  ).length;
  state.failed_items = state.items.filter((i) => i.status === "FAILED").length;

  const hasAwaiting = state.items.some((i) => i.status === "AWAITING_APPROVAL");
  const hasPaused = state.items.some((i) => i.status === "PAUSED_AT_CHECKPOINT");

  if (state.cancel_requested) {
    state.status = "CANCELLED";
  } else if (hasAwaiting) {
    state.status = "AWAITING_APPROVAL";
  } else if (hasPaused) {
    state.status = "PAUSED_AT_CHECKPOINT";
  } else if (state.failed_items > 0 && state.completed_items === 0) {
    state.status = "FAILED";
  } else {
    state.status = "COMPLETED";
  }
  state.finished_at = new Date().toISOString();
  broadcastRun(db, state);
}

async function executeRunItems(
  db: StudioDb,
  proj: ProjectRow,
  state: AutopilotRunState,
  params: StartAutopilotParams,
  targetItems: AutopilotItemState[],
): Promise<AutopilotRunState> {
  const concurrency = Math.min(3, Math.max(1, Math.round(params.concurrency || 2)));
  await runPool(targetItems, concurrency, async (item) => {
    try {
      await processSingleItem(db, proj, state, item, params);
    } catch (err) {
      item.status = "FAILED";
      item.error = err instanceof Error ? err.message : String(err);
      item.stage_detail = `失败: ${item.error}`;
      item.updated_at = new Date().toISOString();
      broadcastRun(db, state);
    }
  });
  finalizeRunStatus(db, state);
  return cloneRun(state);
}

export function startAutopilotRun(
  db: StudioDb,
  params: StartAutopilotParams,
  deps?: { waitForCompletion?: boolean },
): AutopilotRunState | Promise<AutopilotRunState> {
  hydrateAutopilotRunsFromDb(db);
  const store = getDbStore(db);

  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(params.projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${params.projectCode}`);

  const existingActive = listAutopilotRuns(params.projectCode, db).active;
  if (existingActive) {
    throw new Error(`项目 ${params.projectCode} 已有运行中的 Autopilot 任务 (${existingActive.run_id})`);
  }

  const runId = `AUTO_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const stopAt: AutopilotStopStage = params.stopAt || "canvas_draft";
  const maxTotalCredits =
    typeof params.maxTotalCredits === "number" && Number.isFinite(params.maxTotalCredits)
      ? Math.max(0, Math.round(params.maxTotalCredits))
      : 1500;

  const startWork = async (): Promise<AutopilotRunState> => {
    const episodes = await prepareTargetEpisodes(db, proj, params);
    if (episodes.length === 0) {
      throw new Error("没有找到可处理的创意单或剧集内容");
    }

    const items: AutopilotItemState[] = episodes.map((ep) => ({
      ep_uid: ep.ep_uid,
      episode_id: ep.episode_id,
      title: ep.title || ep.episode_id,
      status: "PENDING",
      reached_stage: "init",
      stage_detail: "已入队等待执行",
      estimated_credits: 0,
      updated_at: new Date().toISOString(),
    }));

    const { manualBriefs, ...restSnapshot } = params;
    const state: AutopilotRunState = {
      run_id: runId,
      project_code: proj.project_code,
      source: params.source,
      stop_at: stopAt,
      status: "RUNNING",
      max_total_credits: maxTotalCredits,
      spent_credits_est: 0,
      total_items: items.length,
      completed_items: 0,
      failed_items: 0,
      cancel_requested: false,
      started_at: new Date().toISOString(),
      finished_at: null,
      params_snapshot: {
        ...restSnapshot,
        ...(manualBriefs ? { manualBriefCount: manualBriefs.length } : {}),
      },
      items,
    };

    store.runById.set(runId, state);
    store.runDbParamsById.set(runId, params);
    runOwnerDb.set(runId, db);
    const list = store.runsByProject.get(proj.project_code) || [];
    list.push(runId);
    store.runsByProject.set(proj.project_code, list);
    broadcastRun(db, state, params);

    return executeRunItems(db, proj, state, params, items);
  };

  if (deps?.waitForCompletion) {
    return startWork();
  }

  // Register lightweight placeholder state immediately so synchronous HTTP response has run_id
  const { manualBriefs, ...restSnapshot } = params;
  const placeholder: AutopilotRunState = {
    run_id: runId,
    project_code: proj.project_code,
    source: params.source,
    stop_at: stopAt,
    status: "RUNNING",
    max_total_credits: maxTotalCredits,
    spent_credits_est: 0,
    total_items: 0,
    completed_items: 0,
    failed_items: 0,
    cancel_requested: false,
    started_at: new Date().toISOString(),
    finished_at: null,
    params_snapshot: {
      ...restSnapshot,
      ...(manualBriefs ? { manualBriefCount: manualBriefs.length } : {}),
    },
    items: [],
  };
  store.runById.set(runId, placeholder);
  store.runDbParamsById.set(runId, params);
  runOwnerDb.set(runId, db);
  const hist = store.runsByProject.get(proj.project_code) || [];
  hist.push(runId);
  store.runsByProject.set(proj.project_code, hist);
  broadcastRun(db, placeholder, params);

  void (async () => {
    try {
      const episodes = await prepareTargetEpisodes(db, proj, params);
      if (episodes.length === 0) {
        throw new Error("没有找到可处理的创意单或剧集内容");
      }
      placeholder.items = episodes.map((ep) => ({
        ep_uid: ep.ep_uid,
        episode_id: ep.episode_id,
        title: ep.title || ep.episode_id,
        status: "PENDING",
        reached_stage: "init",
        stage_detail: "已入队等待执行",
        estimated_credits: 0,
        updated_at: new Date().toISOString(),
      }));
      placeholder.total_items = placeholder.items.length;
      broadcastRun(db, placeholder, params);
      await executeRunItems(db, proj, placeholder, params, placeholder.items);
    } catch (err) {
      placeholder.status = "FAILED";
      placeholder.finished_at = new Date().toISOString();
      placeholder.items = [
        {
          ep_uid: "",
          episode_id: "-",
          title: "准备批量任务失败",
          status: "FAILED",
          reached_stage: "init",
          stage_detail: err instanceof Error ? err.message : String(err),
          estimated_credits: 0,
          error: err instanceof Error ? err.message : String(err),
          updated_at: new Date().toISOString(),
        },
      ];
      placeholder.failed_items = 1;
      broadcastRun(db, placeholder, params);
    }
  })();

  return cloneRun(placeholder);
}

export function resumeAutopilotRun(
  db: StudioDb,
  runId: string,
  opts: { nextStopAt?: AutopilotStopStage; maxTotalCredits?: number; dryRun?: boolean } = {},
  deps?: { waitForCompletion?: boolean },
): AutopilotRunState | Promise<AutopilotRunState> {
  hydrateAutopilotRunsFromDb(db);
  const store = getDbStore(db);
  const state = store.runById.get(runId);
  if (!state) throw new Error(`未找到 Autopilot 任务 ${runId}`);
  if (state.status === "RUNNING") {
    throw new Error(`Autopilot 任务 ${runId} 正在运行中，请勿重复恢复`);
  }
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(state.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${state.project_code}`);

  const baseParams = store.runDbParamsById.get(runId) || {
    ...state.params_snapshot,
    projectCode: state.project_code,
    source: state.source,
  };
  const nextParams: StartAutopilotParams = {
    ...baseParams,
    ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
  };
  store.runDbParamsById.set(runId, nextParams);

  if (opts.nextStopAt) {
    state.stop_at = opts.nextStopAt;
  } else {
    const curIdx = stageIndex(state.stop_at);
    if (state.status === "PAUSED_AT_CHECKPOINT" && curIdx >= 0 && curIdx < STAGE_ORDER.length - 1) {
      state.stop_at = STAGE_ORDER[curIdx + 1];
    }
  }
  if (typeof opts.maxTotalCredits === "number" && Number.isFinite(opts.maxTotalCredits)) {
    state.max_total_credits = Math.max(0, Math.round(opts.maxTotalCredits));
  }

  state.cancel_requested = false;
  state.status = "RUNNING";
  state.finished_at = null;

  const targetStopIdx = stageIndex(state.stop_at);
  const runnableItems = state.items.filter(
    (i) =>
      i.status === "PAUSED_AT_CHECKPOINT" ||
      i.status === "AWAITING_APPROVAL" ||
      i.status === "PENDING" ||
      (i.status === "DONE" && stageIndex(i.reached_stage) < targetStopIdx),
  );
  if (runnableItems.length === 0) {
    finalizeRunStatus(db, state);
    return deps?.waitForCompletion ? Promise.resolve(cloneRun(state)) : cloneRun(state);
  }
  for (const item of runnableItems) {
    item.status = "PENDING";
    item.updated_at = new Date().toISOString();
  }
  broadcastRun(db, state, nextParams);

  const work = executeRunItems(db, proj, state, nextParams, runnableItems);
  if (deps?.waitForCompletion) return work;
  void work.catch(() => {});
  return cloneRun(state);
}
