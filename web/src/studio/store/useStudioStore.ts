import { create } from "zustand";
import { SIDECAR_BASE, studioApi, subscribeStudioEvents } from "../api";
import type {
  BatchRunState,
  DreaminaAccountStatus,
  EpisodeDetailResponse,
  LlmSnapshot,
  StudioAsset,
  StudioEpisode,
  StudioJob,
  StudioProject,
  StudioTicket,
} from "../types";

export type StudioTab = 1 | 2 | 3 | 4;
export type StudioPage = "hub" | "workspace";
export type StudioMainMode = "episode" | "global_assets" | "script_split" | "outputs";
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
  focusGroupGid: string | null;
  tab3SubView: Tab3SubView;
  reworkModalTarget: ReworkModalTarget | null;

  projects: StudioProject[];
  activeProject: StudioProject | null;
  projectEpisodes: StudioEpisode[];
  globalAssets: StudioAsset[];

  activeEpisodeUid: string | null;
  episodeDetail: EpisodeDetailResponse | null;

  llmSnapshot: LlmSnapshot | null;
  dreaminaStatus: DreaminaAccountStatus | null;
  tickets: StudioTicket[];
  jobs: StudioJob[];
  telemetryLogs: string[];
  llmStreamText: string;
  llmStreamChars: number;
  batchRun: BatchRunState | null;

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
  setTab3SubView: (view: Tab3SubView) => void;
  openReworkModal: (target: ReworkModalTarget) => void;
  closeReworkModal: () => void;
  jumpToEpisodeGroup: (epUid: string, gid?: string | null) => Promise<void>;
  clearFocusGroupGid: () => void;
  refreshProjectEpisodes: () => Promise<void>;

  bootstrap: () => Promise<void>;
  refreshLlmProviders: (forceScan?: boolean) => Promise<void>;
  selectLlmProvider: (selectedId: string) => Promise<void>;
  refreshDreamina: () => Promise<void>;
  refreshBatchStatus: (code?: string) => Promise<void>;
  loadProjects: () => Promise<StudioProject[]>;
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
  focusGroupGid: null,
  tab3SubView: "monitor",
  reworkModalTarget: null,

  projects: [],
  activeProject: null,
  projectEpisodes: [],
  globalAssets: [],

  activeEpisodeUid: null,
  episodeDetail: null,

  llmSnapshot: null,
  dreaminaStatus: null,
  tickets: [],
  jobs: [],
  telemetryLogs: [],
  llmStreamText: "",
  llmStreamChars: 0,
  batchRun: null,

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
  setTab3SubView: (tab3SubView) => set({ tab3SubView }),
  openReworkModal: (reworkModalTarget) => set({ reworkModalTarget }),
  closeReworkModal: () => set({ reworkModalTarget: null }),
  jumpToEpisodeGroup: async (epUid, gid) => {
    await get().openEpisode(epUid, 2);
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
    try {
      await studioApi.health();
      set({ sidecarOnline: true, errorBanner: null });
      const [projects] = await Promise.all([
        get().loadProjects(),
        get().refreshLlmProviders(false),
        get().refreshDreamina(),
        studioApi.listTickets().then((tickets) => set({ tickets })).catch(() => {}),
        studioApi.listJobs().then((jobs) => set({ jobs })).catch(() => {}),
      ]);

      const currentProj = get().activeProject;
      if (!currentProj) {
        if (projects.length > 0) {
          await get().openProject(projects[0].project_code, true);
        } else {
          set({ studioPage: "hub" });
        }
      }
    } catch {
      set({
        sidecarOnline: false,
        errorBanner: `未连接到本地 Studio Sidecar 服务 (${SIDECAR_BASE})，请运行 start_studio.ps1`,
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

  openProject: async (code, autoOpenFirstEpisode = true) => {
    const [res, batchRes] = await Promise.all([
      studioApi.getProject(code),
      studioApi.getBatchStatus(code).catch(() => ({ active: null, latest: null, recent: [] })),
    ]);
    set({
      activeProject: res.project,
      projectEpisodes: res.episodes,
      globalAssets: res.global_assets,
      batchRun: batchRes.active || batchRes.latest || null,
      studioPage: "workspace",
      errorBanner: null,
    });
    if (autoOpenFirstEpisode && res.episodes.length > 0) {
      await get().openEpisode(res.episodes[0].ep_uid, 1);
    } else if (res.episodes.length === 0) {
      set({ activeEpisodeUid: null, episodeDetail: null, mainMode: "script_split" });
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
      } else if (type === "job:updated") {
        scheduleJobs();
        const st = typeof p.status === "string" ? p.status : "";
        if (st === "SUCCEEDED" || st === "FAILED") {
          streamDeltaBuf = "";
          if (streamTimer) {
            clearTimeout(streamTimer);
            streamTimer = null;
          }
          set({ llmStreamText: "", llmStreamChars: 0 });
        }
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
      if (streamTimer) clearTimeout(streamTimer);
    };
  },
}));
