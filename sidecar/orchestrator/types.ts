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

export type AssetCategory = "character" | "scene" | "prop" | "patch_anchor";
export type AssetStatus = "READY" | "MISSING" | "EXEMPT";
export type TakeStatus = "PENDING" | "SUBMITTED" | "AWAITING_APPROVAL" | "COMPLETED" | "FAILED";
export type TimelineRole = "MAIN_V1" | "STANDBY_TRACK" | "DISCARDED";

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
  tag_name: string;
  script_alias: string | null;
  voice_profile: string | null;
  rel_path: string | null;
  file_md5: string | null;
  resolution: string | null;
  status: AssetStatus;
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
  created_at: string;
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
  kind: "codex" | "antigravity" | "ollama" | "openai_compatible" | "anthropic";
  label: string;
  model: string;
  available: boolean;
  reason?: string;
  baseUrl?: string;
  envKeyName?: string;
}
