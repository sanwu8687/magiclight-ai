// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  listVideoAnalyses: vi.fn(),
  importVideoAnalyses: vi.fn(),
  batchQueueVideoAnalyses: vi.fn(),
  batchCreateEpisodesFromVideoAnalyses: vi.fn(),
  preprocessVideoAnalysis: vi.fn(),
  analyzeVideoAnalysis: vi.fn(),
  retranscribeVideoAnalysis: vi.fn(),
  recaptionVideoAnalysis: vi.fn(),
  patchVideoAnalysisSegments: vi.fn(),
  applyVideoAnalysisToEpisode: vi.fn(),
  saveTemplateFromVideoAnalysis: vi.fn(),
  deleteVideoAnalysis: vi.fn(),
  getTasks: vi.fn(),
  getProject: vi.fn(),
}));

vi.mock("../api", () => ({
  SIDECAR_BASE: "http://127.0.0.1:17890",
  studioApi: apiMocks,
  subscribeStudioEvents: vi.fn(() => () => {}),
  mediaStreamUrl: (p?: string | null) => (p ? `/mock-media?p=${encodeURIComponent(p)}` : ""),
  isAsyncTaskResult: (res: unknown) =>
    Boolean(res && typeof res === "object" && (res as { async?: boolean }).async === true),
}));

import { useStudioStore } from "../store/useStudioStore";
import type { ProjectVideoAnalysisItem, StudioProject } from "../types";
import { VideoLibraryPanel } from "./VideoLibraryPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sampleProject: StudioProject = {
  project_code: "VLIB",
  project_name: "视频反推测试项目",
  nas_root_path: "F:/AI/Projects/VLIB",
  workspace_mode: "creative",
  default_category: "drama_promo",
  aspect_ratio: "9:16",
  resolution: "480P",
  fps: 25,
  default_capacity: 30,
  default_model: "dreamina_happywan",
  default_takes_per_group: 1,
  credit_ceiling_per_take: 100,
  status: "IN_PRODUCTION",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
};

const sampleItems: ProjectVideoAnalysisItem[] = [
  {
    va_uid: "VA_1",
    project_code: "VLIB",
    title: "印尼语豪门对峙A",
    video_path: "F:/videos/a.mp4",
    file_hash: "h1",
    duration_sec: 28.5,
    resolution: "720x1280",
    cover_frame_path: "",
    contact_sheet_path: "",
    category_id: "drama_promo",
    status: "ANALYZED",
    analysis_meta: {
      video_path: "F:/videos/a.mp4",
      duration_sec: 28.5,
      resolution: "720x1280",
      contact_sheet_path: "",
      asr_status: "ok",
      asr_language: "id",
      asr_engine: "faster-whisper(small)",
      local_vision_status: "ok",
      local_vision_model: "qwen2.5vl:7b",
      local_vision_completed_count: 1,
      analyzed_at: "2026-12-25T08:00:00Z",
      segments: [
        {
          index: 1,
          start_sec: 0,
          end_sec: 4,
          duration_sec: 4,
          start_frame_path: "",
          mid_frame_path: "",
          transcript: "Kamu lihat apa?",
          visual_caption: "女主在豪宅泳池边与男子对峙",
          visual_model: "qwen2.5vl:7b",
        },
      ],
    },
    blueprint: {
      category_id: "drama_promo",
      source_type: "VIDEO_REMIX",
      title: "豪门泳池反转",
      hook: "开场悬念质问钩子",
      style_dna: "高情绪室内强冲突",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "泳池对峙",
          visual_desc: "近景推进对白",
          camera_move: "慢推",
          audio_narration: "Kamu lihat apa?",
          keyframe_prompt: "",
          video_prompt: "",
          bound_asset_tags: [],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    },
    vision_engine: "hybrid_local_ollama",
    used_provider_id: "ollama:qwen2.5vl:7b + codex",
    linked_ep_uids: [],
    last_job_id: null,
    last_error: null,
    created_at: "2026-12-25T08:00:00Z",
    updated_at: "2026-12-25T08:00:00Z",
  },
  {
    va_uid: "VA_2",
    project_code: "VLIB",
    title: "美妆带货参考B",
    video_path: "F:/videos/b.mp4",
    file_hash: "h2",
    duration_sec: 18,
    resolution: "720x1280",
    cover_frame_path: "",
    contact_sheet_path: "",
    category_id: "drama_promo",
    status: "PREPROCESSED",
    analysis_meta: {
      video_path: "F:/videos/b.mp4",
      duration_sec: 18,
      resolution: "720x1280",
      contact_sheet_path: "",
      asr_status: "no_audio",
      local_vision_status: "ok",
      local_vision_model: "qwen2.5vl:7b",
      local_vision_completed_count: 1,
      analyzed_at: "2026-12-25T08:05:00Z",
      segments: [
        {
          index: 1,
          start_sec: 0,
          end_sec: 6,
          duration_sec: 6,
          start_frame_path: "",
          mid_frame_path: "",
          transcript: "",
          visual_caption: "特写展示精华液滴管涂抹在手背",
          visual_model: "qwen2.5vl:7b",
        },
      ],
    },
    blueprint: null,
    vision_engine: "",
    used_provider_id: "",
    linked_ep_uids: [],
    last_job_id: null,
    last_error: null,
    created_at: "2026-12-25T08:05:00Z",
    updated_at: "2026-12-25T08:05:00Z",
  },
];

