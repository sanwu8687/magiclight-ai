// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  startAutopilot: vi.fn(),
  listAutopilotRuns: vi.fn(),
  resumeAutopilotRun: vi.fn(),
  cancelAutopilotRun: vi.fn(),
  getProject: vi.fn(),
  getEpisode: vi.fn(),
  getBatchStatus: vi.fn(),
  getCreativeBatchStatus: vi.fn(),
  listProjectScriptLibrary: vi.fn(),
  listProjects: vi.fn(),
  health: vi.fn(),
  getLlmProviders: vi.fn(),
  refreshLlmProviders: vi.fn(),
  getLocalAiTools: vi.fn(),
  getDreaminaStatus: vi.fn(),
  listCreativeCategories: vi.fn(),
  listCreativeTemplates: vi.fn(),
  listTickets: vi.fn(),
  listJobs: vi.fn(),
}));

vi.mock("../api", () => ({
  SIDECAR_BASE: "http://127.0.0.1:17890",
  studioApi: apiMocks,
  subscribeStudioEvents: vi.fn(() => () => {}),
}));

import { useStudioStore } from "../store/useStudioStore";
import type { AutopilotRunState, StudioEpisode, StudioProject } from "../types";
import { AutopilotDrawer } from "./AutopilotDrawer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleProject: StudioProject = {
  project_code: "CR26",
  project_name: "AI创意视频项目",
  nas_root_path: "F:/AI/Projects/CR26",
  workspace_mode: "creative",
  default_category: "drama_promo",
  aspect_ratio: "9:16",
  resolution: "1080p",
  fps: 24,
  default_capacity: 30,
  default_model: "Seedance 2.5",
  default_takes_per_group: 1,
  credit_ceiling_per_take: 100,
  total_episodes: 2,
  status: "IN_PRODUCTION",
  created_at: "2026-12-24T00:00:00Z",
  updated_at: "2026-12-24T00:00:00Z",
};

const sampleEpisodes: StudioEpisode[] = [
  {
    ep_uid: "ep-uid-1",
    project_code: "CR26",
    episode_id: "CR01",
    episode_num: 1,
    title: "她被卖进豪华酒店",
    source_type: "SCRIPT_EXTEND",
    category_id: "drama_promo",
    capacity_override: null,
    status: "DRAFT",
    assets_locked: 0,
    prompts_locked: 0,
    dirty: 0,
    blocked_groups_count: 0,
    groups_count: 0,
    updated_at: "2026-12-24T00:00:00Z",
  },
  {
    ep_uid: "ep-uid-2",
    project_code: "CR26",
    episode_id: "CR02",
    episode_num: 2,
    title: "走廊救援",
    source_type: "MANUAL_BRIEF",
    category_id: "drama_promo",
    capacity_override: null,
    status: "DRAFT",
    assets_locked: 0,
    prompts_locked: 0,
    dirty: 0,
    blocked_groups_count: 0,
    groups_count: 2,
    updated_at: "2026-12-24T00:00:00Z",
  },
];

let root: Root;
let container: HTMLDivElement;

