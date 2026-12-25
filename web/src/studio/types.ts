export type NodeStatus =
  | "LOCKED"
  | "RUNNING"
  | "SYNCED"
  | "DIRTY"
  | "BLOCKED"
  | "AWAITING_APPROVAL";

export interface ContextSignal {
  code: string;
  level: "error" | "warn" | "info";
  group?: string;
  shot?: number;
  target?: string;
  msg: string;
}

export type WorkspaceMode = "creative" | "drama";
export type CreativeSourceType = "VIDEO_REMIX" | "SCRIPT_EXTEND" | "MANUAL_BRIEF" | "DRAMA_EPISODE";
export type VideoGenMode = "multimodal_ref" | "first_frame" | "first_last_frame";
export type AssetLayer = "master" | "recipe" | "derived";
export type StudioAssetCategory =
  | "character"
  | "product"
  | "scene"
  | "prop"
  | "style_ref"
  | "keyframe"
  | "video_frame"
  | "patch_anchor"
  | "audio_bgm";
export type RemixMode = "variation" | "keyframe_staging" | "frame_replace" | "t2i";

export interface RemixAssetResult {
  ok: boolean;
  jobId: string;
  asset: StudioAsset;
  canvasId: string;
  resourceId: string;
  affectedUnits: number;
  boundGroup?: StudioDrawGroup | null;
}

export interface CreativeCategoryConfig {
  id: string;
  name: string;
  short_name: string;
  badge_color: string;
  description: string;
  default_shot_seconds: number;
  allowed_shot_seconds: number[];
  prefer_keyframe_first: boolean;
  strict_drama_checks: boolean;
  default_video_mode: VideoGenMode;
  recommended_asset_categories: StudioAssetCategory[];
  hook_guidance: string;
  planner_system_addon: string;
}

export interface CreativeBeat {
  gid: string;
  seconds: number;
  title: string;
  visual_desc: string;
  camera_move: string;
  audio_narration: string;
  keyframe_prompt: string;
  video_prompt: string;
  bound_asset_tags: string[];
  recommended_video_mode: VideoGenMode;
}

export type VideoProxyPreset = "ultra_light" | "balanced";
export type DirectVideoChannel =
  | "auto"
  | "antigravity"
  | "antigravity_codex"
  | "cloud_api"
  | "codex_frames";

export type VisionEngineMode = "direct_video" | "codex" | "hybrid_local_ollama" | "ollama_local";

export interface LocalAiToolsReport {
  checkedAt: string;
  asr: {
    pythonAvailable: boolean;
    pythonVersion: string;
    fasterWhisper: boolean;
    openaiWhisper: boolean;
    funasr: boolean;
    recommendedEngine: string;
    cachedModels?: string[];
    recommendedModelSize?: string;
  };
  ollama: {
    running: boolean;
    models: string[];
    visionModels: string[];
    defaultVisionModel: string | null;
    recommendedReason?: string;
  };
  cli: {
    codexAvailable: boolean;
    codexLabel: string;
    antigravityAvailable: boolean;
    dreaminaAvailable: boolean;
  };
  hardware?: {
    gpuName: string | null;
    vramTotalMb: number | null;
    vramTier: string;
    ramTotalMb: number;
  };
}

export interface MatrixFissionVariant {
  name: string;
  replacements: Array<{ fromTag: string; toAssetUid: string }>;
  targetLanguage?: string;
  hookOverride?: string;
  styleOverride?: string;
  takesCount?: number;
  harmonizeOutfit?: boolean;
}

export interface MatrixPushCellResult {
  variantName: string;
  gid: string;
  promptText: string;
  refNodeIds: string[];
  nodeId: string | null;
  status: "STAGED" | "SUBMITTED" | "DRY_RUN" | "FAILED";
  error?: string;
  takeUid?: string | null;
  variantKey?: string;
  copyIndex?: number;
  targetLanguage?: string;
}

export interface MatrixPushResult {
  ok: boolean;
  mode: "stage_only" | "run";
  canvasId: string;
  webUrl: string;
  uploadedAssetsCount: number;
  totalNodes: number;
  succeededNodes: number;
  failedNodes: number;
  results: MatrixPushCellResult[];
}

export interface VideoSegmentInfo {
  index: number;
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  start_frame_path: string;
  mid_frame_path: string;
  end_frame_path?: string;
  storyboard_strip_path?: string;
  transcript?: string;
  visual_caption?: string;
  visual_model?: string;
  frame_asset_uid?: string;
}

