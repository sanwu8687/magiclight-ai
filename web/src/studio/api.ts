import type {
  AiEditAction,
  AiEditGoal,
  AiEditPlanResult,
  AiEngineCostTier,
  AiEngineSafeItem,
  AiEngineType,
  AsyncTaskAcceptedResult,
  AutopilotRunsResponse,
  AutopilotRunState,
  EngineCenterOverview,
  EngineDeployJob,
  EngineDeployPreflight,
  EngineTestResult,
  HardwareProfile,
  RemixFromTemplateInput,
  RemixFromTemplateResult,
  TaskCenterItem,
  TaskCenterSnapshot,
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
  CreativeBatchMode,
  CreativeBatchRunState,
  CreativeBatchStatusResponse,
  CreativeBlueprint,
  CreativeCategoryConfig,
  CreativeSourceType,
  CreativeTemplateItem,
  DeliveryPackageResult,
  DeliveryQcReport,
  DirectVideoChannel,
  DreaminaAccountStatus,
  DreaminaVideoModelOption,
  EnvironmentDiagnosticsReport,
  EpisodeDetailResponse,
  LlmSnapshot,
  LocalAiToolsReport,
  MatrixFissionVariant,
  MatrixPushResult,
  ProjectCanvasAuditReport,
  ProjectCanvasBatchInfo,
  ProjectIssuesReport,
  ProjectOutputsReport,
  ProjectScriptEpisode,
  ProjectStageAllState,
  ProjectTextPreview,
  ProjectVideoAnalysisItem,
  RemixMode,
  ResumeAutopilotPayload,
  RoleCastingEntry,
  ScriptComboRecommendation,
  ScriptCreativeProposal,
  SmartRoughCutResult,
  SplitPreviewItem,
  StartAutopilotPayload,
  StudioAsset,
  StudioAssetCategory,
  StudioDrawGroup,
  StudioEpisode,
  StudioGlobalSettings,
  StudioJob,
  StudioProject,
  StudioTicket,
  StudioVideoTake,
  VideoAnalysisMeta,
  VideoGenMode,
  VideoProxyPreset,
  VisionEngineMode,
  WorkspaceMode,
  McpClientTarget,
  McpConfigSnapshot,
  McpInstallResult,
} from "./types";

export const SIDECAR_BASE = "http://127.0.0.1:17890";

export function isAsyncTaskResult(res: unknown): res is AsyncTaskAcceptedResult {
  return Boolean(
    res &&
      typeof res === "object" &&
      (res as { async?: unknown }).async === true &&
      typeof (res as { jobId?: unknown }).jobId === "string",
  );
}

