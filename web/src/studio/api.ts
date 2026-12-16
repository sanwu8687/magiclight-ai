import type {
  AiEditAction,
  AiEditGoal,
  AiEditPlanResult,
  BatchAiRepairResult,
  BatchAutoFixResult,
  BatchFixMissingAssetResult,
  BatchFixUnboundTagResult,
  BatchMode,
  BatchRecheckResult,
  BatchReplaceTextResult,
  BatchRunState,
  BatchStatusResponse,
  CodexConfigInfo,
  CodexDirectorSessionState,
  CodexDirectorTurnResult,
  CodexSandboxMode,
  DeliveryPackageResult,
  DeliveryQcReport,
  DreaminaAccountStatus,
  EnvironmentDiagnosticsReport,
  EpisodeDetailResponse,
  LlmSnapshot,
  ProjectCanvasAuditReport,
  ProjectCanvasBatchInfo,
  ProjectIssuesReport,
  ProjectOutputsReport,
  ProjectStageAllState,
  ProjectTextPreview,
  SmartRoughCutResult,
  SplitPreviewItem,
  StudioAsset,
  StudioDrawGroup,
  StudioEpisode,
  StudioGlobalSettings,
  StudioJob,
  StudioProject,
  StudioTicket,
  StudioVideoTake,
} from "./types";

export const SIDECAR_BASE = "http://127.0.0.1:17890";