export interface VideoAnalysisMeta {
  video_path: string;
  duration_sec: number;
  resolution: string;
  contact_sheet_path: string;
  segments: VideoSegmentInfo[];
  asr_engine?: string;
  asr_status?: "ok" | "no_audio" | "skipped" | "failed";
  asr_language?: string;
  asr_sensitivity?: "standard" | "high";
  asr_error?: string;
  full_transcript?: string;
  local_vision_status?: "ok" | "partial" | "skipped" | "unavailable" | "failed";
  local_vision_model?: string;
  local_vision_error?: string;
  local_vision_completed_count?: number;
  ai_proxy_video_path?: string;
  ai_proxy_preset?: VideoProxyPreset;
  ai_proxy_has_audio?: boolean;
  ai_proxy_size_bytes?: number;
  ai_proxy_source_size_bytes?: number;
  ai_proxy_resolution?: string;
  ai_proxy_fps?: number;
  analyzed_at: string;
}

export interface ScriptCreativeProposal {
  id: string;
  angle: string;
  angle_label: string;
  title: string;
  hook: string;
  target_seconds: number;
  pitch: string;
  why_it_works: string;
  suggested_assets: string[];
  outline_beats: Array<{ title: string; seconds: number; desc: string }>;
  created_at?: string;
  source_episodes?: number[];
  dialogue_language?: string;
  source_mode?: "script" | "manual" | "video";
  remix_level?: "light_swap" | "hook_variant" | "twist_upgrade" | "deep_reimagine";
}

export interface CreativeTemplateItem {
  template_uid: string;
  category_id: string;
  name: string;
  description: string;
  source_video_path: string | null;
  blueprint_json: string;
  tags_json: string;
  created_at: string;
  updated_at: string;
}

export interface RoleCastingEntry {
  role_name: string;
  role_type: "character" | "creature" | "scene" | "product" | "prop";
  role_desc?: string;
  gids: string[];
  asset_uid: string | null;
  asset_tag?: string | null;
  match_source?: "exact_name" | "ai_semantic" | "manual" | "text_only" | "unmatched";
  match_reason?: string;
  confidence?: number;
}

export const DIALOGUE_LANGUAGE_PRESETS = [
  "中文",
  "English",
  "Bahasa Indonesia",
  "日本語",
  "한국어",
  "Español",
  "ภาษาไทย",
  "Tiếng Việt",
  "无对白",
] as const;

export interface CreativeBlueprint {
  category_id: string;
  source_type: CreativeSourceType;
  title: string;
  hook: string;
  style_dna: string;
  dialogue_language?: string;
  stage?: "STORYBOARD_DRAFT" | "PROMPTS_READY";
  prompts_compiled_at?: string;
  target_total_seconds?: number;
  brief_text?: string;
  beats: CreativeBeat[];
  role_casting?: RoleCastingEntry[];
  replaceable_slots?: Array<{
    slot: string;
    role: string;
    default_tag?: string;
  }>;
  analysis_meta?: VideoAnalysisMeta;
  analyzed_video_path?: string;
  analyzed_vision_engine?: string;
  proposals?: ScriptCreativeProposal[];
  script_source_text?: string;
  selected_episode_nums?: number[];
  combo_strategy?: string;
}

export interface StudioProject {
  project_code: string;
  project_name: string;
  nas_root_path: string;
  project_dir: string;
  workspace_mode?: WorkspaceMode;
  default_category?: string;
  aspect_ratio: string;
  resolution: string;
  fps: number;
  default_capacity: 15 | 30;
  default_model: string;
  default_takes_per_group: number;
  credit_ceiling_per_take: number;
  status: string;
  episode_count?: number;
  gate_counts?: Record<string, number>;
  open_tickets?: number;
  updated_at: string;
}

export interface StudioEpisode {
  ep_uid: string;
  project_code: string;
  episode_id: string;
  episode_num: number;
  title?: string | null;
  category_id?: string;
  source_type?: CreativeSourceType;
  source_video_path?: string | null;
  blueprint_json?: string | null;
  template_id?: string | null;
  script_md5: string | null;
  script_word_count: number;
  capacity_override: 15 | 30 | null;
  dreamina_canvas_id: string | null;
  current_gate: string;
  rough_cut_duration_sec: number;
  updated_at: string;
  has_storyboard?: boolean;
  storyboard_chars?: number;
  groups_count?: number;
  blocked_groups_count?: number;
  dirty_groups_count?: number;
}