let container: HTMLDivElement;
let root: Root;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.listVideoAnalyses.mockResolvedValue({ items: sampleItems });
  apiMocks.batchQueueVideoAnalyses.mockResolvedValue({ ok: true, queuedCount: 1, tasks: [] });
  apiMocks.batchCreateEpisodesFromVideoAnalyses.mockResolvedValue({
    ok: true,
    createdEpisodes: [{ ep_uid: "EP_NEW_1", episode_id: "CR01" }],
    updatedItems: [],
  });
  apiMocks.getTasks.mockResolvedValue({
    summary: { running: 0, queued: 0, succeeded: 0, failed: 0, cancelled: 0, pending_actions: 0 },
    tasks: [],
    action_items: [],
  });
  apiMocks.getProject.mockResolvedValue({ project: sampleProject, episodes: [], global_assets: [] });

  useStudioStore.setState({
    activeProject: sampleProject,
    activeEpisodeUid: null,
    projectEpisodes: [],
    videoAnalyses: sampleItems,
    llmSnapshot: {
      updatedAt: "",
      selectedId: "codex",
      providers: [{ id: "codex", kind: "codex", label: "Codex", model: "gpt-5", available: true }],
    },
    localAiTools: {
      checkedAt: "",
      asr: {
        pythonAvailable: true,
        pythonVersion: "3.11.2",
        fasterWhisper: true,
        openaiWhisper: false,
        funasr: false,
        recommendedEngine: "faster-whisper (small)",
        cachedModels: ["small"],
        recommendedModelSize: "small",
      },
      ollama: {
        running: true,
        models: ["qwen2.5vl:7b", "qwen2.5vl:3b"],
        visionModels: ["qwen2.5vl:7b", "qwen2.5vl:3b"],
        defaultVisionModel: "qwen2.5vl:7b",
        recommendedReason: "GTX 1080 Ti 11GB 显存优选 qwen2.5vl:7b",
      },
      cli: {
        codexAvailable: true,
        codexLabel: "Codex CLI",
        antigravityAvailable: true,
        dreaminaAvailable: true,
      },
    },
    taskCenterSnapshot: null,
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

it("renders Project Video Analysis Library rows, switches selected group detail, queues batch analyze, and creates episodes", async () => {
  await act(async () => {
    root.render(<VideoLibraryPanel categoryId="drama_promo" selectedAssetUids={[]} />);
  });
  await flushMicrotasks();

  expect(container.textContent).toContain("印尼语豪门对峙A");
  expect(container.textContent).toContain("美妆带货参考B");
  expect(container.textContent).toContain("Hook: 开场悬念质问钩子");

  // Switching row shows second video group's segments
  const rowB = Array.from(container.querySelectorAll("tr")).find((tr) =>
    tr.textContent?.includes("美妆带货参考B"),
  );
  expect(rowB).toBeTruthy();
  await act(async () => {
    rowB!.click();
  });
  expect(container.textContent).toContain("反推组详情：美妆带货参考B");

  // Trigger "批量一键反推" on unfinished item VA_2
  const batchAnalyzeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("批量一键反推"),
  );
  expect(batchAnalyzeBtn).toBeTruthy();
  await act(async () => {
    batchAnalyzeBtn!.click();
  });
  await flushMicrotasks();
  expect(apiMocks.batchQueueVideoAnalyses).toHaveBeenCalledWith(
    "VLIB",
    expect.objectContaining({ vaUids: ["VA_2"], action: "analyze", visionEngine: "hybrid_local_ollama" }),
  );

  // Trigger "批量生成创意单" on analyzed unlinked item VA_1
  const createEpBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("批量生成创意单"),
  );
  expect(createEpBtn).toBeTruthy();
  await act(async () => {
    createEpBtn!.click();
  });
  await flushMicrotasks();
  expect(apiMocks.batchCreateEpisodesFromVideoAnalyses).toHaveBeenCalledWith(
    "VLIB",
    expect.objectContaining({ vaUids: ["VA_1"], categoryId: "drama_promo" }),
  );
});

it("dispatches minimal-video direct mode parameters when switching to direct_video card", async () => {
  await act(async () => {
    root.render(<VideoLibraryPanel categoryId="drama_promo" selectedAssetUids={[]} />);
  });
  await flushMicrotasks();

  const directBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("极简视频直发大模型（真动态反推）"),
  );
  expect(directBtn).toBeTruthy();
  await act(async () => {
    directBtn!.click();
  });

  const batchAnalyzeBtn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("批量一键反推"),
  );
  expect(batchAnalyzeBtn).toBeTruthy();
  await act(async () => {
    batchAnalyzeBtn!.click();
  });
  await flushMicrotasks();

  expect(apiMocks.batchQueueVideoAnalyses).toHaveBeenCalledWith(
    "VLIB",
    expect.objectContaining({
      vaUids: ["VA_2"],
      action: "analyze",
      visionEngine: "direct_video",
      videoProxyPreset: "ultra_light",
      videoKeepAudio: true,
      directVideoChannel: "auto",
      runLocalVision: false,
    }),
  );
});
