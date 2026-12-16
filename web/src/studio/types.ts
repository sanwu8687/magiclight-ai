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

export interface StudioProject {
  project_code: string;
  project_name: string;
  nas_root_path: string;
  project_dir: string;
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
  category: "character" | "scene" | "prop" | "patch_anchor";
  tag_name: string;
  script_alias: string | null;
  voice_profile: string | null;
  rel_path: string | null;
  abs_path: string | null;
  file_md5: string | null;
  resolution: string | null;
  status: "READY" | "MISSING" | "EXEMPT";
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

export interface StudioGlobalSettings {
  defaultNasRoot: string;
  defaultAspectRatio: "9:16" | "16:9" | "3:4" | "1:1";
  defaultCapacity: 15 | 30;
  defaultVideoModel: string;
  defaultResolution: "480P" | "720P" | "1080P";
  defaultTakesPerGroup: number;
  creditCeilingPerTake: number;
  defaultLlmProviderId: string;
  codexModel: string;
  codexReasoningEffort: "low" | "medium" | "high";
  dreaminaCliPath: string;
  ffmpegPath: string;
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