export interface StudioAsset {
  asset_uid: string;
  project_code: string;
  episode_id: string | null;
  category: StudioAssetCategory;
  asset_layer?: AssetLayer;
  tag_name: string;
  script_alias: string | null;
  voice_profile: string | null;
  rel_path: string | null;
  abs_path: string | null;
  file_md5: string | null;
  resolution: string | null;
  status: "READY" | "MISSING" | "EXEMPT";
  parent_asset_uids?: string;
  remix_mode?: string | null;
  remix_prompt?: string | null;
}

export interface GroupBinding {
  name: string;
  tag: string;
  duty: string;
  file?: string;
  asset_uid?: string;
  file_md5?: string | null;
  missing?: boolean;
}

export interface ParsedShot {
  num: number;
  start: number;
  end: number;
  position: string;
  camera: string;
  performance: string;
  lines: string[];
}

export interface StudioDrawGroup {
  group_uid: string;
  ep_uid: string;
  gid: string;
  order_index: number;
  parent_group_uid: string | null;
  seconds: number;
  aspect: string;
  model: string;
  resolution: string;
  video_mode?: VideoGenMode;
  keyframe_asset_uid?: string | null;
  endframe_asset_uid?: string | null;
  source_clip_json?: string | null;
  bindings_json: string;
  shots_json: string;
  prompt_text: string;
  target_takes: number;
  h_group: string | null;
  h_draw_recorded: string | null;
  status: NodeStatus;
  dirty_reason: string | null;
  signals_json: string;
  human_locked: number;
  credit_quote: number | null;
  updated_at: string;
}

export interface StudioVideoTake {
  take_uid: string;
  group_uid: string;
  take_num: number;
  rel_file_path: string | null;
  abs_path: string | null;
  dreamina_node_id: string | null;
  dreamina_submit_id: string | null;
  dreamina_resource_id: string | null;
  actual_duration_sec: number | null;
  trim_in_sec: number;
  trim_out_sec: number | null;
  is_recommended: number;
  timeline_role: "MAIN_V1" | "STANDBY_TRACK" | "DISCARDED";
  is_stale: number;
  status: "PENDING" | "SUBMITTED" | "AWAITING_APPROVAL" | "COMPLETED" | "FAILED";
  error_message: string | null;
  variant_key?: string | null;
  variant_label?: string | null;
  variant_meta_json?: string | null;
  created_at: string;
}

export interface StudioTicket {
  ticket_id: string;
  ep_uid: string;
  group_uid: string | null;
  timecode: string | null;
  reason_category: string;
  comment: string;
  status: "OPEN" | "RESOLVED";
  defect_tags?: string;
  snapshot_path?: string | null;
  original_prompt?: string | null;
  suggested_prompt?: string | null;
  source_take_uid?: string | null;
  replacement_take_uid?: string | null;
  updated_at?: string | null;
  created_at: string;
}

export type AiEditGoal = "tighten_pacing" | "emotion_beats" | "dialogue_sync" | "custom";

export interface AiEditAction {
  id: string;
  type: "trim" | "switch_take" | "flag_rework";
  group_uid: string;
  gid: string;
  take_uid?: string;
  trim_in_sec?: number;
  trim_out_sec?: number;
  reason: string;
  defect_tags?: string[];
  timecode_sec?: number;
}

export interface AiEditPlanResult {
  epUid: string;
  goal: AiEditGoal;
  usedProviderId: string;
  summary: string;
  actions: AiEditAction[];
}

export interface SmartRoughCutResult {
  bundlePath: string;
  totalFrames: number;
  totalSec: number;
  clips: number;
  trimmedCount: number;
  selectedTakesCount: number;
  srtPath: string | null;
  srtCues: number;
}

export interface StudioJob {
  job_id: string;
  type: string;
  ep_uid: string | null;
  group_uid: string | null;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED";
  progress_json: string;
  log_text: string;
  error: string | null;
  created_at: string;
}

export interface LlmProviderInfo {
  id: string;
  kind: "codex" | "antigravity" | "ollama" | "openai_compatible" | "anthropic";
  label: string;
  model: string;
  available: boolean;
  reason?: string;
  baseUrl?: string;
}

export interface LlmSnapshot {
  updatedAt: string;
  selectedId: string;
  providers: LlmProviderInfo[];
}

export interface DreaminaAccountStatus {
  ok?: boolean;
  data?: {
    displayName?: string;
    availableCredits?: string;
    isVip?: boolean;
    vipLevel?: string;
  };
  error?: { message?: string };
}

