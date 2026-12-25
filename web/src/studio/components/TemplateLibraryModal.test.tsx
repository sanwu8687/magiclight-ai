// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  listCreativeTemplates: vi.fn(),
  remixProjectFromTemplate: vi.fn(),
  remixEpisodeFromTemplate: vi.fn(),
  deleteCreativeTemplate: vi.fn(),
  listGlobalAssets: vi.fn(),
  listProjectScriptLibrary: vi.fn(),
  getProject: vi.fn(),
  getEpisode: vi.fn(),
  listProjects: vi.fn(),
  health: vi.fn(),
  getLlmProviders: vi.fn(),
  refreshLlmProviders: vi.fn(),
  getLocalAiTools: vi.fn(),
  getDreaminaStatus: vi.fn(),
  listCreativeCategories: vi.fn(),
  listTickets: vi.fn(),
  listJobs: vi.fn(),
  getTasks: vi.fn().mockResolvedValue({
    summary: { running: 0, queued: 0, succeeded: 0, failed: 0, cancelled: 0, pending_actions: 0 },
    tasks: [],
    action_items: [],
  }),
}));

vi.mock("../api", () => ({
  SIDECAR_BASE: "http://127.0.0.1:17890",
  studioApi: apiMocks,
  subscribeStudioEvents: vi.fn(() => () => {}),
  isAsyncTaskResult: (res: unknown) =>
    Boolean(res && typeof res === "object" && (res as { async?: boolean }).async === true),
}));

import { useStudioStore } from "../store/useStudioStore";
import type { CreativeTemplateItem, StudioAsset, StudioProject } from "../types";
import { TemplateLibraryModal } from "./TemplateLibraryModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleProject: StudioProject = {
  project_code: "CR26",
  project_name: "AI创意视频项目",
  nas_root_path: "F:/AI/Projects/CR26",
  workspace_mode: "creative",
  default_category: "drama_promo",
  aspect_ratio: "9:16",
  resolution: "720p",
  fps: 24,
  default_capacity: 30,
  default_model: "dreamina_happywan",
  default_takes_per_group: 1,
  credit_ceiling_per_take: 100,
  total_episodes: 1,
  status: "IN_PRODUCTION",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

const sampleTemplate: CreativeTemplateItem = {
  template_uid: "tpl-001",
  category_id: "drama_promo",
  name: "豪门撕婚反转模板",
  description: "前3秒强冲突接极速推镜",
  source_video_path: null,
  tags_json: "[]",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
  blueprint_json: JSON.stringify({
    category_id: "drama_promo",
    source_type: "VIDEO_REMIX",
    title: "豪门撕婚反转模板",
    hook: "开场3秒撕毁婚约",
    style_dna: "写实电影质感",
    dialogue_language: "中文",
    replaceable_slots: [{ slot: "角色:女主", role: "核心反转女主", default_tag: "旧女主" }],
    beats: [
      {
        gid: "G1",
        seconds: 25,
        title: "当众退婚",
        visual_desc: "@旧女主 撕毁婚约",
        camera_move: "推进特写",
        audio_narration: "退婚！",
        keyframe_prompt: "",
        video_prompt: "",
      },
    ],
  }),
};

const sampleAsset: StudioAsset = {
  asset_uid: "ast-1",
  project_code: "CR26",
  episode_id: null,
  category: "character",
  asset_layer: "GLOBAL_MOTHER",
  tag_name: "新女主-红衣",
  script_alias: "新女主",
  voice_profile: null,
  rel_path: "_global_assets/characters/new_girl.png",
  file_md5: "abc123",
  resolution: "1024x1024",
  status: "READY",
  parent_asset_uids: "[]",
  remix_mode: null,
  remix_prompt: null,
  updated_at: "2026-12-25T00:00:00Z",
};

