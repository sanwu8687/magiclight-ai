export type GateStage =
  | "STAGE_0_INIT"
  | "STAGE_1_ASSETS_LOCKED"
  | "STAGE_2_PROMPTS_LOCKED"
  | "STAGE_3_TAKES_READY"
  | "STAGE_4_TAKES_READY" // backward guard unused; actual enum below
  | "STAGE_4_ROUGH_BUILT";

export type NodeStatus =
  | "LOCKED"
  | "RUNNING"
  | "SYNCED"
  | "DIRTY"
  | "BLOCKED"
  | "AWAITING_APPROVAL";

export type WorkspaceMode = "creative" | "drama";
export type CreativeSourceType = "VIDEO_REMIX" | "SCRIPT_EXTEND" | "MANUAL_BRIEF" | "DRAMA_EPISODE";
export type VideoGenMode = "multimodal_ref" | "first_frame" | "first_last_frame";
export type AssetLayer = "master" | "recipe" | "derived";

export type AssetCategory =
  | "character"
  | "product"
  | "scene"
  | "prop"
  | "style_ref"
  | "keyframe"
  | "video_frame"
  | "patch_anchor"
  | "audio_bgm";
export type AssetStatus = "READY" | "MISSING" | "EXEMPT";
export type TakeStatus = "PENDING" | "SUBMITTED" | "AWAITING_APPROVAL" | "COMPLETED" | "FAILED";
export type TimelineRole = "MAIN_V1" | "STANDBY_TRACK" | "DISCARDED";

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
  recommended_asset_categories: AssetCategory[];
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

export interface CreativeTemplateRow {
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

export interface ContextSignal {
  code: string;
  level: "error" | "warn" | "info";
  group?: string;
  shot?: number;
  target?: string;
  msg: string;
}

export interface ProjectRow {
  project_code: string;
  project_name: string;
  nas_root_path: string;
  workspace_mode: WorkspaceMode;
  default_category: string;
  aspect_ratio: string;
  resolution: string;
  fps: number;
  default_capacity: 15 | 30;
  default_model: string;
  default_takes_per_group: number;
  credit_ceiling_per_take: number;
  status: "PREPARING" | "IN_PRODUCTION" | "POST_FINISHING" | "ARCHIVED";
  created_at: string;
  updated_at: string;
}

export interface EpisodeRow {
  ep_uid: string;
  project_code: string;
  episode_id: string;
  episode_num: number;
  title: string | null;
  category_id: string;
  source_type: CreativeSourceType;
  source_video_path: string | null;
  blueprint_json: string | null;
  template_id: string | null;
  script_md5: string | null;
  script_word_count: number;
  capacity_override: 15 | 30 | null;
  dreamina_canvas_id: string | null;
  current_gate: string;
  rough_cut_duration_sec: number;
  updated_at: string;
}

export interface AssetRow {
  asset_uid: string;
  project_code: string;
  episode_id: string | null;
  category: AssetCategory;
  asset_layer: AssetLayer;
  tag_name: string;
  script_alias: string | null;
  voice_profile: string | null;
  rel_path: string | null;
  file_md5: string | null;
  resolution: string | null;
  status: AssetStatus;
  parent_asset_uids: string;
  remix_mode: string | null;
  remix_prompt: string | null;
  updated_at: string;
}

export interface GroupBinding {
  name: string;
  tag: string;
  duty: string;
  file?: string;
  asset_uid?: string;
  file_md5?: string | null;
  abs_path?: string;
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

export interface DrawGroupRow {
  group_uid: string;
  ep_uid: string;
  gid: string;
  order_index: number;
  parent_group_uid: string | null;
  seconds: number;
  aspect: string;
  model: string;
  resolution: string;
  video_mode: VideoGenMode;
  keyframe_asset_uid: string | null;
  endframe_asset_uid: string | null;
  source_clip_json: string | null;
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

export interface VideoTakeRow {
  take_uid: string;
  group_uid: string;
  take_num: number;
  rel_file_path: string | null;
  dreamina_node_id: string | null;
  dreamina_submit_id: string | null;
  dreamina_resource_id: string | null;
  actual_duration_sec: number | null;
  trim_in_sec: number;
  trim_out_sec: number | null;
  is_recommended: number;
  timeline_role: TimelineRole;
  is_stale: number;
  status: TakeStatus;
  error_message: string | null;
  variant_key?: string | null;
  variant_label?: string | null;
  variant_meta_json?: string | null;
  created_at: string;
}

export interface MatrixFissionVariantInput {
  name: string;
  replacements: Array<{ fromTag: string; toAssetUid: string }>;
  targetLanguage?: string;
  hookOverride?: string;
  styleOverride?: string;
  takesCount?: number;
  harmonizeOutfit?: boolean;
}

export interface JobRow {
  job_id: string;
  type: string;
  ep_uid: string | null;
  group_uid: string | null;
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED";
  progress_json: string;
  log_text: string;
  error: string | null;
  category?: TaskCategory;
  title?: string;
  project_code?: string | null;
  progress_pct?: number;
  stage_detail?: string;
  target_tab?: number | null;
  result_json?: string | null;
  cancel_requested?: number;
  finished_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReviewTicketRow {
  ticket_id: string;
  ep_uid: string;
  group_uid: string | null;
  timecode: string | null;
  reason_category: "DRAW_DEFECT" | "TAIL_PATCH_15S" | "PROMPT_ISSUE" | "ASSET_MISSING" | "EDIT_PACING";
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

export interface LlmProviderInfo {
  id: string;
  kind: "codex" | "claude" | "antigravity" | "ollama" | "openai_compatible" | "anthropic";
  label: string;
  model: string;
  available: boolean;
  reason?: string;
  baseUrl?: string;
  envKeyName?: string;
}

export interface ProjectScriptEpisodeRow {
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