export interface EpisodeDetailResponse {
  episode: StudioEpisode;
  project: StudioProject;
  script_text: string;
  storyboard_text: string;
  draft_text: string;
  bundle_path: string | null;
  dirty_check: { dirtyGroups: string[]; syncedGroups: string[] };
  assets: StudioAsset[];
  groups: StudioDrawGroup[];
  takes: StudioVideoTake[];
  tickets: StudioTicket[];
}

export interface SplitPreviewItem {
  episode_id: string;
  episode_num: number;
  title: string;
  word_count: number;
  content: string;
}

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
  blocked_groups_count?: number;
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

export interface BatchStatusResponse {
  active: BatchRunState | null;
  latest: BatchRunState | null;
  recent: BatchRunState[];
}

export interface ProjectScriptEpisode {
  script_ep_uid: string;
  project_code: string;
  episode_num: number;
  episode_label: string;
  title: string;
  content: string;
  word_count: number;
  scene_count: number;
  characters_json: string;
  hook_score: number;
  tags_json: string;
  summary: string;
  updated_at: string;
}

export interface ScriptComboRecommendation {
  id: string;
  title: string;
  episode_nums: number[];
  strategy_type: "single_climax" | "arc_hook_payoff" | "character_contrast" | "suspense_cliffhanger";
  strategy_label: string;
  reason: string;
  suggested_hook: string;
  target_seconds: number;
}

export type CreativeBatchMode = "video_pipeline" | "compile_manual" | "lock_ready";

export type CreativeBatchItemStatus = "PENDING" | "RUNNING" | "DONE" | "SKIPPED" | "FAILED" | "CANCELLED";

export interface CreativeBatchItem {
  ep_uid: string;
  episode_id: string;
  title: string;
  source_type: CreativeSourceType;
  status: CreativeBatchItemStatus;
  stage_detail: string;
  groups_count: number;
  error?: string;
  updated_at: string;
}

export interface CreativeBatchRunState {
  batch_id: string;
  project_code: string;
  mode: CreativeBatchMode;
  status: "RUNNING" | "COMPLETED" | "PARTIAL_FAILED" | "CANCELLED";
  concurrency: number;
  skip_existing: boolean;
  total_items: number;
  completed_items: number;
  cancel_requested: boolean;
  started_at: string;
  finished_at: string | null;
  items: CreativeBatchItem[];
}

export interface CreativeBatchStatusResponse {
  active: CreativeBatchRunState | null;
  latest: CreativeBatchRunState | null;
  recent: CreativeBatchRunState[];
}

export type IssueCategory =
  | "MISSING_ASSET"
  | "UNBOUND_TAG"
  | "DIALOGUE"
  | "TIMING"
  | "PSEUDO_CUT"
  | "BINDING_RANGE"
  | "OTHER";

export interface ProjectIssueItem {
  id: string;
  ep_uid: string;
  episode_id: string;
  group_uid: string | null;
  gid: string | null;
  code: string;
  category: IssueCategory;
  target?: string;
  msg: string;
  snippet?: string;
}

export interface MissingAssetAggregate {
  target: string;
  occurrence_count: number;
  episodes: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
    count: number;
  }>;
  suggested_global_assets: Array<{
    asset_uid: string;
    tag_name: string;
    category: string;
    script_alias: string | null;
  }>;
}

export interface UnboundTagAggregate {
  tag: string;
  occurrence_count: number;
  episodes: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
  }>;
  matched_global_asset: {
    asset_uid: string;
    tag_name: string;
    category: string;
    script_alias: string | null;
  } | null;
}

export interface EpisodeIssuesSummary {
  ep_uid: string;
  episode_id: string;
  episode_num: number;
  groups_count: number;
  blocked_groups_count: number;
  dirty_groups_count: number;
  issues: ProjectIssueItem[];
}

export interface ProjectIssuesReport {
  project_code: string;
  summary: {
    total_episodes_with_issues: number;
    total_blocked_groups: number;
    total_issues: number;
    by_category: Record<IssueCategory, number>;
  };
  missing_asset_targets: MissingAssetAggregate[];
  unbound_tag_targets: UnboundTagAggregate[];
  episodes: EpisodeIssuesSummary[];
}

export interface BatchFixMissingAssetResult {
  ok: boolean;
  target: string;
  action: string;
  updated_episodes: number;
  total_replacements: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }>;
}

export interface BatchFixUnboundTagResult {
  ok: boolean;
  tag: string;
  action: string;
  updated_episodes: number;
  total_replacements: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }>;
}

export interface BatchReplacePreviewItem {
  ep_uid: string;
  episode_id: string;
  file_kind: "prompts" | "storyboard";
  match_count: number;
  samples: Array<{ line_no: number; before: string; after: string }>;
  before_blocked?: number;
  after_blocked?: number;
}