let root: Root;
let container: HTMLDivElement;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.listCreativeTemplates.mockResolvedValue([sampleTemplate]);
  apiMocks.remixProjectFromTemplate.mockResolvedValue({
    ok: true,
    episode: {
      ep_uid: "CR26_CR09",
      project_code: "CR26",
      episode_id: "CR09",
      episode_num: 9,
      title: "二创成片",
      source_type: "SCRIPT_EXTEND",
      category_id: "drama_promo",
      capacity_override: null,
      status: "DRAFT",
      assets_locked: 0,
      prompts_locked: 0,
      dirty: 0,
      blocked_groups_count: 0,
      groups_count: 1,
      updated_at: "2026-12-25T00:00:00Z",
    },
    blueprint: {},
    groups: [],
    usedProviderId: "codex",
    template: sampleTemplate,
  });
  apiMocks.getProject.mockResolvedValue({
    project: sampleProject,
    episodes: [],
    global_assets: [sampleAsset],
  });
  apiMocks.getEpisode.mockResolvedValue({
    project: sampleProject,
    episode: {
      ep_uid: "CR26_CR09",
      project_code: "CR26",
      episode_id: "CR09",
      episode_num: 9,
      title: "二创成片",
      source_type: "SCRIPT_EXTEND",
      category_id: "drama_promo",
      capacity_override: null,
      status: "DRAFT",
      assets_locked: 0,
      prompts_locked: 0,
      dirty: 0,
      blocked_groups_count: 0,
      groups_count: 1,
      updated_at: "2026-12-25T00:00:00Z",
    },
    assets: [sampleAsset],
    groups: [],
    takes: [],
    bundle_path: null,
  });

  useStudioStore.setState({
    sidecarOnline: true,
    studioShellActive: true,
    studioPage: "workspace",
    activeTab: 2,
    mainMode: "episode",
    projects: [sampleProject],
    activeProject: sampleProject,
    projectEpisodes: [],
    scriptEpisodes: [
      {
        script_ep_uid: "se-1",
        project_code: "CR26",
        episode_num: 1,
        episode_label: "第01集",
        title: "退婚夜",
        content: "剧情内容",
        word_count: 120,
        scene_count: 1,
        characters_json: "[]",
        hook_score: 88,
        tags_json: "[]",
        summary: "退婚夜冲突",
        updated_at: "2026-12-25T00:00:00Z",
      },
    ],
    globalAssets: [sampleAsset],
    creativeCategories: [{ id: "drama_promo", name: "短剧宣发 / 投流爆款", short_name: "短剧宣发", badge_color: "#F59E0B", description: "", default_shot_seconds: 25, allowed_shot_seconds: [25, 30], default_video_mode: "multimodal_ref", prefer_keyframe_first: true }],
    creativeTemplates: [sampleTemplate],
    llmSnapshot: { updatedAt: "", selectedId: "codex", providers: [] },
    errorBanner: null,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

it("renders extracted template slots, allows script + mode selection, and invokes remixProjectFromTemplate", async () => {
  const onClose = vi.fn();
  const onApplied = vi.fn();

  await act(async () => {
    root.render(<TemplateLibraryModal open={true} onClose={onClose} onApplied={onApplied} />);
  });
  await flushMicrotasks();

  expect(container.textContent).toContain("豪门撕婚反转模板");
  expect(container.textContent).toContain("角色:女主");
  expect(container.textContent).toContain("@新女主-红衣");
  expect(container.textContent).toContain("第01集 (88分)");

  // Pick script episode 1
  const epBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("第01集 (88分)"),
  );
  expect(epBtn).toBeTruthy();
  await act(async () => {
    epBtn!.click();
  });

  // Trigger AI Remix submission
  const submitBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("基于此模板 AI 二创并进入第 3 步"),
  );
  expect(submitBtn).toBeTruthy();
  await act(async () => {
    submitBtn!.click();
  });
  await flushMicrotasks();

  expect(apiMocks.remixProjectFromTemplate).toHaveBeenCalledWith(
    "CR26",
    expect.objectContaining({
      templateUid: "tpl-001",
      mode: "ai_remix",
      scriptEpisodeNums: [1],
      storyboardOnly: true,
    }),
  );
  expect(onApplied).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});