export function mediaStreamUrl(absPath: string | null | undefined): string | undefined {
  if (!absPath) return undefined;
  return `${SIDECAR_BASE}/api/media?path=${encodeURIComponent(absPath)}`;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${SIDECAR_BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await resp.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!resp.ok) {
    const serverErr =
      json !== null && typeof json === "object" && "error" in json
        ? String((json as { error: unknown }).error)
        : "";
    const errMsg = serverErr || text || `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return json as T;
}

export const studioApi = {
  health: () => req<{ ok: boolean; version: string }>("/api/health"),

  // LLM discovery
  getLlmProviders: () => req<LlmSnapshot>("/api/llm/providers"),
  refreshLlmProviders: () => req<LlmSnapshot>("/api/llm/providers/refresh", { method: "POST" }),
  selectLlmProvider: (body: {
    selectedId?: string;
    custom?: {
      id: string;
      label: string;
      kind: "openai_compatible" | "anthropic";
      baseUrl: string;
      apiKey: string;
      model: string;
    };
  }) => req<LlmSnapshot>("/api/llm/providers/select", { method: "POST", body: JSON.stringify(body) }),

  // Dreamina
  getDreaminaStatus: () => req<DreaminaAccountStatus>("/api/dreamina/status"),
  getDreaminaModels: (refresh = false) =>
    req<{ ok?: boolean; data?: { items?: Array<{ model: string; displayName?: string }> } }>(
      `/api/dreamina/models${refresh ? "?refresh=1" : ""}`,
    ),
  listDreaminaCanvases: () =>
    req<{
      ok: boolean;
      items: Array<{ projectId: string; name: string; webUrl: string; updatedAt?: number }>;
    }>("/api/dreamina/canvases"),

  // Projects
  listProjects: () => req<StudioProject[]>("/api/projects"),
  createProject: (body: {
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
  }) => req<StudioProject>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  mountProject: (path: string) =>
    req<StudioProject>("/api/projects/mount", { method: "POST", body: JSON.stringify({ path }) }),
  getProject: (code: string) =>
    req<{ project: StudioProject; episodes: StudioEpisode[]; global_assets: StudioAsset[] }>(
      `/api/projects/${encodeURIComponent(code)}`,
    ),

  // Scripts & Episodes
  splitScripts: (code: string, body: { text: string; pattern?: string; commit?: boolean }) =>
    req<{ preview: SplitPreviewItem[]; episodes?: StudioEpisode[] }>(
      `/api/projects/${encodeURIComponent(code)}/scripts/split`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  getEpisode: (epUid: string) =>
    req<EpisodeDetailResponse>(`/api/episodes/${encodeURIComponent(epUid)}`),
  saveEpisodeScript: (epUid: string, script_text: string) =>
    req<{ ok: boolean }>(`/api/episodes/${encodeURIComponent(epUid)}/script`, {
      method: "PUT",
      body: JSON.stringify({ script_text }),
    }),

  // Assets
  listGlobalAssets: (code: string) =>
    req<StudioAsset[]>(`/api/projects/${encodeURIComponent(code)}/assets`),
  linkAssetsDir: (code: string, dir_path: string) =>
    req<{
      externalDir: string;
      linkedGlobalCount: number;
      linkedEpisodeCount: number;
      episodesTouched: string[];
    }>(`/api/projects/${encodeURIComponent(code)}/assets/link-dir`, {
      method: "POST",
      body: JSON.stringify({ dir_path }),
    }),
  uploadAsset: (
    code: string,
    body: {
      episode_id?: string | null;
      category: "character" | "scene" | "prop" | "patch_anchor";
      tag_name?: string;
      script_alias?: string;
      voice_profile?: string;
      filename: string;
      base64Data: string;
    },
  ) =>
    req<{ asset: StudioAsset; affectedUnits: number }>(
      `/api/projects/${encodeURIComponent(code)}/assets`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateAsset: (
    assetUid: string,
    body: { script_alias?: string; voice_profile?: string; status?: "READY" | "MISSING" | "EXEMPT" },
  ) =>
    req<StudioAsset>(`/api/assets/${encodeURIComponent(assetUid)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  scanEpisodeAssets: (epUid: string) =>
    req<{ assets: StudioAsset[]; detectedNames: string[]; missingCount: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/assets/scan`,
      { method: "POST" },
    ),
  mapEpisodeAsset: (epUid: string, body: { global_asset_uid: string; script_alias?: string }) =>
    req<{ ok: boolean }>(`/api/episodes/${encodeURIComponent(epUid)}/assets/map`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  lockEpisodeAssets: (epUid: string) =>
    req<{ ok: boolean }>(`/api/episodes/${encodeURIComponent(epUid)}/assets/lock`, {
      method: "POST",
    }),
  lockAllProjectAssets: (code: string) =>
    req<{ locked: string[]; skipped: Array<{ episode_id: string; missing: number }>; total: number }>(
      `/api/projects/${encodeURIComponent(code)}/assets/lock-all`,
      { method: "POST" },
    ),

  // Prompts & Storyboard
  saveEpisodeStoryboard: (epUid: string, storyboard_text: string) =>
    req<{ ok: boolean; storyboardPath: string }>(`/api/episodes/${encodeURIComponent(epUid)}/storyboard`, {
      method: "PUT",
      body: JSON.stringify({ storyboard_text }),
    }),
  generateStoryboard: (
    epUid: string,
    body: { providerId?: string; extraInstruction?: string },
  ) =>
    req<{ ok: boolean; usedProviderId: string; storyboardPath: string; storyboardText: string }>(
      `/api/episodes/${encodeURIComponent(epUid)}/storyboard/generate`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  generatePrompts: (
    epUid: string,
    body: { capacity?: 15 | 30; providerId?: string; groupGid?: string; extraInstruction?: string },
  ) =>
    req<{ ok: boolean; usedProviderId: string; groupsCount: number; check: { errors: string[]; warnings: string[] } }>(
      `/api/episodes/${encodeURIComponent(epUid)}/prompts/generate`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  parseDraft: (epUid: string, draft_text: string, run_check = true) =>
    req<{ groupsCount: number; check?: { errors: string[]; warnings: string[] } }>(
      `/api/episodes/${encodeURIComponent(epUid)}/prompts/parse`,
      {
        method: "POST",
        body: JSON.stringify({ draft_text, run_check }),
      },
    ),
  updateGroup: (
    groupUid: string,
    body: { prompt_text?: string; model?: string; resolution?: string; target_takes?: number; seconds?: number },
  ) =>
    req<StudioDrawGroup>(`/api/groups/${encodeURIComponent(groupUid)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  retimeGroup: (groupUid: string, shotDurations: number[]) =>
    req<{
      ok: boolean;
      retimed: { totalSeconds: number };
      groupsCount: number;
    }>(`/api/groups/${encodeURIComponent(groupUid)}/retime`, {
      method: "POST",
      body: JSON.stringify({ shotDurations }),
    }),
  lockGroup: (groupUid: string, locked: boolean) =>
    req<StudioDrawGroup>(`/api/groups/${encodeURIComponent(groupUid)}/lock`, {
      method: "POST",
      body: JSON.stringify({ locked }),
    }),
  lockAllPrompts: (epUid: string) =>
    req<{ ok: boolean }>(`/api/episodes/${encodeURIComponent(epUid)}/prompts/lock-all`, {
      method: "POST",
    }),

  // Batch Storyboards & Prompts
  getBatchStatus: (code: string) =>
    req<BatchStatusResponse>(`/api/projects/${encodeURIComponent(code)}/batch/status`),
  startBatch: (
    code: string,
    body: {
      mode: BatchMode;
      epUids?: string[];
      capacity?: 15 | 30;
      concurrency?: number;
      skipExisting?: boolean;
      extraInstruction?: string;
      providerId?: string;
    },
  ) =>
    req<{ ok: boolean; jobId: string; batch: BatchRunState }>(
      `/api/projects/${encodeURIComponent(code)}/batch/start`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  cancelBatch: (code: string, batchId: string) =>
    req<{ ok: boolean; batch: BatchRunState }>(
      `/api/projects/${encodeURIComponent(code)}/batch/${encodeURIComponent(batchId)}/cancel`,
      { method: "POST" },
    ),

  // Project Issues & Batch Modifications
  getProjectIssues: (code: string) =>
    req<ProjectIssuesReport>(`/api/projects/${encodeURIComponent(code)}/issues`),
  batchFixMissingAsset: (
    code: string,
    body: {
      target: string;
      action: "map_asset" | "replace_text" | "strip_tag";
      target_asset_uid?: string;
      replacement_text?: string;
      ep_uids?: string[];
      ensure_binding?: boolean;
      run_check?: boolean;
    },
  ) =>
    req<BatchFixMissingAssetResult>(
      `/api/projects/${encodeURIComponent(code)}/batch/fix-missing-asset`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchFixUnboundTag: (
    code: string,
    body: {
      tag: string;
      action: "add_binding" | "replace_tag" | "strip_at";
      target_asset_uid?: string;
      ep_uids?: string[];
      run_check?: boolean;
    },
  ) =>
    req<BatchFixUnboundTagResult>(
      `/api/projects/${encodeURIComponent(code)}/batch/fix-unbound-tag`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchReplaceText: (
    code: string,
    body: {
      find: string;
      replace: string;
      is_regex?: boolean;
      case_sensitive?: boolean;
      scope?: "prompts" | "storyboards" | "both";
      ep_uids?: string[];
      dry_run?: boolean;
      run_check?: boolean;
    },
  ) =>
    req<BatchReplaceTextResult>(
      `/api/projects/${encodeURIComponent(code)}/batch/replace-text`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchRecheckProject: (
    code: string,
    body: { ep_uids?: string[]; only_blocked?: boolean } = {},
  ) =>
    req<BatchRecheckResult>(
      `/api/projects/${encodeURIComponent(code)}/batch/recheck`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchAiRepair: (
    code: string,
    body: {
      items: Array<{ ep_uid: string; gids?: string[] }>;
      providerId?: string;
      extraInstruction?: string;
    },
  ) =>
    req<BatchAiRepairResult>(
      `/api/projects/${encodeURIComponent(code)}/batch/ai-repair`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchAutoFix: (code: string) =>
    req<BatchAutoFixResult>(`/api/projects/${encodeURIComponent(code)}/batch/auto-fix`, {
      method: "POST",
    }),

  // Draw
  updateEpisodeDrawSettings: (
    epUid: string,
    body: {
      model?: string;
      resolution?: string;
      target_takes?: number;
      credit_ceiling_per_take?: number;
      aspect_ratio?: string;
    },
  ) =>
    req<{ ok: boolean; updatedGroupsCount: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/draw/settings`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  verifyCanvas: (epUid: string) =>
    req<{
      canvasId: string | null;
      webUrl: string | null;
      batchLabel: string;
      canvasName: string;
      assetNodeCount: number;
      stagingNodeCount?: number;
      videoNodeCount: number;
      remoteNodes: Array<{ nodeId: string; type: string; status: string; title: string }>;
      verifiedNodeIds: string[];
      readyGroupUids: string[];
      unreadyGroupUids: string[];
      allReady: boolean;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/draw/verify-canvas`, {
      method: "POST",
    }),
  bindEpisodeCanvas: (epUid: string, canvasId: string) =>
    req<{
      canvasId: string | null;
      webUrl: string | null;
      batchLabel: string;
      canvasName: string;
      assetNodeCount: number;
      stagingNodeCount?: number;
      videoNodeCount: number;
      remoteNodes: Array<{ nodeId: string; type: string; status: string; title: string }>;
      verifiedNodeIds: string[];
      readyGroupUids: string[];
      unreadyGroupUids: string[];
      allReady: boolean;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/draw/bind-canvas`, {
      method: "POST",
      body: JSON.stringify({ canvasId }),
    }),
  stageBatchCanvas: (epUid: string, body: { autoRepair?: boolean; autoLock?: boolean } = {}) =>
    req<{
      ok: boolean;
      jobId: string;
      canvasId: string;
      canvasName: string;
      batchLabel: string;
      webUrl: string;
      assetNodeCount: number;
      stagingNodeCount?: number;
      videoNodeCount: number;
      totalAssetsPreStaged: number;
      totalGroupsStaged: number;
      totalAutoRepaired: number;
      totalFailed: number;
      episodes: Array<{
        ep_uid: string;
        episode_id: string;
        ready: number;
        total: number;
        repaired: number;
        failed: Array<{ group_uid: string; gid: string; error: string }>;
      }>;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/draw/stage-batch`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  autoRepairGroup: (groupUid: string) =>
    req<{ ok: boolean; repaired: boolean; method: string; error?: string }>(
      `/api/groups/${encodeURIComponent(groupUid)}/auto-repair`,
      { method: "POST" },
    ),
  getStageAllBatchesStatus: (code: string) =>
    req<{ ok: boolean; run: ProjectStageAllState | null; batches: ProjectCanvasBatchInfo[] }>(
      `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches/status`,
    ),
  stageAllProjectBatches: (code: string, body: { autoRepair?: boolean; autoLock?: boolean } = {}) =>
    req<{ ok: boolean; jobId: string; run: ProjectStageAllState }>(
      `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  cancelStageAllBatches: (code: string) =>
    req<{ ok: boolean; run: ProjectStageAllState }>(
      `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches/cancel`,
      { method: "POST" },
    ),
  auditProjectCanvases: (code: string, body: { autoCleanDeleted?: boolean } = {}) =>
    req<{ ok: boolean; report: ProjectCanvasAuditReport }>(
      `/api/projects/${encodeURIComponent(code)}/draw/audit-canvases`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  startDraw: (epUid: string, body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean } = {}) =>
    req<{ ok: boolean; results: Array<{ group_uid: string; ok: boolean; error?: string; dryRunReports?: unknown[] }> }>(
      `/api/episodes/${encodeURIComponent(epUid)}/draw/start`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  drawExtraTake: (groupUid: string) =>
    req<{ ok: boolean; takes: StudioVideoTake[] }>(
      `/api/groups/${encodeURIComponent(groupUid)}/draw-extra`,
      { method: "POST" },
    ),
  approveTake: (takeUid: string, creditCeiling?: number) =>
    req<{ ok: boolean; take: StudioVideoTake }>(
      `/api/takes/${encodeURIComponent(takeUid)}/approve`,
      { method: "POST", body: JSON.stringify({ creditCeiling }) },
    ),
  updateTake: (
    takeUid: string,
    body: { is_recommended?: number; timeline_role?: "MAIN_V1" | "STANDBY_TRACK" | "DISCARDED" },
  ) =>
    req<StudioVideoTake>(`/api/takes/${encodeURIComponent(takeUid)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  // Timeline & Tail Patch & Smart AI Editing
  buildTimeline: (epUid: string) =>
    req<{ bundlePath: string; totalFrames: number; totalSec: number; clips: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/timeline/build`,
      { method: "POST" },
    ),
  smartBuildTimeline: (
    epUid: string,
    body: { autoTrim?: boolean; autoSelectBestTake?: boolean; generateSrt?: boolean; forceRetrim?: boolean } = {},
  ) =>
    req<SmartRoughCutResult>(
      `/api/episodes/${encodeURIComponent(epUid)}/timeline/smart-build`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  generateTimelineSrt: (epUid: string) =>
    req<{ srtPath: string; cueCount: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/timeline/srt`,
      { method: "POST" },
    ),
  generateAiEditPlan: (
    epUid: string,
    body: { goal?: AiEditGoal; customInstruction?: string; providerId?: string },
  ) =>
    req<AiEditPlanResult>(
      `/api/episodes/${encodeURIComponent(epUid)}/timeline/ai-plan`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  applyAiEditPlan: (epUid: string, actions: AiEditAction[]) =>
    req<{
      ok: boolean;
      appliedTrim: number;
      appliedSwitch: number;
      flaggedRework: number;
      bundlePath: string;
      totalSec: number;
      clips: number;
      srtPath: string;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/timeline/ai-apply`, {
      method: "POST",
      body: JSON.stringify({ actions }),
    }),
  getDirectorSession: (epUid: string) =>
    req<CodexDirectorSessionState>(`/api/episodes/${encodeURIComponent(epUid)}/director/session`),
  sendDirectorChat: (
    epUid: string,
    body: {
      goal?: AiEditGoal;
      message?: string;
      sandboxMode?: CodexSandboxMode;
      attachFrames?: boolean;
      resetSession?: boolean;
      model?: string;
      reasoningEffort?: string;
    },
  ) =>
    req<CodexDirectorTurnResult>(
      `/api/episodes/${encodeURIComponent(epUid)}/director/chat`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  resetDirectorSession: (epUid: string) =>
    req<CodexDirectorSessionState>(`/api/episodes/${encodeURIComponent(epUid)}/director/reset`, {
      method: "POST",
    }),
  runDeliveryQc: (epUid: string) =>
    req<DeliveryQcReport>(`/api/episodes/${encodeURIComponent(epUid)}/delivery/qc`),
  packageDelivery: (
    epUid: string,
    body: {
      includeMp4?: boolean;
      includeSrt?: boolean;
      includeFcpxml?: boolean;
      includeXmeml?: boolean;
      force?: boolean;
    } = {},
  ) =>
    req<DeliveryPackageResult>(`/api/episodes/${encodeURIComponent(epUid)}/delivery/package`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  exportTimeline: (epUid: string, format: "fcpxml" | "xmeml") =>
    req<{ outputPath: string; format: string; bytes: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/timeline/export`,
      { method: "POST", body: JSON.stringify({ format }) },
    ),
  tailPatch: (body: {
    epUid: string;
    groupUid?: string;
    takeUid?: string;
    mediaPath?: string;
    splitTimeSec: number;
    note?: string;
  }) =>
    req<{ patchGroup: StudioDrawGroup; anchorPath: string; ticketId: string }>(
      "/api/timeline/tail-patch",
      { method: "POST", body: JSON.stringify(body) },
    ),

  // Structured Rework Loop & Tickets
  listTickets: (epUid?: string) =>
    req<StudioTicket[]>(`/api/tickets${epUid ? `?epUid=${encodeURIComponent(epUid)}` : ""}`),
  createTicket: (body: {
    epUid: string;
    groupUid?: string;
    mediaPath?: string;
    timecode?: string;
    reasonCategory?: "DRAW_DEFECT" | "TAIL_PATCH_15S" | "PROMPT_ISSUE" | "ASSET_MISSING" | "EDIT_PACING";
    comment: string;
  }) => req<StudioTicket>("/api/tickets", { method: "POST", body: JSON.stringify(body) }),
  createStructuredTicket: (body: {
    epUid: string;
    groupUid?: string;
    takeUid?: string;
    mediaPath?: string;
    mode?: "redraw" | "tail_patch";
    timecodeSec?: number;
    defectTags?: string[];
    reasonCategory?: "DRAW_DEFECT" | "TAIL_PATCH_15S" | "PROMPT_ISSUE" | "ASSET_MISSING" | "EDIT_PACING";
    comment: string;
  }) =>
    req<StudioTicket & { patchGroup?: StudioDrawGroup; anchorPath?: string }>("/api/tickets/structured", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  aiRewriteTicketPrompt: (
    ticketId: string,
    body: { providerId?: string; extraInstruction?: string } = {},
  ) =>
    req<{
      ticket: StudioTicket;
      originalPrompt: string;
      suggestedPrompt: string;
      usedProviderId: string;
    }>(`/api/tickets/${encodeURIComponent(ticketId)}/ai-rewrite`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  applyTicketPrompt: (ticketId: string, promptText: string) =>
    req<{ ok: boolean; ticket: StudioTicket; group: StudioDrawGroup }>(
      `/api/tickets/${encodeURIComponent(ticketId)}/apply-prompt`,
      { method: "POST", body: JSON.stringify({ promptText }) },
    ),
  hotSwapTicketTake: (ticketId: string, newTakeUid: string) =>
    req<{ ok: boolean; ticket: StudioTicket; bundlePath: string; totalSec: number; clips: number }>(
      `/api/tickets/${encodeURIComponent(ticketId)}/hot-swap`,
      { method: "POST", body: JSON.stringify({ newTakeUid }) },
    ),
  resolveTicket: (id: string) =>
    req<StudioTicket>(`/api/tickets/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "RESOLVED" }),
    }),
  listJobs: () => req<StudioJob[]>("/api/jobs"),

  // Global Settings, Codex Model Config, Diagnostics & Project Outputs
  getStudioSettings: () => req<StudioGlobalSettings>("/api/studio/settings"),
  updateStudioSettings: (patch: Partial<StudioGlobalSettings>) =>
    req<StudioGlobalSettings>("/api/studio/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  getCodexConfig: () => req<CodexConfigInfo>("/api/system/codex-config"),
  updateCodexConfig: (body: { model?: string; reasoningEffort?: "low" | "medium" | "high" }) =>
    req<CodexConfigInfo>("/api/system/codex-config", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  getSystemDiagnostics: () => req<EnvironmentDiagnosticsReport>("/api/system/diagnostics"),
  listProjectOutputs: (code: string) =>
    req<ProjectOutputsReport>(`/api/projects/${encodeURIComponent(code)}/outputs`),
  readProjectText: (filePath: string) =>
    req<ProjectTextPreview>(`/api/system/read-text?path=${encodeURIComponent(filePath)}`),
  revealInExplorer: (filePath: string) =>
    req<{ ok: boolean; path: string }>("/api/system/reveal-in-explorer", {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    }),
};

export function subscribeStudioEvents(onEvent: (type: string, payload: unknown) => void): () => void {
  let closed = false;
  let es: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    es = new EventSource(`${SIDECAR_BASE}/api/events`);
    const types = [
      "connected",
      "project:updated",
      "episodes:updated",
      "asset:updated",
      "storyboard:updated",
      "prompts:updated",
      "prompts:locked",
      "group:status",
      "draw:telemetry",
      "draw:batch-all-progress",
      "timeline:built",
      "ticket:created",
      "ticket:updated",
      "director:event",
      "delivery:packaged",
      "job:progress",
      "job:updated",
      "llm:stream",
      "batch:updated",
    ];
    for (const t of types) {
      es.addEventListener(t, (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as { payload?: unknown };
          onEvent(t, parsed?.payload ?? parsed);
        } catch {
          onEvent(t, null);
        }
      });
    }
    es.onerror = () => {
      es?.close();
      es = null;
      if (!closed) {
        retryTimer = setTimeout(connect, 3000);
      }
    };
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    es?.close();
  };
}