export interface BatchReplaceTextResult {
  ok: boolean;
  dry_run: boolean;
  total_matches: number;
  matched_episodes: number;
  previews: BatchReplacePreviewItem[];
}

export interface BatchRecheckResult {
  ok: boolean;
  checked_episodes: number;
  before_total_blocked: number;
  after_total_blocked: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    before_blocked: number;
    after_blocked: number;
    errors_count: number;
  }>;
}

export interface BatchAiRepairResult {
  ok: boolean;
  repaired_episodes: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
    ok: boolean;
    before_blocked: number;
    after_blocked: number;
    error?: string;
  }>;
}

export interface BatchAutoFixResult {
  ok: boolean;
  fixed_missing_assets: Array<{
    target: string;
    tag: string;
    updated_episodes: number;
    replacements: number;
  }>;
  fixed_unbound_tags: Array<{
    tag: string;
    updated_episodes: number;
    replacements: number;
  }>;
  rechecked_episodes: number;
  before_blocked_episodes: number;
  after_blocked_episodes: number;
  before_blocked_groups: number;
  after_blocked_groups: number;
  remaining_issues: number;
}

export interface ProjectCanvasBatchInfo {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeUids: string[];
  episodeCount: number;
  episodesWithGroupsCount: number;
  canvasId: string | null;
}

export interface BatchCanvasRunItem {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeCount: number;
  episodesWithGroupsCount: number;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "SKIPPED" | "CANCELLED";
  canvasId: string | null;
  webUrl: string | null;
  assetNodeCount: number;
  videoNodeCount: number;
  readyGroups: number;
  totalGroups: number;
  repaired: number;
  failedCount: number;
  message?: string;
  error?: string;
}

export interface ProjectStageAllState {
  runId: string;
  jobId: string;
  projectCode: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  startedAt: string;
  finishedAt: string | null;
  totalBatches: number;
  completedBatches: number;
  currentBatchLabel: string | null;
  currentMessage: string;
  totalGroupsStaged: number;
  totalAutoRepaired: number;
  totalFailed: number;
  batches: BatchCanvasRunItem[];
  error: string | null;
}

export type BatchCanvasAuditStatus =
  | "HEALTHY"
  | "DELETED_CANVAS"
  | "MISSING_CANVAS"
  | "INCOMPLETE"
  | "NO_PROMPTS";

export interface BatchCanvasAuditItem {
  batchIndex: number;
  batchStart: number;
  batchEnd: number;
  batchLabel: string;
  canvasName: string;
  firstEpUid: string;
  episodeCount: number;
  episodesWithGroupsCount: number;
  status: BatchCanvasAuditStatus;
  canvasId: string | null;
  webUrl: string | null;
  cleanedDeletedCanvasId: string | null;
  assetsExpected: number;
  assetsPresent: number;
  missingAssetNames: string[];
  headersExpected: number;
  headersPresent: number;
  missingHeaderTitles: string[];
  stagingExpected: number;
  stagingPresent: number;
  missingStagingTitles: string[];
  videosExpected: number;
  videosPresent: number;
  missingVideoTitles: string[];
}

export interface ProjectCanvasAuditReport {
  projectCode: string;
  projectName: string;
  auditedAt: string;
  summary: {
    totalBatches: number;
    healthyBatches: number;
    deletedBatches: number;
    missingCanvasBatches: number;
    incompleteBatches: number;
    noPromptBatches: number;
    totalMissingAssets: number;
    totalMissingHeaders: number;
    totalMissingStaging: number;
    totalMissingVideos: number;
  };
  batches: BatchCanvasAuditItem[];
}

export interface DreaminaModelFlagSpec {
  flag?: string;
  values?: string[];
  defaultValue?: string;
  min?: number;
  max?: number;
}

export interface DreaminaModelModeSpec {
  name?: string;
  flags?: DreaminaModelFlagSpec[];
}

export interface DreaminaVideoModelOption {
  type?: string;
  model: string;
  displayName?: string;
  modes?: DreaminaModelModeSpec[];
}

