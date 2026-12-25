// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getTasks: vi.fn(),
  cancelTask: vi.fn(),
  clearCompletedTasks: vi.fn(),
  startEngineDeploy: vi.fn(),
  getProject: vi.fn(),
  getEpisode: vi.fn(),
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
  isAsyncTaskResult: (res: unknown) =>
    Boolean(res && typeof res === "object" && (res as { async?: boolean }).async === true),
}));

import { useStudioStore } from "../store/useStudioStore";
import type { StudioProject, TaskCenterSnapshot } from "../types";
import { TaskCenterDrawer } from "./TaskCenterDrawer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleProject: StudioProject = {
  project_code: "CR26",
  project_name: "测试项目",
  nas_root_path: "F:/AI/Projects/CR26",
  workspace_mode: "creative",
  default_category: "drama_promo",
  aspect_ratio: "9:16",
  resolution: "480P",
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

const sampleSnapshot: TaskCenterSnapshot = {
  summary: { running: 1, queued: 0, succeeded: 1, failed: 0, cancelled: 0, pending_actions: 1 },
  tasks: [
    {
      task_id: "JOB_RUN_1",
      source: "job",
      type: "SCRIPT_IDEATE",
      category: "CREATIVE_PLAN",
      category_label: "创意策划",
      title: "[CR01] AI 剧本发散创意提案",
      project_code: "CR26",
      ep_uid: "CR26_CR01",
      episode_id: "CR01",
      group_uid: null,
      status: "RUNNING",
      effective_status: "RUNNING",
      progress_pct: 45,
      stage_detail: "正在发散 4 组提案（已接收 320 字）",
      target_tab: 2,
      can_cancel: true,
      cancel_requested: false,
      error: null,
      logs: [],
      created_at: "2026-12-25T07:00:00Z",
      updated_at: "2026-12-25T07:00:10Z",
      finished_at: null,
    },
    {
      task_id: "JOB_DONE_2",
      source: "job",
      type: "COMPILE_PROMPTS",
      category: "STORYBOARD_PROMPT",
      category_label: "分镜与提示词",
      title: "[CR01] AI 精修编译 Seedance 提示词",
      project_code: "CR26",
      ep_uid: "CR26_CR01",
      episode_id: "CR01",
      group_uid: null,
      status: "SUCCEEDED",
      effective_status: "SUCCEEDED",
      progress_pct: 100,
      stage_detail: "执行完成",
      target_tab: 3,
      can_cancel: false,
      cancel_requested: false,
      error: null,
      logs: [],
      created_at: "2026-12-25T06:58:00Z",
      updated_at: "2026-12-25T06:59:00Z",
      finished_at: "2026-12-25T06:59:00Z",
    },
  ],
  action_items: [
    {
      action_id: "action_vlm_deploy",
      category: "MODEL_ENV",
      severity: "info",
      title: "可安装本地视觉模型：qwen2.5vl:3b",
      description: "通过 ModelScope 国内镜像一键安装",
      action_type: "deploy_engine",
      action_label: "一键镜像部署",
      engine_id: "vlm_ollama_qwen25vl_3b",
      engine_type: "vlm",
      dismissible: true,
    },
  ],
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
  apiMocks.getTasks.mockResolvedValue(sampleSnapshot);
  apiMocks.cancelTask.mockResolvedValue({ ok: true, task_id: "JOB_RUN_1" });
  apiMocks.clearCompletedTasks.mockResolvedValue({ ok: true, deleted: 1 });
  apiMocks.startEngineDeploy.mockResolvedValue({
    job_id: "deploy_abc",
    engine_id: "vlm_ollama_qwen25vl_3b",
    deploy_id: "ollama_qwen25vl_3b",
    title: "Qwen2.5-VL 3B",
    mirror: "cn",
    status: "RUNNING",
    progress_pct: 5,
    stage_detail: "正在部署",
    logs: [],
    error: null,
    started_at: "2026-12-25T07:01:00Z",
    finished_at: null,
  });
  apiMocks.getEpisode.mockResolvedValue({
    project: sampleProject,
    episode: { ep_uid: "CR26_CR01", episode_id: "CR01" },
    assets: [],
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
    activeProject: sampleProject,
    taskCenterOpen: true,
    taskCenterExpanded: false,
    taskCenterSnapshot: sampleSnapshot,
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

it("renders categorized tasks + model install action items, filters categories, cancels jobs, and triggers deploy", async () => {
  await act(async () => {
    root.render(<TaskCenterDrawer />);
  });
  await flushMicrotasks();

  expect(container.textContent).toContain("全局任务中心");
  expect(container.textContent).toContain("可安装本地视觉模型：qwen2.5vl:3b");
  expect(container.textContent).toContain("[CR01] AI 剧本发散创意提案");
  expect(container.textContent).toContain("[CR01] AI 精修编译 Seedance 提示词");

  // Trigger one-click mirror deploy from action item
  const deployBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("一键镜像部署"),
  );
  expect(deployBtn).toBeTruthy();
  await act(async () => {
    deployBtn!.click();
  });
  await flushMicrotasks();
  expect(apiMocks.startEngineDeploy).toHaveBeenCalledWith("vlm_ollama_qwen25vl_3b", { mirror: "cn" });

  // Filter by category "分镜与提示词"
  const catBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.trim() === "分镜与提示词",
  );
  await act(async () => {
    catBtn!.click();
  });
  expect(container.textContent).not.toContain("[CR01] AI 剧本发散创意提案");
  expect(container.textContent).toContain("[CR01] AI 精修编译 Seedance 提示词");

  // Switch back to all and cancel running task
  const allBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.trim() === "全部类型",
  );
  await act(async () => {
    allBtn!.click();
  });
  const cancelBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.trim() === "取消",
  );
  expect(cancelBtn).toBeTruthy();
  await act(async () => {
    cancelBtn!.click();
  });
  await flushMicrotasks();
  expect(apiMocks.cancelTask).toHaveBeenCalledWith("JOB_RUN_1");
});