export function mediaStreamUrl(
  absPath: string | null | undefined,
  opts?: { thumb?: boolean },
): string | undefined {
  if (!absPath) return undefined;
  return `${SIDECAR_BASE}/api/media?path=${encodeURIComponent(absPath)}${opts?.thumb ? "&thumb=1" : ""}`;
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
    req<{ ok?: boolean; data?: { items?: DreaminaVideoModelOption[] } }>(
      `/api/dreamina/models${refresh ? "?refresh=1" : ""}`,
    ),
  listDreaminaCanvases: () =>
    req<{
      ok: boolean;
      items: Array<{ projectId: string; name: string; webUrl: string; updatedAt?: number }>;
    }>("/api/dreamina/canvases"),

  // Creative Studio Categories, Creatives & Asset Remix
  listCreativeCategories: () => req<CreativeCategoryConfig[]>("/api/creative/categories"),
  createCreative: (
    code: string,
    body: {
      title: string;
      category_id?: string;
      source_type?: CreativeSourceType;
      brief_text?: string;
      source_video_path?: string | null;
      template_id?: string | null;
      blueprint?: CreativeBlueprint | null;
    },
  ) =>
    req<StudioEpisode>(`/api/projects/${encodeURIComponent(code)}/creatives`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCreativeMeta: (
    epUid: string,
    body: {
      title?: string;
      category_id?: string;
      source_type?: CreativeSourceType;
      blueprint_json?: string;
    },
  ) =>
    req<StudioEpisode>(`/api/episodes/${encodeURIComponent(epUid)}/creative`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  compileCreativeBrief: (
    epUid: string,
    body: {
      briefText: string;
      categoryId?: string;
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
      extraInstruction?: string;
      async?: boolean;
    },
  ) =>
    req<{ ok: boolean; jobId: string; usedProviderId: string; blueprint: CreativeBlueprint; groups: StudioDrawGroup[]; async?: boolean; task?: TaskCenterItem }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/compile`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  compileCreativePrompts: (
    epUid: string,
    body: {
      gids?: string[];
      dialogueLanguage?: string;
      providerId?: string;
      extraInstruction?: string;
      dryRun?: boolean;
      async?: boolean;
    } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      compiledCount: number;
      check?: { errors: string[]; warnings: string[] };
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/compile-prompts`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  stripCreativePromptGlosses: (epUid: string, body: { gids?: string[] } = {}) =>
    req<{
      ok: boolean;
      updatedGroupsCount: number;
      removedGlossCount: number;
      groups: StudioDrawGroup[];
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/strip-glosses`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  draftCreativeAssetPrompt: (
    epUid: string,
    body: {
      targetType: "casting_role" | "shot_scene" | "shot_staging";
      roleName?: string;
      roleType?: RoleCastingEntry["role_type"];
      roleDesc?: string;
      gid?: string;
      providerId?: string;
      dryRun?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      prompt: string;
      suggestedTagName: string;
      targetCategory: StudioAsset["category"];
      roleType: RoleCastingEntry["role_type"];
      ratio: string;
      usedProviderId: string;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/draft-asset-prompt`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  generateShotMissingAsset: (
    epUid: string,
    body: {
      gid: string;
      kind: "scene" | "staging";
      customPrompt?: string;
      engine?: "auto" | "ark_seedream" | "dreamina_cli";
      providerId?: string;
      dryRun?: boolean;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      asset: StudioAsset;
      group: StudioDrawGroup;
      blueprint: CreativeBlueprint;
      usedEngine: "ark_seedream" | "dreamina_cli" | "dry_run";
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/generate-shot-asset`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  autoCastCreativeRoles: (
    epUid: string,
    body: {
      providerId?: string;
      allowCrossDramaFallback?: boolean;
      applyToGroups?: boolean;
      dryRun?: boolean;
      async?: boolean;
    } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      casting: RoleCastingEntry[];
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/auto-cast`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  saveCreativeCasting: (epUid: string, body: { casting: RoleCastingEntry[] }) =>
    req<{
      ok: boolean;
      casting: RoleCastingEntry[];
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/casting`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  generateMissingCastingAssets: (
    epUid: string,
    body: {
      roleNames?: string[];
      customPrompts?: Record<string, string>;
      engine?: "auto" | "ark_seedream" | "dreamina_cli";
      providerId?: string;
      model?: string;
      resolution?: string;
      ratio?: string;
      dryRun?: boolean;
      async?: boolean;
    } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      generatedCount: number;
      failedCount: number;
      results: Array<{
        role_name: string;
        ok: boolean;
        asset_uid?: string;
        asset_tag?: string;
        error?: string;
      }>;
      casting: RoleCastingEntry[];
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/generate-missing-assets`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  remixAsset: (
    code: string,
    body: {
      episodeId?: string | null;
      remixMode: RemixMode;
      parentAssetUids?: string[];
      prompt: string;
      targetCategory?: StudioAssetCategory;
      tagName?: string;
      ratio?: string;
      resolution?: string;
      model?: string;
      engine?: "auto" | "ark_seedream" | "dreamina_cli";
      bindGroupUid?: string;
      bindSlot?: "first" | "last";
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      asset: StudioAsset;
      canvasId: string;
      resourceId: string;
      affectedUnits: number;
      boundGroup?: StudioDrawGroup | null;
    }>(`/api/projects/${encodeURIComponent(code)}/assets/remix`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  addGroup: (
    epUid: string,
    body: {
      seconds?: number;
      video_mode?: VideoGenMode;
      prompt_text?: string;
      title?: string;
      visual_desc?: string;
      camera_move?: string;
      audio_narration?: string;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
      bindings_json?: string;
    },
  ) =>
    req<StudioDrawGroup>(`/api/episodes/${encodeURIComponent(epUid)}/groups/add`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteGroup: (groupUid: string) =>
    req<{ ok: boolean; group_uid: string }>(`/api/groups/${encodeURIComponent(groupUid)}`, {
      method: "DELETE",
    }),

  // Phase 2 & 3: Reference Video Remix, Templates, Script Extension, Clone & Harvest
  uploadReferenceVideo: (
    epUid: string,
    body: {
      videoPath?: string;
      base64Data?: string;
      filename?: string;
      skipAsr?: boolean;
      asrModelSize?: string;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
      async?: boolean;
    },
  ) =>
    req<{ ok: boolean; jobId: string; analysis_meta: VideoAnalysisMeta; async?: boolean; task?: TaskCenterItem }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/reference-video`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  retranscribeReferenceVideo: (
    epUid: string,
    body: { sensitivity?: "standard" | "high"; modelSize?: string; async?: boolean } = {},
  ) =>
    req<{ ok: boolean; jobId: string; analysis_meta: VideoAnalysisMeta; async?: boolean; task?: TaskCenterItem }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/reference-video/retranscribe`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  recaptionReferenceVideo: (
    epUid: string,
    body: { ollamaModel?: string; async?: boolean } = {},
  ) =>
    req<{ ok: boolean; jobId: string; analysis_meta: VideoAnalysisMeta; async?: boolean; task?: TaskCenterItem }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/reference-video/recaption`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  patchReferenceVideoSegments: (
    epUid: string,
    body: { updates: Array<{ index: number; transcript?: string; visual_caption?: string }> },
  ) =>
    req<{ ok: boolean; analysis_meta: VideoAnalysisMeta }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/reference-video/segments`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),

  // Project Video Analysis Library (项目级视频反推组 + 批量工作台)
  listVideoAnalyses: (code: string) =>
    req<{ items: ProjectVideoAnalysisItem[] }>(`/api/projects/${encodeURIComponent(code)}/video-analyses`),
  importVideoAnalyses: (
    code: string,
    body: {
      items?: Array<{
        title?: string;
        videoPath?: string;
        base64Data?: string;
        filename?: string;
        categoryId?: string;
      }>;
      folderPath?: string;
      categoryId?: string;
    },
  ) =>
    req<{ ok: boolean; imported: ProjectVideoAnalysisItem[]; skippedDuplicates: number }>(
      `/api/projects/${encodeURIComponent(code)}/video-analyses/import`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  updateVideoAnalysis: (vaUid: string, body: { title?: string; category_id?: string }) =>
    req<{ ok: boolean; item: ProjectVideoAnalysisItem }>(`/api/video-analyses/${encodeURIComponent(vaUid)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteVideoAnalysis: (vaUid: string) =>
    req<{ ok: boolean; va_uid: string }>(`/api/video-analyses/${encodeURIComponent(vaUid)}`, {
      method: "DELETE",
    }),
  patchVideoAnalysisSegments: (
    vaUid: string,
    body: { updates: Array<{ index: number; transcript?: string; visual_caption?: string }> },
  ) =>
    req<{ ok: boolean; item: ProjectVideoAnalysisItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/segments`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  preprocessVideoAnalysis: (
    vaUid: string,
    body: {
      skipAsr?: boolean;
      asrModelSize?: string;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
      async?: boolean;
    } = {},
  ) =>
    req<{ ok: boolean; jobId: string; item: ProjectVideoAnalysisItem; async?: boolean; task?: TaskCenterItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/preprocess`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  retranscribeVideoAnalysis: (
    vaUid: string,
    body: { sensitivity?: "standard" | "high"; modelSize?: string; async?: boolean } = {},
  ) =>
    req<{ ok: boolean; jobId: string; item: ProjectVideoAnalysisItem; async?: boolean; task?: TaskCenterItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/retranscribe`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  recaptionVideoAnalysis: (
    vaUid: string,
    body: { ollamaModel?: string; async?: boolean } = {},
  ) =>
    req<{ ok: boolean; jobId: string; item: ProjectVideoAnalysisItem; async?: boolean; task?: TaskCenterItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/recaption`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  analyzeVideoAnalysis: (
    vaUid: string,
    body: {
      categoryId?: string;
      extraInstruction?: string;
      providerId?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      ollamaModel?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      skipAsr?: boolean;
      runLocalVision?: boolean;
      autoCreateEpisode?: boolean;
      async?: boolean;
    } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      item: ProjectVideoAnalysisItem;
      createdEpisode?: StudioEpisode | null;
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/video-analyses/${encodeURIComponent(vaUid)}/analyze`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  batchQueueVideoAnalyses: (
    code: string,
    body: {
      vaUids: string[];
      action: "preprocess" | "analyze";
      skipAsr?: boolean;
      asrSensitivity?: "standard" | "high";
      runLocalVision?: boolean;
      ollamaModel?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      providerId?: string;
      categoryId?: string;
      extraInstruction?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      autoCreateEpisode?: boolean;
    },
  ) =>
    req<{ ok: boolean; queuedCount: number; tasks: TaskCenterItem[] }>(
      `/api/projects/${encodeURIComponent(code)}/video-analyses/batch-queue`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  applyVideoAnalysisToEpisode: (
    vaUid: string,
    body: { epUid: string; selectedAssetUids?: string[] },
  ) =>
    req<{ ok: boolean; episode: StudioEpisode; item: ProjectVideoAnalysisItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/apply-to-episode`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchCreateEpisodesFromVideoAnalyses: (
    code: string,
    body: { vaUids: string[]; selectedAssetUids?: string[]; categoryId?: string },
  ) =>
    req<{ ok: boolean; createdEpisodes: StudioEpisode[]; updatedItems: ProjectVideoAnalysisItem[] }>(
      `/api/projects/${encodeURIComponent(code)}/video-analyses/batch-create-episodes`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  saveTemplateFromVideoAnalysis: (
    vaUid: string,
    body: { name?: string; description?: string; tags?: string[] } = {},
  ) =>
    req<{ ok: boolean; template: CreativeTemplateItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/save-template`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  ideateVideoAnalysisProposals: (
    vaUid: string,
    body: {
      count?: number;
      angles?: Array<"light_swap" | "hook_variant" | "twist_upgrade" | "deep_reimagine">;
      categoryId?: string;
      dialogueLanguage?: string;
      selectedAssetUids?: string[];
      extraInstruction?: string;
      replaceExisting?: boolean;
      providerId?: string;
      async?: boolean;
    } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      item: ProjectVideoAnalysisItem;
      proposals: ScriptCreativeProposal[];
      addedProposals?: ScriptCreativeProposal[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/video-analyses/${encodeURIComponent(vaUid)}/ideate-proposals`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteVideoAnalysisProposal: (vaUid: string, proposalId: string) =>
    req<{ ok: boolean; item: ProjectVideoAnalysisItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/proposals/${encodeURIComponent(proposalId)}`,
      { method: "DELETE" },
    ),
  clearVideoAnalysisProposals: (vaUid: string) =>
    req<{ ok: boolean; item: ProjectVideoAnalysisItem }>(
      `/api/video-analyses/${encodeURIComponent(vaUid)}/proposals`,
      { method: "DELETE" },
    ),
  batchExpandVideoAnalysisProposals: (
    vaUid: string,
    body: {
      proposalIds: string[];
      selectedAssetUids?: string[];
      categoryId?: string;
      defaultBeatSeconds?: number;
      dialogueLanguage?: string;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      createdEpisodes: StudioEpisode[];
      failed: Array<{ proposalId: string; error: string }>;
      item: ProjectVideoAnalysisItem;
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/video-analyses/${encodeURIComponent(vaUid)}/batch-expand-proposals`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  analyzeReferenceVideo: (
    epUid: string,
    body: {
      categoryId?: string;
      extraInstruction?: string;
      providerId?: string;
      visionEngine?: VisionEngineMode;
      videoProxyPreset?: VideoProxyPreset;
      videoKeepAudio?: boolean;
      directVideoChannel?: DirectVideoChannel;
      ollamaModel?: string;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      usedVision: boolean;
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/analyze-video`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateCreativeBeat: (
    epUid: string,
    gid: string,
    body: {
      title?: string;
      visual_desc?: string;
      camera_move?: string;
      audio_narration?: string;
      seconds?: number;
      video_mode?: VideoGenMode;
      prompt_text?: string;
      bindings_json?: string;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
    },
  ) =>
    req<StudioDrawGroup>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/beat/${encodeURIComponent(gid)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  remixBlueprint: (
    epUid: string,
    body: {
      rewriteLevel: "light" | "medium" | "deep";
      slotMapping?: Record<string, string>;
      customNote?: string;
      storyboardOnly?: boolean;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{ ok: boolean; jobId: string; usedProviderId: string; blueprint: CreativeBlueprint; groups: StudioDrawGroup[]; async?: boolean; task?: TaskCenterItem }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/remix-blueprint`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  listCreativeTemplates: (categoryId?: string) =>
    req<CreativeTemplateItem[]>(
      `/api/creative/templates${categoryId ? `?categoryId=${encodeURIComponent(categoryId)}` : ""}`,
    ),
  saveCreativeTemplate: (
    epUid: string,
    body: { name: string; description?: string; tags?: string[] },
  ) =>
    req<CreativeTemplateItem>(`/api/episodes/${encodeURIComponent(epUid)}/creative/save-template`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  applyCreativeTemplate: (
    epUid: string,
    body: { templateUid: string; slotMapping?: Record<string, string> },
  ) =>
    req<{ blueprint: CreativeBlueprint; groups: StudioDrawGroup[] }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/apply-template`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  remixEpisodeFromTemplate: (epUid: string, body: RemixFromTemplateInput) =>
    req<RemixFromTemplateResult>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/remix-from-template`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  remixProjectFromTemplate: (projectCode: string, body: RemixFromTemplateInput) =>
    req<RemixFromTemplateResult>(
      `/api/projects/${encodeURIComponent(projectCode)}/creative/remix-from-template`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  deleteCreativeTemplate: (templateUid: string) =>
    req<{ ok: boolean; template_uid: string }>(`/api/creative/templates/${encodeURIComponent(templateUid)}`, {
      method: "DELETE",
    }),
  ideateFromScript: (
    epUid: string,
    body: {
      scriptText?: string;
      selectedEpisodeNums?: number[];
      comboStrategy?: string;
      categoryId?: string;
      selectedAssetUids?: string[];
      dialogueLanguage?: string;
      count?: number;
      focusDirection?: string;
      replaceExisting?: boolean;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      proposals: ScriptCreativeProposal[];
      addedProposals?: ScriptCreativeProposal[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/script-ideate`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  ideateManualCreative: (
    epUid: string,
    body: {
      briefText: string;
      categoryId?: string;
      targetTotalSeconds?: number;
      count?: number;
      dialogueLanguage?: string;
      selectedAssetUids?: string[];
      extraInstruction?: string;
      replaceExisting?: boolean;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      proposals: ScriptCreativeProposal[];
      addedProposals?: ScriptCreativeProposal[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/manual-ideate`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  batchExpandProposals: (
    epUid: string,
    body: {
      proposalIds: string[];
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      createdEpisodes: StudioEpisode[];
      failed: Array<{ proposalId: string; error: string }>;
      async?: boolean;
      task?: TaskCenterItem;
    }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/batch-expand-proposals`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  deleteScriptProposal: (epUid: string, proposalId: string) =>
    req<{ ok: boolean; deleted: boolean; proposals: ScriptCreativeProposal[] }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/proposals/${encodeURIComponent(proposalId)}`,
      { method: "DELETE" },
    ),
  clearScriptProposals: (epUid: string) =>
    req<{ ok: boolean; clearedCount: number; proposals: ScriptCreativeProposal[] }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/proposals`,
      { method: "DELETE" },
    ),
  expandScriptProposal: (
    epUid: string,
    body: {
      proposalId: string;
      createNewCreative?: boolean;
      targetTotalSeconds?: number;
      defaultBeatSeconds?: number;
      selectedAssetUids?: string[];
      storyboardOnly?: boolean;
      dialogueLanguage?: string;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      targetEpUid: string;
      usedProviderId: string;
      blueprint: CreativeBlueprint;
      groups: StudioDrawGroup[];
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/creative/expand-proposal`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  cloneCreativeVariant: (
    epUid: string,
    body: {
      title?: string;
      replacements: Array<{ fromTag: string; toAssetUid: string }>;
      copyKeyframes?: boolean;
    },
  ) =>
    req<{ episode: StudioEpisode; groups: StudioDrawGroup[]; replacedCount: number }>(
      `/api/episodes/${encodeURIComponent(epUid)}/creative/clone-variant`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  harvestFrameFromTake: (
    takeUid: string,
    body: { timecodeSec?: number; tagName?: string; category?: StudioAssetCategory; scope?: "global" | "episode" } = {},
  ) =>
    req<{ asset: StudioAsset; timecodeSec: number }>(
      `/api/takes/${encodeURIComponent(takeUid)}/harvest-frame`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  // Batch Video Upload & Creative Batch Runner
  batchCreateVideoCreatives: (
    code: string,
    body: {
      category_id?: string;
      folderPath?: string;
      items?: Array<{
        title?: string;
        videoPath?: string;
        base64Data?: string;
        filename?: string;
        briefText?: string;
      }>;
      autoSegment?: boolean;
      autoAnalyze?: boolean;
      autoLock?: boolean;
      concurrency?: number;
      extraInstruction?: string;
    },
  ) =>
    req<{
      ok: boolean;
      createdCount: number;
      segmentedCount: number;
      epUids: string[];
      results: Array<{
        ep_uid: string;
        episode_id: string;
        title: string;
        ok: boolean;
        segments_count?: number;
        error?: string;
      }>;
      batchRun: CreativeBatchRunState | null;
    }>(`/api/projects/${encodeURIComponent(code)}/creatives/batch-video`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  startCreativeBatch: (
    code: string,
    body: {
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
    },
  ) =>
    req<CreativeBatchRunState>(`/api/projects/${encodeURIComponent(code)}/creative/batch-run`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getCreativeBatchStatus: (code: string) =>
    req<CreativeBatchStatusResponse>(`/api/projects/${encodeURIComponent(code)}/creative/batch-status`),
  cancelCreativeBatch: (code: string, batchId?: string) =>
    req<CreativeBatchRunState>(`/api/projects/${encodeURIComponent(code)}/creative/batch-cancel`, {
      method: "POST",
      body: JSON.stringify({ batchId }),
    }),

  // Project Full-Script Episode Library & Smart Combos
  importProjectScriptLibrary: (
    code: string,
    body: { rawText?: string; docxBase64?: string; filename?: string; replaceExisting?: boolean },
  ) =>
    req<{
      parseMode: string;
      totalEpisodes: number;
      totalWords: number;
      episodes: ProjectScriptEpisode[];
    }>(`/api/projects/${encodeURIComponent(code)}/script-library/import`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listProjectScriptLibrary: (code: string) =>
    req<ProjectScriptEpisode[]>(`/api/projects/${encodeURIComponent(code)}/script-library`),
  deleteProjectScriptLibrary: (code: string) =>
    req<{ ok: boolean; deleted: number }>(`/api/projects/${encodeURIComponent(code)}/script-library`, {
      method: "DELETE",
    }),
  recommendScriptCombos: (
    code: string,
    body: { categoryId?: string; focusNote?: string; providerId?: string } = {},
  ) =>
    req<{
      ok: boolean;
      jobId: string;
      usedProviderId: string;
      totalEpisodes: number;
      combos: ScriptComboRecommendation[];
    }>(`/api/projects/${encodeURIComponent(code)}/script-library/recommend-combos`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  batchCreateFromCombos: (
    code: string,
    body: {
      categoryId?: string;
      combos: Array<{
        title: string;
        episode_nums: number[];
        strategy_label?: string;
        suggested_hook?: string;
        target_seconds?: number;
      }>;
    },
  ) =>
    req<{ ok: boolean; created: StudioEpisode[] }>(
      `/api/projects/${encodeURIComponent(code)}/script-library/batch-create-from-combos`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  // Projects
  listProjects: () => req<StudioProject[]>("/api/projects"),
  createProject: (body: {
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
  }) => req<StudioProject>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  mountProject: (path: string) =>
    req<StudioProject>("/api/projects/mount", { method: "POST", body: JSON.stringify({ path }) }),
  updateProject: (
    code: string,
    body: {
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
    },
  ) =>
    req<StudioProject>(`/api/projects/${encodeURIComponent(code)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteProject: (code: string, deleteFiles = false) =>
    req<{ ok: boolean; project_code: string; deleted_files: boolean; project_dir: string }>(
      `/api/projects/${encodeURIComponent(code)}?deleteFiles=${deleteFiles ? "1" : "0"}`,
      { method: "DELETE" },
    ),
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
  linkAssetsDir: (
    code: string,
    dir_path: string,
    opts?: { default_category?: StudioAssetCategory | "auto"; recursive?: boolean },
  ) =>
    req<{
      externalDir: string;
      linkedGlobalCount: number;
      linkedEpisodeCount: number;
      episodesTouched: string[];
      categoryCounts?: Record<string, number>;
    }>(`/api/projects/${encodeURIComponent(code)}/assets/link-dir`, {
      method: "POST",
      body: JSON.stringify({
        dir_path,
        default_category: opts?.default_category,
        recursive: opts?.recursive,
      }),
    }),
  uploadAsset: (
    code: string,
    body: {
      episode_id?: string | null;
      category: StudioAssetCategory;
      asset_layer?: "master" | "recipe" | "derived";
      parent_asset_uids?: string[];
      remix_mode?: string;
      remix_prompt?: string;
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
    body: {
      script_alias?: string;
      voice_profile?: string;
      status?: "READY" | "MISSING" | "EXEMPT";
      category?: StudioAssetCategory;
      tag_name?: string;
    },
  ) =>
    req<StudioAsset>(`/api/assets/${encodeURIComponent(assetUid)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteAsset: (assetUid: string) =>
    req<{ ok: boolean; asset_uid: string; deleted: number }>(`/api/assets/${encodeURIComponent(assetUid)}`, {
      method: "DELETE",
    }),
  batchDeleteAssets: (code: string, assetUids: string[]) =>
    req<{ ok: boolean; deleted: number }>(`/api/projects/${encodeURIComponent(code)}/assets/batch-delete`, {
      method: "POST",
      body: JSON.stringify({ assetUids }),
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
    body: {
      prompt_text?: string;
      model?: string;
      resolution?: string;
      target_takes?: number;
      seconds?: number;
      video_mode?: VideoGenMode;
      keyframe_asset_uid?: string | null;
      endframe_asset_uid?: string | null;
      bindings_json?: string;
    },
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
  stageBatchCanvas: (epUid: string, body: { autoRepair?: boolean; autoLock?: boolean; async?: boolean } = {}) =>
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
      async?: boolean;
      task?: TaskCenterItem;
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
  startDraw: (epUid: string, body: { groupUids?: string[]; dryRun?: boolean; stageOnly?: boolean; async?: boolean } = {}) =>
    req<{ ok: boolean; jobId?: string; async?: boolean; task?: TaskCenterItem; results: Array<{ group_uid: string; ok: boolean; error?: string; dryRunReports?: unknown[] }> }>(
      `/api/episodes/${encodeURIComponent(epUid)}/draw/start`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  syncCanvasTakes: (epUid: string, body?: { async?: boolean }) =>
    req<{
      ok: boolean;
      jobId: string;
      canvasId: string;
      downloadedCount: number;
      alreadySyncedCount: number;
      runningCount: number;
      async?: boolean;
      task?: TaskCenterItem;
      items: Array<{
        group_uid: string;
        gid: string;
        take_uid: string;
        node_id: string;
        resource_id: string;
        rel_file_path: string;
        duration_sec: number;
        timeline_role: string;
      }>;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/draw/sync-canvas`, {
      method: "POST",
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  pushDreaminaMatrix: (
    epUid: string,
    body: {
      mode?: "stage_only" | "run";
      canvasId?: string;
      model?: string;
      resolution?: string;
      dryRun?: boolean;
      providerId?: string;
      creditBudgetTotal?: number;
      async?: boolean;
      variants: MatrixFissionVariant[];
    },
  ) =>
    req<{ jobId: string; async?: boolean; task?: TaskCenterItem } & MatrixPushResult>(
      `/api/episodes/${encodeURIComponent(epUid)}/dreamina/matrix-push`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  exportEpisodeDelivery: (
    epUid: string,
    body: { takeUids?: string[]; onlyMain?: boolean; folderName?: string } = {},
  ) =>
    req<{
      ok: boolean;
      exportDir: string;
      exportedCount: number;
      files: Array<{ takeUid: string; epId: string; gid: string; variantLabel: string; fileName: string; absPath: string }>;
    }>(`/api/episodes/${encodeURIComponent(epUid)}/dreamina/export-delivery`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  batchDrawProjectEpisodes: (
    code: string,
    body: {
      epUids: string[];
      mode?: "stage_only" | "run";
      model?: string;
      resolution?: string;
      takesCount?: number;
      targetLanguages?: string[];
      creditBudgetTotal?: number;
      providerId?: string;
      async?: boolean;
    },
  ) =>
    req<{
      ok: boolean;
      jobId?: string;
      processedCount: number;
      totalNodes: number;
      succeededNodes: number;
      failedNodes: number;
      episodes: Array<{
        epUid: string;
        episodeId: string;
        ok: boolean;
        totalNodes: number;
        succeededNodes: number;
        failedNodes: number;
        error?: string;
      }>;
      async?: boolean;
      task?: TaskCenterItem;
    }>(`/api/projects/${encodeURIComponent(code)}/creative/batch-draw`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  exportProjectDelivery: (
    code: string,
    body: { epUids?: string[]; takeUids?: string[]; onlyMain?: boolean; folderName?: string } = {},
  ) =>
    req<{
      ok: boolean;
      exportDir: string;
      exportedCount: number;
      files: Array<{ takeUid: string; epId: string; gid: string; variantLabel: string; fileName: string; absPath: string }>;
    }>(`/api/projects/${encodeURIComponent(code)}/creative/export-delivery`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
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
  getLocalAiTools: (force = false) =>
    req<LocalAiToolsReport>(`/api/system/local-ai-tools${force ? "?force=1" : ""}`),
  getMcpConfig: () => req<McpConfigSnapshot>("/api/system/mcp-config"),
  installMcpConfig: (target: McpClientTarget) =>
    req<McpInstallResult>("/api/system/mcp-config/install", {
      method: "POST",
      body: JSON.stringify({ target }),
    }),
  listProjectOutputs: (code: string) =>
    req<ProjectOutputsReport>(`/api/projects/${encodeURIComponent(code)}/outputs`),
  readProjectText: (filePath: string) =>
    req<ProjectTextPreview>(`/api/system/read-text?path=${encodeURIComponent(filePath)}`),
  pickLocalFolder: () =>
    req<{ cancelled: boolean; path: string | null }>("/api/system/pick-folder", {
      method: "POST",
    }),
  revealInExplorer: (filePath: string) =>
    req<{ ok: boolean; path: string }>("/api/system/reveal-in-explorer", {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    }),

  // Autopilot Pipeline Runs
  startAutopilot: (code: string, body: StartAutopilotPayload) =>
    req<AutopilotRunState>(`/api/projects/${encodeURIComponent(code)}/autopilot/start`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listAutopilotRuns: (code: string) =>
    req<AutopilotRunsResponse>(`/api/projects/${encodeURIComponent(code)}/autopilot/runs`),
  getAutopilotRun: (runId: string) =>
    req<AutopilotRunState>(`/api/autopilot/${encodeURIComponent(runId)}`),
  resumeAutopilotRun: (runId: string, body?: ResumeAutopilotPayload) =>
    req<AutopilotRunState>(`/api/autopilot/${encodeURIComponent(runId)}/resume`, {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  cancelAutopilotRun: (runId: string) =>
    req<AutopilotRunState>(`/api/autopilot/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
    }),

  // AI Engine Center
  getEnginesOverview: (refresh?: boolean) =>
    req<EngineCenterOverview>(`/api/engines/overview${refresh ? "?refresh=1" : ""}`),
  getEnginesHardware: (refresh?: boolean) =>
    req<HardwareProfile>(`/api/engines/hardware${refresh ? "?refresh=1" : ""}`),
  createCustomEngine: (body: {
    engine_type: AiEngineType;
    name: string;
    protocol?: string;
    base_url: string;
    model_name: string;
    api_key?: string;
    cost_tier?: AiEngineCostTier;
  }) =>
    req<AiEngineSafeItem>("/api/engines", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateEngineConfig: (
    id: string,
    patch: {
      name?: string;
      base_url?: string;
      model_name?: string;
      api_key?: string;
      clearApiKey?: boolean;
      protocol?: string;
      extra_config?: Record<string, unknown>;
    },
  ) =>
    req<AiEngineSafeItem>(`/api/engines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteCustomEngine: (id: string) =>
    req<{ ok: boolean; id: string }>(`/api/engines/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  activateAiEngine: (id: string) =>
    req<AiEngineSafeItem>(`/api/engines/${encodeURIComponent(id)}/activate`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  testAiEngine: (id: string, body?: { testApiKey?: string }) =>
    req<EngineTestResult>(`/api/engines/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  preflightEngineDeploy: (id: string, mirror: "cn" | "official" = "cn") =>
    req<EngineDeployPreflight>(`/api/engines/${encodeURIComponent(id)}/deploy/preflight?mirror=${mirror}`),
  startEngineDeploy: (id: string, body?: { mirror?: "cn" | "official"; modelName?: string }) =>
    req<EngineDeployJob>(`/api/engines/${encodeURIComponent(id)}/deploy`, {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  listEngineDeployJobs: () => req<EngineDeployJob[]>("/api/engines/deploy/jobs"),
  getEngineDeployJob: (jobId: string) =>
    req<EngineDeployJob>(`/api/engines/deploy/jobs/${encodeURIComponent(jobId)}`),
  cancelEngineDeployJob: (jobId: string) =>
    req<EngineDeployJob>(`/api/engines/deploy/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // Unified Task Center
  getTasks: (opts?: { projectCode?: string; includeActions?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.projectCode) params.set("projectCode", opts.projectCode);
    if (opts?.includeActions === false) params.set("includeActions", "0");
    const qs = params.toString();
    return req<TaskCenterSnapshot>(`/api/tasks${qs ? `?${qs}` : ""}`);
  },
  cancelTask: (taskId: string) =>
    req<{ ok: boolean; task_id: string }>(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  clearCompletedTasks: (projectCode?: string) =>
    req<{ ok: boolean; deleted: number }>(
      `/api/tasks/completed${projectCode ? `?projectCode=${encodeURIComponent(projectCode)}` : ""}`,
      { method: "DELETE" },
    ),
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
      "project:deleted",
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
      "creative-batch:updated",
      "script-library:updated",
      "video-library:updated",
      "autopilot:updated",
      "templates:updated",
      "engines:updated",
      "engine-deploy:updated",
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