export interface StudioGlobalSettings {
  defaultNasRoot: string;
  defaultAspectRatio: "9:16" | "16:9" | "3:4" | "4:3" | "1:1" | "21:9";
  defaultCapacity: 15 | 30;
  defaultVideoModel: string;
  defaultResolution: "480P" | "720P" | "1080P" | "2K" | "4K";
  defaultTakesPerGroup: number;
  creditCeilingPerTake: number;
  defaultLlmProviderId: string;
  codexModel: string;
  codexReasoningEffort: "low" | "medium" | "high";
  dreaminaCliPath: string;
  ffmpegPath: string;
  imageGenEngine: "auto" | "ark_seedream" | "dreamina_cli";
  arkApiBaseUrl: string;
  arkApiKey: string;
  arkApiKeyConfigured?: boolean;
  arkApiKeyMasked?: string;
  clearArkApiKey?: boolean;
  arkImageModel: string;
  themeMode: "magiclight-dark";
  autoCheckUpdates: boolean;
  updatedAt: string;
}

export interface CodexPresetOption {
  id: string;
  label: string;
  note: string;
}

export interface CodexConfigInfo {
  exists: boolean;
  configPath: string;
  model: string | null;
  reasoningEffort: string | null;
  sandboxMode: string | null;
  rawSnippet: string;
  presets: CodexPresetOption[];
}

export interface EnvironmentDiagnosticItem {
  id: "node" | "codex" | "dreamina" | "ffmpeg" | "sidecar";
  label: string;
  available: boolean;
  versionOrStatus: string;
  detail: string;
  path?: string;
}

export interface EnvironmentDiagnosticsReport {
  checkedAt: string;
  platform: string;
  arch: string;
  node: EnvironmentDiagnosticItem;
  codex: EnvironmentDiagnosticItem;
  dreamina: EnvironmentDiagnosticItem;
  ffmpeg: EnvironmentDiagnosticItem;
  sidecar: EnvironmentDiagnosticItem;
  llm: LlmSnapshot;
  codexConfig: CodexConfigInfo;
  settings: StudioGlobalSettings;
}

export type OutputStageId =
  | "global_assets"
  | "script"
  | "assets"
  | "storyboard"
  | "prompts"
  | "takes"
  | "timeline"
  | "exports";

export type OutputFileKind = "markdown" | "json" | "video" | "image" | "xml" | "opentake" | "text" | "other";

export interface OutputFileItem {
  name: string;
  relPath: string;
  absPath: string;
  stage: OutputStageId;
  stageLabel: string;
  kind: OutputFileKind;
  sizeBytes: number;
  mtimeIso: string;
  previewable: boolean;
}

export interface EpisodeOutputsGroup {
  ep_uid: string;
  episode_id: string;
  episode_num: number;
  current_gate: string;
  ep_dir: string;
  files: OutputFileItem[];
}

export interface ProjectOutputsReport {
  project_code: string;
  project_name: string;
  project_dir: string;
  scanned_at: string;
  summary: {
    total_files: number;
    total_size_bytes: number;
    global_assets: number;
    scripts: number;
    assets: number;
    storyboards: number;
    prompts: number;
    videos: number;
    timelines: number;
    exports: number;
  };
  global_assets: OutputFileItem[];
  root_exports: OutputFileItem[];
  episodes: EpisodeOutputsGroup[];
}

export interface ProjectTextPreview {
  path: string;
  content: string;
  truncated: boolean;
  sizeBytes: number;
}

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface CodexDirectorEvent {
  ts: string;
  epUid: string;
  kind: "thread" | "reasoning" | "command" | "tool" | "message" | "status" | "error";
  text: string;
  detail?: string;
}

export interface CodexDirectorHistoryItem {
  role: "user" | "assistant";
  text: string;
  ts: string;
  actionsCount?: number;
  attachedImagesCount?: number;
}

export interface CodexDirectorSessionState {
  epUid: string;
  threadId: string | null;
  lastSandboxMode: CodexSandboxMode;
  model: string;
  reasoningEffort: string;
  codexAvailable: boolean;
  history: CodexDirectorHistoryItem[];
}

export interface CodexDirectorTurnResult {
  epUid: string;
  threadId: string | null;
  model: string;
  sandboxMode: CodexSandboxMode;
  attachedImages: string[];
  events: CodexDirectorEvent[];
  reply: string;
  summary: string;
  actions: AiEditAction[];
  usedProviderId: string;
}

export type DeliveryQcSeverity = "PASS" | "WARN" | "BLOCK";

export interface DeliveryQcItem {
  id: string;
  category: "tickets" | "media" | "stale" | "duration" | "subtitle" | "timeline";
  severity: DeliveryQcSeverity;
  title: string;
  detail: string;
  actionHint?: "open_rework" | "smart_build" | "generate_srt";
}

