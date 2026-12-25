PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

-- 1. 剧目/创意项目立项主表
CREATE TABLE IF NOT EXISTS projects (
    project_code TEXT PRIMARY KEY,
    project_name TEXT NOT NULL,
    nas_root_path TEXT NOT NULL,
    workspace_mode TEXT NOT NULL DEFAULT 'drama' CHECK(workspace_mode IN ('creative', 'drama')),
    default_category TEXT NOT NULL DEFAULT 'drama_series',
    aspect_ratio TEXT NOT NULL DEFAULT '9:16',
    resolution TEXT NOT NULL DEFAULT '480P',
    fps INTEGER NOT NULL DEFAULT 25,
    default_capacity INTEGER NOT NULL DEFAULT 30 CHECK(default_capacity IN (15, 30)),
    default_model TEXT NOT NULL DEFAULT 'dreamina_happywan',
    default_takes_per_group INTEGER NOT NULL DEFAULT 1,
    credit_ceiling_per_take INTEGER NOT NULL DEFAULT 300,
    status TEXT NOT NULL DEFAULT 'IN_PRODUCTION' CHECK(status IN ('PREPARING', 'IN_PRODUCTION', 'POST_FINISHING', 'ARCHIVED')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. 分集/创意单总控与门禁进度表
CREATE TABLE IF NOT EXISTS episodes (
    ep_uid TEXT PRIMARY KEY,
    project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
    episode_id TEXT NOT NULL,
    episode_num INTEGER NOT NULL,
    title TEXT,
    category_id TEXT NOT NULL DEFAULT 'drama_series',
    source_type TEXT NOT NULL DEFAULT 'DRAMA_EPISODE' CHECK(source_type IN ('VIDEO_REMIX', 'SCRIPT_EXTEND', 'MANUAL_BRIEF', 'DRAMA_EPISODE')),
    source_video_path TEXT,
    blueprint_json TEXT,
    template_id TEXT,
    script_md5 TEXT,
    script_word_count INTEGER DEFAULT 0,
    capacity_override INTEGER CHECK(capacity_override IN (15, 30)),
    dreamina_canvas_id TEXT,
    current_gate TEXT NOT NULL DEFAULT 'STAGE_0_INIT' CHECK(current_gate IN (
        'STAGE_0_INIT',
        'STAGE_1_ASSETS_LOCKED',
        'STAGE_2_PROMPTS_LOCKED',
        'STAGE_3_TAKES_READY',
        'STAGE_4_ROUGH_BUILT'
    )),
    rough_cut_duration_sec REAL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(project_code, episode_id)
);

-- 3. 三层物理资产与血缘表（母体 master / 配方 recipe / 派生 derived）
CREATE TABLE IF NOT EXISTS assets (
    asset_uid TEXT PRIMARY KEY,
    project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
    episode_id TEXT,
    category TEXT NOT NULL CHECK(category IN ('character', 'product', 'scene', 'prop', 'style_ref', 'keyframe', 'video_frame', 'patch_anchor', 'audio_bgm')),
    asset_layer TEXT NOT NULL DEFAULT 'master' CHECK(asset_layer IN ('master', 'recipe', 'derived')),
    tag_name TEXT NOT NULL,
    script_alias TEXT,
    voice_profile TEXT,
    rel_path TEXT,
    file_md5 TEXT,
    resolution TEXT,
    status TEXT NOT NULL DEFAULT 'READY' CHECK(status IN ('READY', 'MISSING', 'EXEMPT')),
    parent_asset_uids TEXT NOT NULL DEFAULT '[]',
    remix_mode TEXT,
    remix_prompt TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 4. 即梦画布上传资产缓存（同画布+同MD5仅上传一次）
CREATE TABLE IF NOT EXISTS asset_nodes (
    file_md5 TEXT NOT NULL,
    canvas_id TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    node_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (file_md5, canvas_id)
);

-- 5. 提示词抽卡单元表（每个 G 组 = 一张抽卡单）
CREATE TABLE IF NOT EXISTS draw_groups (
    group_uid TEXT PRIMARY KEY,
    ep_uid TEXT NOT NULL REFERENCES episodes(ep_uid) ON DELETE CASCADE,
    gid TEXT NOT NULL,
    order_index REAL NOT NULL,
    parent_group_uid TEXT REFERENCES draw_groups(group_uid),
    seconds REAL NOT NULL DEFAULT 15,
    aspect TEXT NOT NULL DEFAULT '9:16',
    model TEXT NOT NULL DEFAULT 'dreamina_happywan',
    resolution TEXT NOT NULL DEFAULT '480P',
    video_mode TEXT NOT NULL DEFAULT 'multimodal_ref' CHECK(video_mode IN ('multimodal_ref', 'first_frame', 'first_last_frame')),
    keyframe_asset_uid TEXT,
    endframe_asset_uid TEXT,
    source_clip_json TEXT,
    bindings_json TEXT NOT NULL DEFAULT '[]',
    shots_json TEXT NOT NULL DEFAULT '[]',
    prompt_text TEXT NOT NULL DEFAULT '',
    target_takes INTEGER NOT NULL DEFAULT 1,
    h_group TEXT,
    h_draw_recorded TEXT,
    status TEXT NOT NULL DEFAULT 'LOCKED' CHECK(status IN (
        'LOCKED',
        'RUNNING',
        'SYNCED',
        'DIRTY',
        'BLOCKED',
        'AWAITING_APPROVAL'
    )),
    dirty_reason TEXT,
    signals_json TEXT NOT NULL DEFAULT '[]',
    human_locked INTEGER NOT NULL DEFAULT 0,
    credit_quote INTEGER,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 6. 即梦抽卡落盘视频与剪辑选卡表
CREATE TABLE IF NOT EXISTS video_takes (
    take_uid TEXT PRIMARY KEY,
    group_uid TEXT NOT NULL REFERENCES draw_groups(group_uid) ON DELETE CASCADE,
    take_num INTEGER NOT NULL,
    rel_file_path TEXT,
    dreamina_node_id TEXT,
    dreamina_submit_id TEXT,
    dreamina_resource_id TEXT,
    actual_duration_sec REAL,
    trim_in_sec REAL DEFAULT 0.0,
    trim_out_sec REAL,
    is_recommended INTEGER DEFAULT 0,
    timeline_role TEXT NOT NULL DEFAULT 'STANDBY_TRACK' CHECK(timeline_role IN ('MAIN_V1', 'STANDBY_TRACK', 'DISCARDED')),
    is_stale INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'SUBMITTED', 'AWAITING_APPROVAL', 'COMPLETED', 'FAILED')),
    error_message TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 7. 后台任务队列与日志
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    ep_uid TEXT,
    group_uid TEXT,
    status TEXT NOT NULL DEFAULT 'RUNNING' CHECK(status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED')),
    progress_json TEXT NOT NULL DEFAULT '{}',
    log_text TEXT NOT NULL DEFAULT '',
    error TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 8. 审片打回工单表
CREATE TABLE IF NOT EXISTS review_tickets (
    ticket_id TEXT PRIMARY KEY,
    ep_uid TEXT NOT NULL REFERENCES episodes(ep_uid) ON DELETE CASCADE,
    group_uid TEXT REFERENCES draw_groups(group_uid),
    timecode TEXT,
    reason_category TEXT NOT NULL CHECK(reason_category IN (
        'DRAW_DEFECT',
        'TAIL_PATCH_15S',
        'PROMPT_ISSUE',
        'ASSET_MISSING',
        'EDIT_PACING'
    )),
    comment TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'RESOLVED')),
    defect_tags TEXT NOT NULL DEFAULT '[]',
    snapshot_path TEXT,
    original_prompt TEXT,
    suggested_prompt TEXT,
    source_take_uid TEXT,
    replacement_take_uid TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 9. 爆款创意模板库（来源1反推沉淀 / 跨创意单复用）
CREATE TABLE IF NOT EXISTS creative_templates (
    template_uid TEXT PRIMARY KEY,
    category_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    source_video_path TEXT,
    blueprint_json TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 10. 项目级全集剧本库（智能分集拆解与自动化+LLM选集索引）
CREATE TABLE IF NOT EXISTS project_script_episodes (
    script_ep_uid TEXT PRIMARY KEY,
    project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
    episode_num INTEGER NOT NULL,
    episode_label TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    word_count INTEGER NOT NULL DEFAULT 0,
    scene_count INTEGER NOT NULL DEFAULT 0,
    characters_json TEXT NOT NULL DEFAULT '[]',
    hook_score INTEGER NOT NULL DEFAULT 0,
    tags_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL DEFAULT '',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_episodes_proj ON episodes(project_code, episode_num);
CREATE INDEX IF NOT EXISTS idx_assets_proj_ep ON assets(project_code, episode_id);
CREATE INDEX IF NOT EXISTS idx_groups_ep ON draw_groups(ep_uid, order_index);
CREATE INDEX IF NOT EXISTS idx_takes_group ON video_takes(group_uid, take_num);
CREATE INDEX IF NOT EXISTS idx_tickets_ep ON review_tickets(ep_uid, status);
CREATE INDEX IF NOT EXISTS idx_templates_cat ON creative_templates(category_id);
CREATE INDEX IF NOT EXISTS idx_proj_script_eps_proj ON project_script_episodes(project_code, episode_num);
