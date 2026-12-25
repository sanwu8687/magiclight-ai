import { create } from "zustand";
import { useEditorUiStore } from "../../store/uiStore";
import { SIDECAR_BASE, studioApi, subscribeStudioEvents } from "../api";
import type {
  AutopilotRunState,
  BatchRunState,
  CreativeBatchRunState,
  CreativeCategoryConfig,
  CreativeSourceType,
  CreativeTemplateItem,
  DreaminaAccountStatus,
  DreaminaVideoModelOption,
  EpisodeDetailResponse,
  LlmSnapshot,
  LocalAiToolsReport,
  ProjectScriptEpisode,
  ProjectVideoAnalysisItem,
  StudioAsset,
  StudioEpisode,
  StudioJob,
  StudioProject,
  StudioTicket,
  TaskCenterItem,
  TaskCenterSnapshot,
} from "../types";

export type StudioTab = 1 | 2 | 3 | 4;
export type StudioPage = "hub" | "workspace" | "engines";
export type StudioMainMode = "episode" | "global_assets" | "script_split" | "outputs" | "templates";
export type IssuesModalTab = "missing_assets" | "all_issues" | "find_replace";
export type Tab3SubView = "monitor" | "rework";

export interface ReworkModalTarget {
  epUid: string;
  groupUid?: string;
  takeUid?: string;
  mediaPath?: string;
  timecodeSec?: number;
  defaultMode?: "redraw" | "tail_patch";
}

interface StudioState {
  sidecarOnline: boolean;
  studioShellActive: boolean;
  studioPage: StudioPage;
  activeTab: StudioTab;
  mainMode: StudioMainMode;
  sidebarSearch: string;
  busyLabel: string | null;
  errorBanner: string | null;

  issuesModalOpen: boolean;
  issuesModalTab: IssuesModalTab;
  issuesModalFilter: string;
  createCreativeModalOpen: boolean;
  createCreativeInitialSource: CreativeSourceType | null;
  creativeBatchModalOpen: boolean;
  autopilotDrawerOpen: boolean;
  templateModalOpen: boolean;
  templateModalTargetEpUid: string | null;
  taskCenterOpen: boolean;
  taskCenterExpanded: boolean;
  taskCenterSnapshot: TaskCenterSnapshot | null;
  focusGroupGid: string | null;
  tab3SubView: Tab3SubView;
  reworkModalTarget: ReworkModalTarget | null;

  creativeCategories: CreativeCategoryConfig[];
  creativeTemplates: CreativeTemplateItem[];
  projects: StudioProject[];
  activeProject: StudioProject | null;
  projectEpisodes: StudioEpisode[];
  scriptEpisodes: ProjectScriptEpisode[];
  videoAnalyses: ProjectVideoAnalysisItem[];
  tab2PreferredSource: CreativeSourceType | null;
  globalAssets: StudioAsset[];

  activeEpisodeUid: string | null;
  episodeDetail: EpisodeDetailResponse | null;

  llmSnapshot: LlmSnapshot | null;
  localAiTools: LocalAiToolsReport | null;
  dreaminaStatus: DreaminaAccountStatus | null;
  dreaminaModels: DreaminaVideoModelOption[];
  tickets: StudioTicket[];
  jobs: StudioJob[];
  telemetryLogs: string[];
  llmStreamText: string;
  llmStreamChars: number;
  batchRun: BatchRunState | null;
  creativeBatchRun: CreativeBatchRunState | null;
  autopilotRun: AutopilotRunState | null;
  autopilotRuns: AutopilotRunState[];

  setStudioShellActive: (active: boolean) => void;
  setStudioPage: (page: StudioPage) => void;
  setActiveTab: (tab: StudioTab) => void;
  setMainMode: (mode: StudioMainMode) => void;
  setSidebarSearch: (q: string) => void;
  setBusy: (label: string | null) => void;
  setError: (msg: string | null) => void;
  clearLlmStream: () => void;