export interface DeliveryQcReport {
  epUid: string;
  episodeId: string;
  status: DeliveryQcSeverity;
  checkedAt: string;
  totalDurationSec: number;
  clipCount: number;
  totalGroups: number;
  openTicketsCount: number;
  srtExists: boolean;
  srtCues: number;
  bundleExists: boolean;
  items: DeliveryQcItem[];
}

export interface DeliveryPackageResult {
  ok: boolean;
  epUid: string;
  episodeId: string;
  outputDir: string;
  mp4Path: string | null;
  srtPath: string | null;
  fcpxmlPath: string | null;
  xmemlPath: string | null;
  bundlePath: string;
  reportPath: string;
  totalDurationSec: number;
  qc: DeliveryQcReport;
}

export type AutopilotStopStage =
  | "storyboard"
  | "prompts"
  | "canvas_draft"
  | "video_submitted"
  | "delivered";

export type AutopilotSourceMode = "existing_episodes" | "script_episodes" | "manual_briefs" | "template_remix";

export type AutopilotItemStatus =
  | "PENDING"
  | "RUNNING"
  | "PAUSED_AT_CHECKPOINT"
  | "AWAITING_APPROVAL"
  | "DONE"
  | "FAILED"
  | "CANCELLED";

export type AutopilotRunStatus =
  | "RUNNING"
  | "PAUSED_AT_CHECKPOINT"
  | "AWAITING_APPROVAL"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export interface StartAutopilotPayload {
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
  waitForCompletion?: boolean;
}

export interface ResumeAutopilotPayload {
  nextStopAt?: AutopilotStopStage;
  maxTotalCredits?: number;
  dryRun?: boolean;
  waitForCompletion?: boolean;
}

export interface AutopilotItemState {
  ep_uid: string;
  episode_id: string;
  title: string;
  status: AutopilotItemStatus;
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
  status: AutopilotRunStatus;
  max_total_credits: number;
  spent_credits_est: number;
  total_items: number;
  completed_items: number;
  failed_items: number;
  cancel_requested: boolean;
  started_at: string;
  finished_at: string | null;
  params_snapshot: Record<string, unknown>;
  items: AutopilotItemState[];
}

export interface AutopilotRunsResponse {
  active: AutopilotRunState | null;
  latest: AutopilotRunState | null;
  runs: AutopilotRunState[];
}

export interface RemixFromTemplateInput {
  templateUid: string;
  mode?: "slot_swap" | "ai_remix";
  slotMapping?: Record<string, string>;
  scriptEpisodeNums?: number[];
  scriptText?: string;
  selectedAssetUids?: string[];
  customBrief?: string;
  title?: string;
  dialogueLanguage?: string;
  storyboardOnly?: boolean;
  dryRun?: boolean;
  providerId?: string;
  async?: boolean;
}

export interface RemixFromTemplateResult {
  ok?: boolean;
  episode: StudioEpisode;
  blueprint: CreativeBlueprint;
  groups: StudioDrawGroup[];
  usedProviderId: string;
  template: CreativeTemplateItem;
}

export type AiEngineType = "llm" | "vlm" | "asr" | "image" | "runtime";

export type AiEngineCostTier = "free" | "paid" | "quota";

export type AiEngineStatus = "READY" | "ACTIVE" | "ONLINE" | "NOT_CONFIGURED" | "ERROR";

export interface HardwareProfile {
  detected_at: string;
  platform: string;
  cpu_model: string;
  cpu_cores: number;
  ram_total_mb: number;
  ram_free_mb: number;
  gpu_name: string | null;
  vram_total_mb: number | null;
  vram_free_mb: number | null;
  vram_tier: "none" | "low(<6GB)" | "mid(6-12GB)" | "high(>=12GB)";
  disk_free_mb: number | null;
  ollama_installed: boolean;
  ollama_running: boolean;
  ollama_models: string[];
  python_available: boolean;
  faster_whisper_installed: boolean;
  ffmpeg_available: boolean;
  recommended_vlm_note: string;
}

export interface AiEngineSafeItem {
  id: string;
  engine_type: AiEngineType;
  name: string;
  protocol: string;
  base_url: string;
  model_name: string;
  api_key_masked: string;
  has_api_key: boolean;
  is_local: boolean;
  is_active: boolean;
  is_builtin: boolean;
  cost_tier: AiEngineCostTier;
  status: AiEngineStatus;
  last_tested_at: string | null;
  last_error: string | null;
  extra_config: Record<string, unknown>;
  detected_available: boolean;
  detected_reason: string;
  vram_fit: "fit" | "tight" | "insufficient" | "cloud";
}