function resetMocks() {
  vi.clearAllMocks();
  apiMocks.listAutopilotRuns.mockResolvedValue({ active: null, latest: null, runs: [] });
  apiMocks.getProject.mockResolvedValue({
    project: sampleProject,
    episodes: sampleEpisodes,
    global_assets: [],
  });
  apiMocks.getEpisode.mockResolvedValue({
    project: sampleProject,
    episode: sampleEpisodes[0],
    assets: [],
    groups: [],
    takes: [],
    bundle_path: null,
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  resetMocks();
  useStudioStore.setState({
    sidecarOnline: true,
    studioShellActive: true,
    studioPage: "workspace",
    activeTab: 2,
    mainMode: "episode",
    activeProject: sampleProject,
    projectEpisodes: sampleEpisodes,
    scriptEpisodes: [],
    globalAssets: [],
    creativeCategories: [{ id: "drama_promo", name: "短剧宣发 / 投流爆款" }],
    llmSnapshot: { selectedId: "codex-cli", providers: [] },
    autopilotDrawerOpen: false,
    autopilotRun: null,
    autopilotRuns: [],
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

it("dispatches existing_episodes Autopilot run with default canvas_draft checkpoint and maxTotalCredits 1500", async () => {
  const createdRun: AutopilotRunState = {
    run_id: "ap-run-1",
    project_code: "CR26",
    source: "existing_episodes",
    stop_at: "canvas_draft",
    status: "RUNNING",
    max_total_credits: 1500,
    spent_credits_est: 0,
    total_items: 1,
    completed_items: 0,
    failed_items: 0,
    cancel_requested: false,
    started_at: "2026-12-25T04:00:00Z",
    finished_at: null,
    params_snapshot: {},
    items: [
      {
        ep_uid: "ep-uid-1",
        episode_id: "CR01",
        title: "她被卖进豪华酒店",
        status: "RUNNING",
        reached_stage: "storyboard",
        stage_detail: "正在生成分镜与自动选角",
        estimated_credits: 0,
        updated_at: "2026-12-25T04:00:01Z",
      },
    ],
  };

  apiMocks.startAutopilot.mockResolvedValue(createdRun);
  apiMocks.listAutopilotRuns
    .mockResolvedValueOnce({ active: null, latest: null, runs: [] })
    .mockResolvedValue({ active: createdRun, latest: createdRun, runs: [createdRun] });

  useStudioStore.setState({ autopilotDrawerOpen: true });
  await act(async () => {
    root.render(<AutopilotDrawer />);
  });
  await flushMicrotasks();

  const submitBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("启动 AI Autopilot"),
  );
  expect(submitBtn).toBeDefined();
  expect(submitBtn?.disabled).toBe(false);

  await act(async () => {
    submitBtn!.click();
  });
  await flushMicrotasks();

  expect(apiMocks.startAutopilot).toHaveBeenCalledTimes(1);
  expect(apiMocks.startAutopilot).toHaveBeenCalledWith("CR26", {
    source: "existing_episodes",
    epUids: ["ep-uid-1"],
    categoryId: "drama_promo",
    dialogueLanguage: "中文",
    targetTotalSeconds: 30,
    concurrency: 2,
    stopAt: "canvas_draft",
    maxTotalCredits: 1500,
    generateMissingAssets: true,
    stripGlossesBeforeCanvas: true,
    providerId: "codex-cli",
    extraInstruction: undefined,
  });
});

it("displays AWAITING_APPROVAL budget fuse run and calls resumeAutopilotRun on approval", async () => {
  const pausedRun: AutopilotRunState = {
    run_id: "ap-run-budget",
    project_code: "CR26",
    source: "existing_episodes",
    stop_at: "video_submitted",
    status: "AWAITING_APPROVAL",
    max_total_credits: 300,
    spent_credits_est: 250,
    total_items: 2,
    completed_items: 1,
    failed_items: 0,
    cancel_requested: false,
    started_at: "2026-12-25T04:00:00Z",
    finished_at: null,
    params_snapshot: {},
    items: [
      {
        ep_uid: "ep-uid-1",
        episode_id: "CR01",
        title: "她被卖进豪华酒店",
        status: "DONE",
        reached_stage: "video_submitted",
        stage_detail: "已提交即梦出片",
        estimated_credits: 250,
        updated_at: "2026-12-25T04:01:00Z",
      },
      {
        ep_uid: "ep-uid-2",
        episode_id: "CR02",
        title: "走廊救援",
        status: "AWAITING_APPROVAL",
        reached_stage: "canvas_draft",
        stage_detail: "超出预算上限，等待人工审批",
        estimated_credits: 0,
        updated_at: "2026-12-25T04:01:05Z",
      },
    ],
  };

  apiMocks.listAutopilotRuns.mockResolvedValue({
    active: null,
    latest: pausedRun,
    runs: [pausedRun],
  });
  apiMocks.resumeAutopilotRun.mockResolvedValue({ ...pausedRun, status: "RUNNING" });

  useStudioStore.setState({
    autopilotDrawerOpen: true,
    autopilotRun: pausedRun,
    autopilotRuns: [pausedRun],
  });

  await act(async () => {
    root.render(<AutopilotDrawer />);
  });
  await flushMicrotasks();

  expect(container.textContent).toContain("250 / 300");
  expect(container.textContent).toContain("走廊救援");
  expect(container.textContent).toContain("触发预算上限（待审批）");

  const approveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("审批放行并继续"),
  );
  expect(approveBtn).toBeDefined();

  await act(async () => {
    approveBtn!.click();
  });
  await flushMicrotasks();

  expect(apiMocks.resumeAutopilotRun).toHaveBeenCalledTimes(1);
  expect(apiMocks.resumeAutopilotRun).toHaveBeenCalledWith("ap-run-budget", {
    nextStopAt: "video_submitted",
    maxTotalCredits: 750,
  });
});

it("calls cancelAutopilotRun when clicking 终止任务 on a RUNNING run", async () => {
  const runningRun: AutopilotRunState = {
    run_id: "ap-run-running",
    project_code: "CR26",
    source: "existing_episodes",
    stop_at: "canvas_draft",
    status: "RUNNING",
    max_total_credits: 1500,
    spent_credits_est: 0,
    total_items: 1,
    completed_items: 0,
    failed_items: 0,
    cancel_requested: false,
    started_at: "2026-12-25T04:00:00Z",
    finished_at: null,
    params_snapshot: {},
    items: [
      {
        ep_uid: "ep-uid-1",
        episode_id: "CR01",
        title: "她被卖进豪华酒店",
        status: "RUNNING",
        reached_stage: "prompts",
        stage_detail: "正在编译 Seedance 提示词",
        estimated_credits: 0,
        updated_at: "2026-12-25T04:00:30Z",
      },
    ],
  };

  apiMocks.listAutopilotRuns.mockResolvedValue({
    active: runningRun,
    latest: runningRun,
    runs: [runningRun],
  });
  apiMocks.cancelAutopilotRun.mockResolvedValue({
    ...runningRun,
    cancel_requested: true,
    status: "CANCELLED",
  });

  useStudioStore.setState({
    autopilotDrawerOpen: true,
    autopilotRun: runningRun,
    autopilotRuns: [runningRun],
  });

  await act(async () => {
    root.render(<AutopilotDrawer />);
  });
  await flushMicrotasks();

  const cancelBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes("终止任务"),
  );
  expect(cancelBtn).toBeDefined();

  await act(async () => {
    cancelBtn!.click();
  });
  await flushMicrotasks();

  expect(apiMocks.cancelAutopilotRun).toHaveBeenCalledTimes(1);
  expect(apiMocks.cancelAutopilotRun).toHaveBeenCalledWith("ap-run-running");
});