  openIssuesModal: (opts?: { tab?: IssuesModalTab; filter?: string }) => void;
  closeIssuesModal: () => void;
  setCreateCreativeModalOpen: (open: boolean, initialSource?: CreativeSourceType) => void;
  setCreativeBatchModalOpen: (open: boolean) => void;
  setAutopilotDrawerOpen: (open: boolean) => void;
  openTemplateModal: (epUid?: string | null) => void;
  closeTemplateModal: () => void;
  setTaskCenterOpen: (open: boolean, expanded?: boolean) => void;
  refreshTaskCenter: (includeActions?: boolean) => Promise<void>;
  refreshCreativeTemplates: (categoryId?: string) => Promise<void>;
  refreshScriptEpisodes: (code?: string) => Promise<void>;
  refreshVideoAnalyses: (code?: string) => Promise<void>;
  setTab2PreferredSource: (src: CreativeSourceType | null) => void;
  openVideoLibraryView: () => void;
  refreshCreativeBatchStatus: (code?: string) => Promise<void>;
  refreshAutopilotRuns: (code?: string) => Promise<void>;
  setTab3SubView: (view: Tab3SubView) => void;
  openReworkModal: (target: ReworkModalTarget) => void;
  closeReworkModal: () => void;
  jumpToEpisodeGroup: (epUid: string, gid?: string | null) => Promise<void>;
  clearFocusGroupGid: () => void;
  refreshProjectEpisodes: () => Promise<void>;

  bootstrap: () => Promise<void>;
  refreshLlmProviders: (forceScan?: boolean) => Promise<void>;
  refreshLocalAiTools: (force?: boolean) => Promise<void>;
  selectLlmProvider: (selectedId: string) => Promise<void>;
  refreshDreamina: () => Promise<void>;
  refreshDreaminaModels: (force?: boolean) => Promise<void>;
  refreshBatchStatus: (code?: string) => Promise<void>;
  loadProjects: () => Promise<StudioProject[]>;
  clearActiveProject: () => void;
  openProject: (code: string, autoOpenFirstEpisode?: boolean) => Promise<void>;
  openEpisode: (epUid: string, tab?: StudioTab) => Promise<void>;
  refreshActiveEpisode: () => Promise<void>;
  startEventStream: () => () => void;
}

const inFlightEpisodes = new Map<string, Promise<void>>();
const inFlightProjects = new Map<string, Promise<void>>();
let inFlightProjectsList: Promise<StudioProject[]> | null = null;