export interface EngineCenterOverview {
  hardware: HardwareProfile;
  active_by_type: Record<AiEngineType, AiEngineSafeItem | null>;
  counts_by_type: Record<AiEngineType, { local: number; cloud: number; ready: number }>;
  engines: AiEngineSafeItem[];
}

export interface EngineTestResult {
  ok: boolean;
  engine_id: string;
  status: AiEngineStatus;
  latency_ms: number;
  message: string;
  detail?: string;
}

export interface EngineDeployPreflight {
  engine_id: string;
  deploy_id: string;
  title: string;
  can_deploy: boolean;
  blockers: string[];
  warnings: string[];
  estimated_disk_mb: number;
  recommended_vram_mb: number;
  mirror: "cn" | "official";
  mirror_url: string;
  deploy_command: string;
  requires_manual_ollama_install: boolean;
  ollama_download_url?: string;
}

export interface EngineDeployJob {
  job_id: string;
  engine_id: string;
  deploy_id: string;
  title: string;
  mirror: "cn" | "official";
  status: "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  progress_pct: number;
  stage_detail: string;
  logs: string[];
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

export type TaskCategory =
  | "CREATIVE_PLAN"
  | "VIDEO_ANALYSIS"
  | "STORYBOARD_PROMPT"
  | "ASSET_IMAGE"
  | "DREAMINA_RENDER"
  | "MODEL_ENV"
  | "PIPELINE_SYSTEM";

export type TaskEffectiveStatus = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

export interface TaskCenterItem {
  task_id: string;
  source: "job" | "engine_deploy" | "autopilot" | "creative_batch";
  type: string;
  category: TaskCategory;
  category_label: string;
  title: string;
  project_code: string | null;
  ep_uid: string | null;
  episode_id: string | null;
  group_uid: string | null;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED";
  effective_status: TaskEffectiveStatus;
  progress_pct: number;
  stage_detail: string;
  target_tab: number | null;
  can_cancel: boolean;
  cancel_requested: boolean;
  error: string | null;
  logs: string[];
  result_summary?: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface TaskActionItem {
  action_id: string;
  category: "MODEL_ENV";
  severity: "error" | "warning" | "info";
  title: string;
  description: string;
  action_type: "deploy_engine" | "open_engines";
  action_label: string;
  engine_id?: string;
  engine_type?: AiEngineType;
  dismissible: boolean;
}

export interface TaskCenterSnapshot {
  summary: {
    running: number;
    queued: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    pending_actions: number;
  };
  tasks: TaskCenterItem[];
  action_items: TaskActionItem[];
}

export interface AsyncTaskAcceptedResult {
  ok: true;
  async: true;
  jobId: string;
  task: TaskCenterItem;
}

export type VideoAnalysisGroupStatus =
  | "UPLOADED"
  | "PREPROCESSING"
  | "PREPROCESSED"
  | "ANALYZING"
  | "ANALYZED"
  | "FAILED";

export interface ProjectVideoAnalysisItem {
  va_uid: string;
  project_code: string;
  title: string;
  video_path: string;
  file_hash: string;
  duration_sec: number;
  resolution: string;
  cover_frame_path: string;
  contact_sheet_path: string;
  category_id: string;
  status: VideoAnalysisGroupStatus;
  analysis_meta: VideoAnalysisMeta | null;
  blueprint: CreativeBlueprint | null;
  vision_engine: string;
  used_provider_id: string;
  linked_ep_uids: string[];
  last_job_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export type McpClientTarget = "codex" | "antigravity";

export interface McpToolCatalogItem {
  name: string;
  category: string;
  description: string;
}

export interface McpRuntimeInfo {
  mode: "packaged" | "dev_bundle" | "dev_tsx";
  command: string;
  args: string[];
  serverEntryPath: string;
  exists: boolean;
  sidecarUrl: string;
}

export interface McpPromptExample {
  id: string;
  title: string;
  workflow: "drama" | "creative";
  prompt: string;
}

export interface McpConfigSnapshot {
  sidecarUrl: string;
  runtime: McpRuntimeInfo;
  toolCount: number;
  tools: McpToolCatalogItem[];
  antigravity: {
    configPath: string;
    exists: boolean;
    installed: boolean;
    serverName: string;
    jsonSnippet: string;
  };
  codex: {
    configPath: string;
    exists: boolean;
    installed: boolean;
    serverName: string;
    tomlSnippet: string;
  };
  promptExamples: McpPromptExample[];
}

export interface McpInstallResult {
  ok: true;
  target: McpClientTarget;
  configPath: string;
  serverName: string;
  snapshot: McpConfigSnapshot;
}