export const useStudioStore = create<StudioState>((set, get) => ({
  sidecarOnline: false,
  studioShellActive: false,
  studioPage: "hub",
  activeTab: 1,
  mainMode: "episode",
  sidebarSearch: "",
  busyLabel: null,
  errorBanner: null,

  issuesModalOpen: false,
  issuesModalTab: "missing_assets",
  issuesModalFilter: "",
  createCreativeModalOpen: false,
  createCreativeInitialSource: null,
  creativeBatchModalOpen: false,
  autopilotDrawerOpen: false,
  templateModalOpen: false,
  templateModalTargetEpUid: null,
  taskCenterOpen: false,
  taskCenterExpanded: false,
  taskCenterSnapshot: null,
  focusGroupGid: null,
  tab3SubView: "monitor",
  reworkModalTarget: null,

  creativeCategories: [],
  creativeTemplates: [],
  projects: [],
  activeProject: null,
  projectEpisodes: [],
  scriptEpisodes: [],
  videoAnalyses: [],
  tab2PreferredSource: null,
  globalAssets: [],

  activeEpisodeUid: null,
  episodeDetail: null,

  llmSnapshot: null,
  localAiTools: null,
  dreaminaStatus: null,
  dreaminaModels: [],
  tickets: [],
  jobs: [],
  telemetryLogs: [],
  llmStreamText: "",
  llmStreamChars: 0,
  batchRun: null,
  creativeBatchRun: null,
  autopilotRun: null,
  autopilotRuns: [],

  setStudioShellActive: (studioShellActive) => set({ studioShellActive }),
  setStudioPage: (studioPage) => set({ studioPage }),
  setActiveTab: (activeTab) => set({ activeTab, studioPage: "workspace", mainMode: "episode" }),
  setMainMode: (mainMode) => set({ mainMode, studioPage: "workspace" }),
  setSidebarSearch: (sidebarSearch) => set({ sidebarSearch }),
  setBusy: (busyLabel) => set({ busyLabel }),
  setError: (errorBanner) => set({ errorBanner }),
  clearLlmStream: () => set({ llmStreamText: "", llmStreamChars: 0 }),

  openIssuesModal: (opts) =>
    set((s) => ({
      issuesModalOpen: true,
      issuesModalTab: opts?.tab ?? s.issuesModalTab,
      issuesModalFilter: opts?.filter ?? "",
    })),
  closeIssuesModal: () => set({ issuesModalOpen: false }),
  setCreateCreativeModalOpen: (createCreativeModalOpen, initialSource) =>
    set({
      createCreativeModalOpen,
      createCreativeInitialSource: createCreativeModalOpen ? (initialSource ?? null) : null,
    }),
  setCreativeBatchModalOpen: (creativeBatchModalOpen) => set({ creativeBatchModalOpen }),
  setAutopilotDrawerOpen: (autopilotDrawerOpen) => set({ autopilotDrawerOpen }),
  openTemplateModal: (epUid) =>
    set((s) => {
      const targetEpUid = epUid === undefined ? s.activeEpisodeUid : epUid;
      if (s.studioPage === "workspace" && s.activeProject) {
        return {
          mainMode: "templates",
          templateModalOpen: false,
          templateModalTargetEpUid: targetEpUid,
        };
      }
      return {
        templateModalOpen: true,
        templateModalTargetEpUid: targetEpUid,
      };
    }),
  closeTemplateModal: () =>
    set((s) => ({
      templateModalOpen: false,
      templateModalTargetEpUid: null,
      mainMode: s.mainMode === "templates" ? "episode" : s.mainMode,
    })),
  setTaskCenterOpen: (taskCenterOpen, expanded) =>
    set((s) => ({
      taskCenterOpen,
      taskCenterExpanded: expanded !== undefined ? expanded : taskCenterOpen ? s.taskCenterExpanded : false,
    })),
  refreshTaskCenter: async (includeActions = true) => {
    try {
      if (typeof studioApi.getTasks !== "function") return;
      const snap = await studioApi.getTasks({ includeActions });
      set({ taskCenterSnapshot: snap });
    } catch {
      // ignore transient task poll failures
    }
  },
  refreshCreativeTemplates: async (categoryId) => {
    try {
      const creativeTemplates = await studioApi.listCreativeTemplates(categoryId);
      set({ creativeTemplates });
    } catch {
      // ignore
    }
  },
  refreshScriptEpisodes: async (code) => {
    const projectCode = code || get().activeProject?.project_code;
    if (!projectCode) return;
    try {
      const scriptEpisodes = await studioApi.listProjectScriptLibrary(projectCode);
      set({ scriptEpisodes });
    } catch {
      // ignore
    }
  },
  refreshVideoAnalyses: async (code) => {
    const projectCode = code || get().activeProject?.project_code;
    if (!projectCode || typeof studioApi.listVideoAnalyses !== "function") return;
    try {
      const res = await studioApi.listVideoAnalyses(projectCode);
      set({ videoAnalyses: res.items || [] });
    } catch {
      // ignore
    }
  },
  setTab2PreferredSource: (tab2PreferredSource) => set({ tab2PreferredSource }),
  openVideoLibraryView: () =>
    set({
      studioPage: "workspace",
      mainMode: "episode",
      activeTab: 2,
      tab2PreferredSource: "VIDEO_REMIX",
    }),
  refreshCreativeBatchStatus: async (code) => {
    const projectCode = code || get().activeProject?.project_code;
    if (!projectCode) return;
    try {
      const res = await studioApi.getCreativeBatchStatus(projectCode);
      set({ creativeBatchRun: res.active || res.latest || null });
    } catch {
      // ignore
    }
  },
  refreshAutopilotRuns: async (code) => {
    const projectCode = code || get().activeProject?.project_code;
    if (!projectCode) return;
    try {
      const res = await studioApi.listAutopilotRuns(projectCode);
      set({
        autopilotRun: res.active || res.latest || null,
        autopilotRuns: res.runs || [],
      });
    } catch {
      // ignore
    }
  },
  setTab3SubView: (tab3SubView) => set({ tab3SubView }),
  openReworkModal: (reworkModalTarget) => set({ reworkModalTarget }),
  closeReworkModal: () => set({ reworkModalTarget: null }),
  jumpToEpisodeGroup: async (epUid, gid) => {
    const isCreative = get().activeProject?.workspace_mode === "creative";
    await get().openEpisode(epUid, isCreative ? 3 : 2);
    set({
      focusGroupGid: gid || null,
      issuesModalOpen: false,
    });
  },
  clearFocusGroupGid: () => set({ focusGroupGid: null }),
  refreshProjectEpisodes: async () => {
    const code = get().activeProject?.project_code;
    if (!code) return;
    if (inFlightProjects.has(code)) {
      await inFlightProjects.get(code);
      return;
    }
    const p = studioApi
      .getProject(code)
      .then((res) => {
        set({ projectEpisodes: res.episodes, globalAssets: res.global_assets });
      })
      .catch(() => {})
      .finally(() => {
        inFlightProjects.delete(code);
      });
    inFlightProjects.set(code, p);
    await p;
  },

  bootstrap: async () => {
    const maxAttempts = 8;
    let connected = false;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await studioApi.health();
        connected = true;
        break;
      } catch {
        if (attempt < maxAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    }
    if (!connected) {
      set({
        sidecarOnline: false,
        errorBanner: `未连接到本地 Studio 后台服务 (${SIDECAR_BASE})，请点击右上角「重连」或重启魔光 AI`,
      });
      return;
    }
    try {
      set({ sidecarOnline: true, errorBanner: null });
      await Promise.all([
        get().loadProjects(),
        get().refreshLlmProviders(false),
        get().refreshLocalAiTools(false),
        get().refreshDreamina(),
        get().refreshDreaminaModels(false),
        studioApi.listCreativeCategories().then((creativeCategories) => set({ creativeCategories })).catch(() => {}),
        studioApi.listCreativeTemplates().then((creativeTemplates) => set({ creativeTemplates })).catch(() => {}),
        studioApi.listTickets().then((tickets) => set({ tickets })).catch(() => {}),
        studioApi.listJobs().then((jobs) => set({ jobs })).catch(() => {}),
        get().refreshTaskCenter(true),
      ]);

      const currentProj = get().activeProject;
      if (!currentProj) {
        set({ studioPage: "hub" });
      }
    } catch {
      set({
        sidecarOnline: false,
        errorBanner: `未连接到本地 Studio 后台服务 (${SIDECAR_BASE})，请点击右上角「重连」或重启魔光 AI`,
      });
    }
  },

  refreshLlmProviders: async (forceScan = false) => {
    try {
      const snap = forceScan
        ? await studioApi.refreshLlmProviders()
        : await studioApi.getLlmProviders();
      set({ llmSnapshot: snap });
    } catch {
      // ignore
    }
  },

  refreshLocalAiTools: async (force = false) => {
    try {
      const localAiTools = await studioApi.getLocalAiTools(force);
      set({ localAiTools });
    } catch {
      // ignore
    }
  },

  selectLlmProvider: async (selectedId) => {
    const snap = await studioApi.selectLlmProvider({ selectedId });
    set({ llmSnapshot: snap });
  },

  refreshDreamina: async () => {
    try {
      const st = await studioApi.getDreaminaStatus();
      set({ dreaminaStatus: st });
    } catch {
      // ignore
    }
  },

  refreshDreaminaModels: async (force = false) => {
    try {
      const res = await studioApi.getDreaminaModels(force);
      const items = res.data?.items || [];
      if (items.length > 0) {
        set({ dreaminaModels: items });
      }
    } catch {
      // ignore
    }
  },

  refreshBatchStatus: async (code) => {
    const projectCode = code || get().activeProject?.project_code;
    if (!projectCode) return;
    try {
      const res = await studioApi.getBatchStatus(projectCode);
      set({ batchRun: res.active || res.latest || null });
    } catch {
      // ignore
    }
  },

  loadProjects: async () => {
    if (inFlightProjectsList) return inFlightProjectsList;
    const p = studioApi
      .listProjects()
      .then((projects) => {
        set({ projects });
        return projects;
      })
      .finally(() => {
        inFlightProjectsList = null;
      });
    inFlightProjectsList = p;
    return p;
  },

  clearActiveProject: () =>
    set({
      activeProject: null,
      projectEpisodes: [],
      scriptEpisodes: [],
      videoAnalyses: [],
      tab2PreferredSource: null,
      globalAssets: [],
      activeEpisodeUid: null,
      episodeDetail: null,
      batchRun: null,
      creativeBatchRun: null,
      autopilotDrawerOpen: false,
      autopilotRun: null,
      autopilotRuns: [],
      studioPage: "hub",
    }),

  openProject: async (code, autoOpenFirstEpisode = true) => {
    const [res, batchRes, scriptEps, videoRes, cBatchRes, autopilotRes] = await Promise.all([
      studioApi.getProject(code),
      studioApi.getBatchStatus(code).catch(() => ({ active: null, latest: null, recent: [] })),
      studioApi.listProjectScriptLibrary(code).catch(() => []),
      typeof studioApi.listVideoAnalyses === "function"
        ? studioApi.listVideoAnalyses(code).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      studioApi.getCreativeBatchStatus(code).catch(() => ({ active: null, latest: null, recent: [] })),
      studioApi.listAutopilotRuns(code).catch(() => ({ active: null, latest: null, runs: [] })),
    ]);
    set({
      activeProject: res.project,
      projectEpisodes: res.episodes,
      scriptEpisodes: scriptEps,
      videoAnalyses: videoRes.items || [],
      globalAssets: res.global_assets,
      batchRun: batchRes.active || batchRes.latest || null,
      creativeBatchRun: cBatchRes.active || cBatchRes.latest || null,
      autopilotRun: autopilotRes.active || autopilotRes.latest || null,
      autopilotRuns: autopilotRes.runs || [],
      studioPage: "workspace",
      errorBanner: null,
    });
    if (autoOpenFirstEpisode && res.episodes.length > 0) {
      const firstEp = res.episodes[0];
      await get().openEpisode(firstEp.ep_uid, 1);
    } else if (res.episodes.length === 0) {
      set({
        activeEpisodeUid: null,
        episodeDetail: null,
        mainMode: res.project.workspace_mode === "creative" ? "global_assets" : "script_split",
      });
    }
  },

  openEpisode: async (epUid, tab) => {
    const detail = await studioApi.getEpisode(epUid);
    set((s) => ({
      activeProject: detail.project,
      activeEpisodeUid: epUid,
      episodeDetail: detail,
      studioPage: "workspace",
      mainMode: "episode",
      activeTab: tab ?? s.activeTab,
      errorBanner: null,
    }));
  },

  refreshActiveEpisode: async () => {
    const epUid = get().activeEpisodeUid;
    if (!epUid) return;
    if (inFlightEpisodes.has(epUid)) {
      await inFlightEpisodes.get(epUid);
      return;
    }
    const p = studioApi
      .getEpisode(epUid)
      .then((detail) => {
        if (get().activeEpisodeUid === epUid) {
          set({ episodeDetail: detail });
        }
      })
      .finally(() => {
        inFlightEpisodes.delete(epUid);
      });
    inFlightEpisodes.set(epUid, p);
    await p;
  },

  startEventStream: () => {
    let epTimer: ReturnType<typeof setTimeout> | null = null;
    let projTimer: ReturnType<typeof setTimeout> | null = null;
    let listTimer: ReturnType<typeof setTimeout> | null = null;
    let ticketTimer: ReturnType<typeof setTimeout> | null = null;
    let jobTimer: ReturnType<typeof setTimeout> | null = null;
    let taskTimer: ReturnType<typeof setTimeout> | null = null;
    let streamTimer: ReturnType<typeof setTimeout> | null = null;
    let streamDeltaBuf = "";
    let streamTotalChars: number | undefined;

    const scheduleEpisode = () => {
      if (epTimer) clearTimeout(epTimer);
      epTimer = setTimeout(() => {
        epTimer = null;
        void get().refreshActiveEpisode();
      }, 140);
    };
    const scheduleProject = () => {
      if (projTimer) clearTimeout(projTimer);
      projTimer = setTimeout(() => {
        projTimer = null;
        void get().refreshProjectEpisodes();
      }, 160);
    };
    const scheduleProjectsList = () => {
      if (listTimer) clearTimeout(listTimer);
      listTimer = setTimeout(() => {
        listTimer = null;
        void get().loadProjects();
      }, 300);
    };
    const scheduleTickets = () => {
      if (ticketTimer) clearTimeout(ticketTimer);
      ticketTimer = setTimeout(() => {
        ticketTimer = null;
        void studioApi.listTickets().then((tickets) => set({ tickets })).catch(() => {});
      }, 140);
    };
    const scheduleJobs = () => {
      if (jobTimer) clearTimeout(jobTimer);
      jobTimer = setTimeout(() => {
        jobTimer = null;
        void studioApi.listJobs().then((jobs) => set({ jobs })).catch(() => {});
      }, 180);
    };
    const scheduleTaskCenter = (includeActions = false) => {
      if (taskTimer) clearTimeout(taskTimer);
      taskTimer = setTimeout(() => {
        taskTimer = null;
        void get().refreshTaskCenter(includeActions);
      }, 160);
    };
    const flushStream = () => {
      if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = null;
      }
      if (!streamDeltaBuf) return;
      const chunk = streamDeltaBuf;
      const chars = streamTotalChars;
      streamDeltaBuf = "";
      streamTotalChars = undefined;
      set((s) => ({
        llmStreamText: `${s.llmStreamText}${chunk}`.slice(-24000),
        llmStreamChars: typeof chars === "number" ? chars : s.llmStreamChars + chunk.length,
      }));
    };

    const unsub = subscribeStudioEvents((type, payload) => {
      const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
      const activeUid = get().activeEpisodeUid;
      const activeCode = get().activeProject?.project_code;

      if (type === "connected") {
        set({ sidecarOnline: true });
      } else if (type === "draw:telemetry") {
        const msg = "msg" in p ? String(p.msg) : JSON.stringify(payload);
        set((s) => ({
          telemetryLogs: [`[${new Date().toLocaleTimeString()}] ${msg}`, ...s.telemetryLogs].slice(0, 80),
        }));
      } else if (type === "llm:stream") {
        const epUid = typeof p.ep_uid === "string" ? p.ep_uid : undefined;
        if (epUid && activeUid && epUid !== activeUid) return;
        const delta = typeof p.delta === "string" ? p.delta : "";
        if (delta) {
          streamDeltaBuf += delta;
          if (typeof p.totalChars === "number") streamTotalChars = p.totalChars;
          if (!streamTimer) {
            streamTimer = setTimeout(flushStream, 60);
          }
        }
      } else if (type === "batch:updated") {
        const batch = payload as BatchRunState | null;
        if (batch && batch.project_code === activeCode) {
          set({ batchRun: batch });
          scheduleProject();
          if (activeUid) scheduleEpisode();
        }
      } else if (type === "creative-batch:updated") {
        const cBatch = payload as CreativeBatchRunState | null;
        if (cBatch && cBatch.project_code === activeCode) {
          set({ creativeBatchRun: cBatch });
          scheduleProject();
          if (activeUid) scheduleEpisode();
        }
      } else if (type === "autopilot:updated") {
        const run = payload as AutopilotRunState | null;
        if (run && run.project_code === activeCode) {
          set((s) => {
            const nextRuns = [run, ...s.autopilotRuns.filter((r) => r.run_id !== run.run_id)];
            const nextActive = nextRuns.find((r) => r.status === "RUNNING") || nextRuns[0] || null;
            return {
              autopilotRuns: nextRuns,
              autopilotRun: nextActive,
            };
          });
          scheduleProject();
          if (activeUid) scheduleEpisode();
        }
      } else if (type === "script-library:updated") {
        const pCode = typeof p.project_code === "string" ? p.project_code : "";
        if (!pCode || pCode === activeCode) {
          void get().refreshScriptEpisodes(activeCode);
        }
      } else if (type === "video-library:updated") {
        const pCode = typeof p.project_code === "string" ? p.project_code : "";
        if (!pCode || pCode === activeCode) {
          void get().refreshVideoAnalyses(activeCode);
        }
      } else if (type === "templates:updated") {
        void get().refreshCreativeTemplates();
      } else if (
        type === "group:status" ||
        type === "storyboard:updated" ||
        type === "prompts:updated" ||
        type === "prompts:locked" ||
        type === "timeline:built" ||
        type === "delivery:packaged"
      ) {
        const epUid = typeof p.ep_uid === "string" ? p.ep_uid : undefined;
        if (!epUid || !activeUid || epUid === activeUid) {
          scheduleEpisode();
        }
        scheduleProject();
      } else if (type === "asset:updated" || type === "episodes:updated" || type === "project:updated") {
        scheduleEpisode();
        scheduleProject();
        scheduleProjectsList();
      } else if (type === "project:deleted") {
        const deletedCode = typeof p.project_code === "string" ? p.project_code : "";
        if (deletedCode && deletedCode === activeCode) {
          get().clearActiveProject();
        }
        scheduleProjectsList();
      } else if (type === "job:updated") {
        scheduleJobs();
        const taskPayload = p.task as TaskCenterItem | undefined;
        if (taskPayload && taskPayload.task_id) {
          set((s) => {
            if (!s.taskCenterSnapshot) return s;
            const prevTasks = s.taskCenterSnapshot.tasks;
            const idx = prevTasks.findIndex((t) => t.task_id === taskPayload.task_id);
            const nextTasks =
              idx >= 0
                ? prevTasks.map((t) => (t.task_id === taskPayload.task_id ? taskPayload : t))
                : [taskPayload, ...prevTasks].slice(0, 80);
            return {
              taskCenterSnapshot: {
                ...s.taskCenterSnapshot,
                tasks: nextTasks,
                summary: {
                  ...s.taskCenterSnapshot.summary,
                  running: nextTasks.filter((t) => t.effective_status === "RUNNING").length,
                  queued: nextTasks.filter((t) => t.effective_status === "QUEUED").length,
                  succeeded: nextTasks.filter((t) => t.effective_status === "SUCCEEDED").length,
                  failed: nextTasks.filter((t) => t.effective_status === "FAILED").length,
                  cancelled: nextTasks.filter((t) => t.effective_status === "CANCELLED").length,
                },
              },
            };
          });
        }
        scheduleTaskCenter(false);
        const st = typeof p.status === "string" ? p.status : "";
        if (st === "SUCCEEDED" || st === "FAILED") {
          streamDeltaBuf = "";
          if (streamTimer) {
            clearTimeout(streamTimer);
            streamTimer = null;
          }
          set({ llmStreamText: "", llmStreamChars: 0 });
          scheduleEpisode();
          scheduleProject();
          if (taskPayload && !get().busyLabel) {
            const toastMsg =
              taskPayload.effective_status === "SUCCEEDED"
                ? `已完成：${taskPayload.title}${taskPayload.result_summary ? ` (${taskPayload.result_summary})` : ""}`
                : taskPayload.effective_status === "CANCELLED"
                  ? `已取消：${taskPayload.title}`
                  : `任务失败：${taskPayload.title}`;
            useEditorUiStore.getState().pushToast(toastMsg);
          }
        }
      } else if (
        type === "engine-deploy:updated" ||
        type === "engines:updated" ||
        type === "autopilot:updated" ||
        type === "creative-batch:updated"
      ) {
        scheduleTaskCenter(type === "engine-deploy:updated" || type === "engines:updated");
      } else if (type === "ticket:created" || type === "ticket:updated") {
        scheduleTickets();
        const epUid = typeof p.ep_uid === "string" ? p.ep_uid : undefined;
        if (!epUid || !activeUid || epUid === activeUid) {
          scheduleEpisode();
        }
      }
    });

    return () => {
      unsub();
      if (epTimer) clearTimeout(epTimer);
      if (projTimer) clearTimeout(projTimer);
      if (listTimer) clearTimeout(listTimer);
      if (ticketTimer) clearTimeout(ticketTimer);
      if (jobTimer) clearTimeout(jobTimer);
      if (taskTimer) clearTimeout(taskTimer);
      if (streamTimer) clearTimeout(streamTimer);
    };
  },
}));
