import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BookTemplate,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  PackageCheck,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { SIDECAR_BASE, studioApi } from "../api";
import { useStudioStore, type StudioTab } from "../store/useStudioStore";
import type {
  AutopilotItemState,
  AutopilotRunState,
  AutopilotRunStatus,
  AutopilotSourceMode,
  AutopilotStopStage,
  StartAutopilotPayload,
} from "../types";
import { DialogueLanguageSelect } from "./DialogueLanguageSelect";

type DrawerInnerTab = "dispatch" | "monitor";

interface ManualBriefDraft {
  id: string;
  title: string;
  briefText: string;
}

const STAGE_META: Array<{
  id: AutopilotStopStage;
  shortLabel: string;
  title: string;
  hint: string;
  costTag: string;
}> = [
  {
    id: "storyboard",
    shortLabel: "1. 分镜与资产",
    title: "1. 分镜 + 自动补图",
    hint: "自动拆镜、AI 选角与缺失角色/场景图生成",
    costTag: "0 积分（仅文本与补图）",
  },
  {
    id: "prompts",
    shortLabel: "2. 提示词",
    title: "2. Seedance 提示词",
    hint: "编译多镜 Seedance 提示词与资产标签绑定",
    costTag: "0 积分",
  },
  {
    id: "canvas_draft",
    shortLabel: "3. 画布草稿",
    title: "3. 即梦画布草稿 · 推荐",
    hint: "免费推送即梦画布草稿节点，人工检查后再扣费",
    costTag: "0 积分检查点",
  },
  {
    id: "video_submitted",
    shortLabel: "4. 提交视频",
    title: "4. 提交视频生成",
    hint: "扣费提交即梦 CLI 出片，受积分上限保护",
    costTag: "消耗积分",
  },
];

const SOURCE_LABELS: Record<AutopilotSourceMode, string> = {
  existing_episodes: "已有创意单 / 分集",
  script_episodes: "全本剧本分集发散",
  manual_briefs: "批量自定义创意",
  template_remix: "爆款模板批量二创",
};

function getStageIndex(stage: AutopilotStopStage | "init"): number {
  if (stage === "init") return -1;
  return STAGE_META.findIndex((s) => s.id === stage);
}

function getNextStage(stage: AutopilotStopStage): AutopilotStopStage {
  const idx = getStageIndex(stage);
  if (idx >= 0 && idx < STAGE_META.length - 1) {
    return STAGE_META[idx + 1].id;
  }
  return "delivered";
}

function getRunStatusVisual(status: AutopilotRunStatus): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  switch (status) {
    case "RUNNING":
      return {
        label: "执行中",
        color: "#93C5FD",
        bg: "rgba(37,99,235,0.18)",
        border: "rgba(59,130,246,0.5)",
      };
    case "PAUSED_AT_CHECKPOINT":
      return {
        label: "已停在检查点（待放行）",
        color: "#FCD34D",
        bg: "rgba(245,158,11,0.16)",
        border: "rgba(245,158,11,0.48)",
      };
    case "AWAITING_APPROVAL":
      return {
        label: "触发预算上限（待审批）",
        color: "#FBBF24",
        bg: "rgba(245,158,11,0.22)",
        border: "rgba(245,158,11,0.62)",
      };
    case "COMPLETED":
      return {
        label: "已完成",
        color: "#6EE7B7",
        bg: "rgba(16,185,129,0.16)",
        border: "rgba(16,185,129,0.48)",
      };
    case "FAILED":
      return {
        label: "执行失败",
        color: "#FCA5A5",
        bg: "rgba(239,68,68,0.16)",
        border: "rgba(239,68,68,0.5)",
      };
    case "CANCELLED":
      return {
        label: "已终止",
        color: "#94A3B8",
        bg: "rgba(100,116,139,0.18)",
        border: "rgba(100,116,139,0.45)",
      };
  }
}

function getItemStatusVisual(status: AutopilotItemState["status"]): {
  label: string;
  color: string;
  bg: string;
} {
  switch (status) {
    case "PENDING":
      return { label: "排队中", color: "#94A3B8", bg: "rgba(100,116,139,0.18)" };
    case "RUNNING":
      return { label: "处理中", color: "#93C5FD", bg: "rgba(37,99,235,0.22)" };
    case "PAUSED_AT_CHECKPOINT":
      return { label: "检查点等待", color: "#FCD34D", bg: "rgba(245,158,11,0.18)" };
    case "AWAITING_APPROVAL":
      return { label: "预算待批", color: "#FBBF24", bg: "rgba(245,158,11,0.24)" };
    case "DONE":
      return { label: "就绪", color: "#6EE7B7", bg: "rgba(16,185,129,0.18)" };
    case "FAILED":
      return { label: "失败", color: "#FCA5A5", bg: "rgba(239,68,68,0.2)" };
    case "CANCELLED":
      return { label: "已取消", color: "#94A3B8", bg: "rgba(100,116,139,0.18)" };
  }
}

function resolveTargetTab(reachedStage: AutopilotStopStage | "init", isCreative: boolean): StudioTab {
  if (
    reachedStage === "delivered" ||
    reachedStage === "canvas_draft" ||
    reachedStage === "video_submitted"
  ) {
    return isCreative ? 4 : 3;
  }
  return isCreative ? 3 : 2;
}

export function AutopilotDrawer() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    autopilotDrawerOpen,
    setAutopilotDrawerOpen,
    activeProject,
    projectEpisodes,
    scriptEpisodes,
    creativeCategories,
    creativeTemplates,
    autopilotRun,
    autopilotRuns,
    llmSnapshot,
    refreshAutopilotRuns,
    refreshCreativeTemplates,
    refreshProjectEpisodes,
    openEpisode,
    setError,
  } = useStudioStore();

  const [innerTab, setInnerTab] = useState<DrawerInnerTab>("dispatch");

  // Dispatch form state
  const [source, setSource] = useState<AutopilotSourceMode>("existing_episodes");
  const [selectedEpUids, setSelectedEpUids] = useState<string[]>([]);
  const [selectedEpNums, setSelectedEpNums] = useState<number[]>([]);
  const [selectedTemplateUid, setSelectedTemplateUid] = useState<string>("");
  const [templateRewriteLevel, setTemplateRewriteLevel] = useState<"ai_remix" | "slot_swap">("ai_remix");
  const [manualBriefs, setManualBriefs] = useState<ManualBriefDraft[]>([
    { id: "brief-1", title: "", briefText: "" },
  ]);
  const [categoryId, setCategoryId] = useState("drama_promo");
  const [dialogueLanguage, setDialogueLanguage] = useState("中文");
  const [targetTotalSeconds, setTargetTotalSeconds] = useState(30);
  const [maxCreatives, setMaxCreatives] = useState(2);
  const [concurrency, setConcurrency] = useState(2);
  const [stopAt, setStopAt] = useState<AutopilotStopStage>("canvas_draft");
  const [maxTotalCredits, setMaxTotalCredits] = useState(1500);
  const [generateMissingAssets, setGenerateMissingAssets] = useState(true);
  const [stripGlossesBeforeCanvas, setStripGlossesBeforeCanvas] = useState(true);
  const [extraInstruction, setExtraInstruction] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Monitor / Approval state
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [resumeNextStopAt, setResumeNextStopAt] = useState<AutopilotStopStage>("video_submitted");
  const [resumeMaxCredits, setResumeMaxCredits] = useState(1500);
  const [actingRunId, setActingRunId] = useState<string | null>(null);
  const [externalInfoOpen, setExternalInfoOpen] = useState(false);
  const [copiedExternalInfo, setCopiedExternalInfo] = useState(false);
  const [exportingDelivery, setExportingDelivery] = useState(false);

  const projectCode = activeProject?.project_code || "";
  const isCreativeProj = activeProject?.workspace_mode === "creative";

  const projectRuns = useMemo(
    () => autopilotRuns.filter((r) => !projectCode || r.project_code === projectCode),
    [autopilotRuns, projectCode],
  );

  const activeOrLatestRun = useMemo(() => {
    if (autopilotRun && (!projectCode || autopilotRun.project_code === projectCode)) {
      return autopilotRun;
    }
    return projectRuns[0] || null;
  }, [autopilotRun, projectRuns, projectCode]);

  const selectedRun: AutopilotRunState | null = useMemo(() => {
    if (selectedRunId) {
      const matched = projectRuns.find((r) => r.run_id === selectedRunId);
      if (matched) return matched;
    }
    return activeOrLatestRun;
  }, [selectedRunId, projectRuns, activeOrLatestRun]);

  // Sync defaults and initial tab on drawer open
  useEffect(() => {
    if (!autopilotDrawerOpen || !activeProject) return;
    void refreshAutopilotRuns(activeProject.project_code);
    void refreshCreativeTemplates();

    const unfinished = projectEpisodes.filter((e) => (e.groups_count || 0) === 0).map((e) => e.ep_uid);
    const defaultEpUids = unfinished.length > 0 ? unfinished : projectEpisodes.map((e) => e.ep_uid);
    setSelectedEpUids(defaultEpUids);

    if (scriptEpisodes.length > 0) {
      setSelectedEpNums(scriptEpisodes.slice(0, 2).map((s) => s.episode_num));
    } else {
      setSelectedEpNums([]);
    }

    setCategoryId(activeProject.default_category || "drama_promo");

    const cur = activeOrLatestRun;
    if (
      cur &&
      (cur.status === "RUNNING" ||
        cur.status === "PAUSED_AT_CHECKPOINT" ||
        cur.status === "AWAITING_APPROVAL")
    ) {
      setInnerTab("monitor");
      setSelectedRunId(cur.run_id);
    } else {
      setInnerTab("dispatch");
    }
  }, [autopilotDrawerOpen, activeProject?.project_code]);

  // Keep approval inputs synchronized with selectedRun
  useEffect(() => {
    if (!selectedRun) return;
    if (selectedRun.status === "AWAITING_APPROVAL") {
      setResumeNextStopAt(selectedRun.stop_at);
      setResumeMaxCredits(Math.max(selectedRun.max_total_credits, selectedRun.spent_credits_est + 500));
    } else {
      setResumeNextStopAt(getNextStage(selectedRun.stop_at));
      setResumeMaxCredits(selectedRun.max_total_credits);
    }
  }, [selectedRun?.run_id, selectedRun?.status, selectedRun?.stop_at, selectedRun?.max_total_credits, selectedRun?.spent_credits_est]);

  if (!autopilotDrawerOpen || !activeProject) return null;

  const hasRunningForProject = projectRuns.some((r) => r.status === "RUNNING");
  const validManualBriefs = manualBriefs.filter((b) => Boolean(b.title.trim() && b.briefText.trim()));

  const dispatchInvalid =
    submitting ||
    hasRunningForProject ||
    (source === "existing_episodes" && selectedEpUids.length === 0) ||
    (source === "script_episodes" && selectedEpNums.length === 0) ||
    (source === "manual_briefs" && validManualBriefs.length === 0) ||
    (source === "template_remix" && !selectedTemplateUid);

  function toggleEpUid(uid: string) {
    setSelectedEpUids((prev) => (prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]));
  }

  function toggleEpNum(num: number) {
    setSelectedEpNums((prev) =>
      prev.includes(num) ? prev.filter((n) => n !== num) : [...prev, num].sort((a, b) => a - b),
    );
  }

  function addManualBriefRow() {
    setManualBriefs((prev) => [
      ...prev,
      { id: `brief-${Date.now()}-${prev.length + 1}`, title: "", briefText: "" },
    ]);
  }

  function updateManualBriefRow(id: string, patch: Partial<ManualBriefDraft>) {
    setManualBriefs((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  function removeManualBriefRow(id: string) {
    setManualBriefs((prev) => (prev.length > 1 ? prev.filter((row) => row.id !== id) : prev));
  }

  async function handleDispatch() {
    if (!activeProject || dispatchInvalid) return;
    setSubmitting(true);
    try {
      setError(null);
      const payload: StartAutopilotPayload = {
        source,
        categoryId,
        dialogueLanguage,
        targetTotalSeconds,
        concurrency,
        stopAt,
        maxTotalCredits: Math.max(0, Math.round(maxTotalCredits || 0)),
        generateMissingAssets,
        stripGlossesBeforeCanvas,
        providerId: llmSnapshot?.selectedId || undefined,
        extraInstruction: extraInstruction.trim() || undefined,
      };

      if (source === "existing_episodes") {
        payload.epUids = selectedEpUids;
      } else if (source === "script_episodes") {
        payload.episodeNums = selectedEpNums;
        payload.maxCreatives = Math.min(6, Math.max(1, Math.round(maxCreatives || 2)));
      } else if (source === "template_remix") {
        payload.templateUid = selectedTemplateUid;
        payload.rewriteLevel = templateRewriteLevel;
        if (selectedEpNums.length > 0) payload.episodeNums = selectedEpNums;
        payload.maxCreatives = Math.min(5, Math.max(1, Math.round(maxCreatives || 1)));
      } else {
        payload.manualBriefs = validManualBriefs.map((b) => ({
          title: b.title.trim(),
          briefText: b.briefText.trim(),
          categoryId,
        }));
      }

      const created = await studioApi.startAutopilot(activeProject.project_code, payload);
      setSelectedRunId(created.run_id);
      await Promise.all([refreshAutopilotRuns(activeProject.project_code), refreshProjectEpisodes()]);
      setInnerTab("monitor");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResumeRun() {
    if (!selectedRun || !activeProject || actingRunId) return;
    setActingRunId(selectedRun.run_id);
    try {
      setError(null);
      await studioApi.resumeAutopilotRun(selectedRun.run_id, {
        nextStopAt: resumeNextStopAt,
        maxTotalCredits: Math.max(0, Math.round(resumeMaxCredits || 0)),
      });
      await Promise.all([refreshAutopilotRuns(activeProject.project_code), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingRunId(null);
    }
  }

  async function handleCancelRun() {
    if (!selectedRun || !activeProject || actingRunId) return;
    setActingRunId(selectedRun.run_id);
    try {
      setError(null);
      await studioApi.cancelAutopilotRun(selectedRun.run_id);
      await refreshAutopilotRuns(activeProject.project_code);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingRunId(null);
    }
  }

  function handleOpenItem(item: AutopilotItemState) {
    if (!item.ep_uid) return;
    const targetTab = resolveTargetTab(item.reached_stage, isCreativeProj);
    void openEpisode(item.ep_uid, targetTab);
    setAutopilotDrawerOpen(false);
  }

  async function handleCopyExternalInfo() {
    if (!projectCode) return;
    const snippet = [
      `项目代号: ${projectCode}`,
      `Sidecar API: ${SIDECAR_BASE}`,
      `MCP Server 启动命令: pnpm -C OpenTake/sidecar mcp`,
      `Agent Skill: magiclight-autopilot`,
    ].join("\n");
    try {
      await navigator.clipboard?.writeText(snippet);
      setCopiedExternalInfo(true);
      setTimeout(() => setCopiedExternalInfo(false), 1800);
    } catch {
      // Clipboard may be unavailable in test/restricted context
    }
  }

  async function handleExportDelivery(epUids?: string[]) {
    if (!projectCode || exportingDelivery) return;
    setExportingDelivery(true);
    try {
      setError(null);
      const validIds = (epUids || []).filter(Boolean);
      const res = await studioApi.exportProjectDelivery(projectCode, {
        epUids: validIds.length > 0 ? validIds : undefined,
      });
      if (res.exportedCount === 0) {
        pushToast("所选创意单暂无已落盘成片可导出，请先生成或同步成片");
        return;
      }
      pushToast(`已汇总导出 ${res.exportedCount} 条成片至 99_delivery 投放包`);
      const targetPath = res.files[0]?.absPath || res.exportDir;
      if (targetPath) {
        await studioApi.revealInExplorer(targetPath).catch(() => {});
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExportingDelivery(false);
    }
  }

  const runVisual = selectedRun ? getRunStatusVisual(selectedRun.status) : null;
  const canApproveOrResume =
    selectedRun !== null &&
    (selectedRun.status === "PAUSED_AT_CHECKPOINT" ||
      selectedRun.status === "AWAITING_APPROVAL" ||
      (selectedRun.status === "COMPLETED" && selectedRun.stop_at !== "delivered"));

  const highestReachedIdx = selectedRun
    ? selectedRun.items.reduce((acc, item) => Math.max(acc, getStageIndex(item.reached_stage)), -1)
    : -1;
  const targetStageIdx = selectedRun ? getStageIndex(selectedRun.stop_at) : -1;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(5, 8, 13, 0.72)",
        backdropFilter: "blur(4px)",
        zIndex: 420,
        display: "flex",
        justifyContent: "flex-end",
      }}
      onClick={() => setAutopilotDrawerOpen(false)}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="AI 派单与 Autopilot 控制台"
        style={{
          width: "min(680px, 95vw)",
          height: "100%",
          background: "#0f141e",
          borderLeft: "1px solid #263248",
          boxShadow: "-16px 0 48px rgba(0,0,0,0.65)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer Header */}
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid #1E293B",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: "rgba(37,99,235,0.18)",
                border: "1px solid rgba(59,130,246,0.45)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Bot size={17} color="#60A5FA" />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#F1F5F9" }}>
                批量执行与输出（AI Autopilot）
              </div>
              <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 1 }}>
                项目：《{activeProject.project_name}》({activeProject.project_code}) · 多创意单批量出片与一键投放包导出
              </div>
            </div>
          </div>

          <button
            type="button"
            className="ot-btn"
            style={{ padding: "0 8px" }}
            onClick={() => setAutopilotDrawerOpen(false)}
            aria-label="关闭控制台"
          >
            <X size={15} />
          </button>
        </div>

        {/* Inner Tabs */}
        <div
          style={{
            padding: "10px 18px",
            borderBottom: "1px solid #1A2334",
            background: "#0c1119",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className={`ot-btn${innerTab === "dispatch" ? " ot-btn-primary" : ""}`}
              onClick={() => setInnerTab("dispatch")}
            >
              <Sparkles size={13} /> 派发新任务
            </button>
            <button
              type="button"
              className={`ot-btn${innerTab === "monitor" ? " ot-btn-primary" : ""}`}
              onClick={() => setInnerTab("monitor")}
            >
              <Clock size={13} /> 任务进度与审批
              {projectRuns.length > 0 && (
                <span
                  style={{
                    marginLeft: 2,
                    padding: "0 6px",
                    borderRadius: 999,
                    fontSize: 10.5,
                    background: "rgba(255,255,255,0.14)",
                  }}
                >
                  {projectRuns.length}
                </span>
              )}
            </button>
          </div>

          {activeOrLatestRun && (
            <span style={{ fontSize: 11, color: "#9AA7BD" }}>
              当前最新: {activeOrLatestRun.completed_items}/{activeOrLatestRun.total_items} 项 ·{" "}
              {getRunStatusVisual(activeOrLatestRun.status).label}
            </span>
          )}
        </div>

        {/* Scrollable Body */}
        <div
          className="ot-studio-scroll"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: "14px 18px 18px",
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          {innerTab === "dispatch" ? (
            <>
              {hasRunningForProject && (
                <div
                  className="ot-card"
                  style={{
                    borderColor: "rgba(59,130,246,0.5)",
                    background: "rgba(37,99,235,0.12)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    fontSize: 12,
                  }}
                >
                  <span style={{ color: "#93C5FD" }}>当前项目已有 Autopilot 任务正在执行，请先查看或等待其结束。</span>
                  <button type="button" className="ot-btn" onClick={() => setInnerTab("monitor")}>
                    查看进度
                  </button>
                </div>
              )}

              {/* Source Mode Selection */}
              <div className="ot-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>① 选择任务来源</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8 }}>
                  {(["existing_episodes", "script_episodes", "manual_briefs", "template_remix"] as AutopilotSourceMode[]).map((modeKey) => {
                    const active = source === modeKey;
                    return (
                      <button
                        key={modeKey}
                        type="button"
                        onClick={() => setSource(modeKey)}
                        style={{
                          textAlign: "left",
                          padding: "8px 10px",
                          borderRadius: 8,
                          border: `1px solid ${active ? "#3B82F6" : "#263248"}`,
                          background: active ? "rgba(37,99,235,0.18)" : "#10151f",
                          color: active ? "#EEF2F8" : "#9AA7BD",
                          fontSize: 12,
                          fontWeight: active ? 700 : 500,
                          cursor: "pointer",
                        }}
                      >
                        {SOURCE_LABELS[modeKey]}
                      </button>
                    );
                  })}
                </div>

                {source === "existing_episodes" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                        勾选需要批量推进的创意单（已选 {selectedEpUids.length}/{projectEpisodes.length}）
                      </span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 24, fontSize: 11 }}
                          onClick={() => setSelectedEpUids(projectEpisodes.map((e) => e.ep_uid))}
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 24, fontSize: 11 }}
                          onClick={() =>
                            setSelectedEpUids(
                              projectEpisodes.filter((e) => (e.groups_count || 0) === 0).map((e) => e.ep_uid),
                            )
                          }
                        >
                          仅选待生成
                        </button>
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 24, fontSize: 11 }}
                          onClick={() => setSelectedEpUids([])}
                        >
                          清空
                        </button>
                        {projectEpisodes.length > 0 && (
                          <button
                            type="button"
                            className="ot-btn ot-btn-subtle ot-btn-xs"
                            disabled={exportingDelivery}
                            onClick={() => void handleExportDelivery(selectedEpUids)}
                            title="直接将所选创意单已生成成片打包导出到 99_delivery"
                          >
                            <PackageCheck size={11} /> 导出已选成片包
                          </button>
                        )}
                      </div>
                    </div>

                    {projectEpisodes.length === 0 ? (
                      <div style={{ fontSize: 12, color: "#94A3B8", padding: "8px 0" }}>
                        当前项目暂无创意单，可切换至「全本剧本分集发散」或「批量自定义创意」。
                      </div>
                    ) : (
                      <div
                        className="ot-studio-scroll"
                        style={{ maxHeight: 165, overflowY: "auto", display: "flex", flexDirection: "column", gap: 5 }}
                      >
                        {projectEpisodes.map((ep) => {
                          const checked = selectedEpUids.includes(ep.ep_uid);
                          return (
                            <label
                              key={ep.ep_uid}
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                padding: "6px 9px",
                                borderRadius: 6,
                                border: `1px solid ${checked ? "rgba(59,130,246,0.5)" : "#232C3D"}`,
                                background: checked ? "rgba(37,99,235,0.12)" : "#10141d",
                                cursor: "pointer",
                                fontSize: 12,
                              }}
                            >
                              <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleEpUid(ep.ep_uid)}
                                />
                                <span style={{ color: "#93C5FD", fontWeight: 600 }}>{ep.episode_id}</span>
                                <span
                                  style={{
                                    color: "#E2E8F0",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {ep.title || ep.episode_id}
                                </span>
                              </span>
                              <span style={{ fontSize: 11, color: "#9AA7BD", flexShrink: 0 }}>
                                {ep.groups_count || 0} 镜
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {source === "script_episodes" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                    {scriptEpisodes.length === 0 ? (
                      <div
                        style={{
                          padding: "10px 12px",
                          borderRadius: 7,
                          border: "1px dashed #334155",
                          color: "#9AA7BD",
                          fontSize: 12,
                        }}
                      >
                        当前项目尚未导入全本分集剧本：请先在第 2 步「剧本剧情延申创意」导入并自动拆集。
                      </div>
                    ) : (
                      <>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <span style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                            选择剧本集数（已选 {selectedEpNums.length} 集）
                          </span>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "#CBD5E1" }}>
                            <span>发散生成创意数</span>
                            <input
                              type="number"
                              min={1}
                              max={6}
                              className="ot-input"
                              style={{ width: 62, height: 26, fontSize: 12 }}
                              value={maxCreatives}
                              onChange={(e) => setMaxCreatives(Number(e.target.value) || 1)}
                            />
                          </label>
                        </div>
                        <div
                          className="ot-studio-scroll"
                          style={{
                            maxHeight: 165,
                            overflowY: "auto",
                            display: "grid",
                            gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
                            gap: 6,
                          }}
                        >
                          {scriptEpisodes.map((s) => {
                            const active = selectedEpNums.includes(s.episode_num);
                            return (
                              <button
                                key={s.script_ep_uid}
                                type="button"
                                onClick={() => toggleEpNum(s.episode_num)}
                                style={{
                                  padding: "6px 8px",
                                  borderRadius: 6,
                                  border: `1px solid ${active ? "#3B82F6" : "#263248"}`,
                                  background: active ? "rgba(37,99,235,0.2)" : "#10151f",
                                  color: "#E2E8F0",
                                  textAlign: "left",
                                  cursor: "pointer",
                                  fontSize: 11.5,
                                }}
                              >
                                <div style={{ fontWeight: 700 }}>第 {s.episode_num} 集</div>
                                <div style={{ fontSize: 10.5, color: "#FBBF24" }}>高能 {s.hook_score ?? "-"}</div>
                              </button>
                            );
                          })}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {source === "manual_briefs" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                    {manualBriefs.map((row, idx) => (
                      <div
                        key={row.id}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: "1px solid #263248",
                          background: "#10151f",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <input
                            type="text"
                            className="ot-input"
                            style={{ flex: 1, height: 28, fontSize: 12 }}
                            placeholder={`创意 #${idx + 1} 标题（如：豪门夜宴反转宣发版）`}
                            value={row.title}
                            onChange={(e) => updateManualBriefRow(row.id, { title: e.target.value })}
                          />
                          {manualBriefs.length > 1 && (
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 28, padding: "0 8px", color: "#FCA5A5" }}
                              onClick={() => removeManualBriefRow(row.id)}
                              aria-label="移除该条创意"
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                        <textarea
                          className="ot-input"
                          rows={2}
                          style={{ width: "100%", padding: "6px 8px", fontSize: 12, resize: "vertical" }}
                          placeholder="输入创意剧情梗概、核心冲突或卖点..."
                          value={row.briefText}
                          onChange={(e) => updateManualBriefRow(row.id, { briefText: e.target.value })}
                        />
                      </div>
                    ))}
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ alignSelf: "flex-start" }}
                      onClick={addManualBriefRow}
                    >
                      <Plus size={12} /> 添加一条创意
                    </button>
                  </div>
                )}

                {source === "template_remix" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                    <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                      <BookTemplate size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                      选择爆款模板骨架
                      <select
                        className="ot-input"
                        style={{ width: "100%", marginTop: 4 }}
                        value={selectedTemplateUid}
                        onChange={(e) => setSelectedTemplateUid(e.target.value)}
                      >
                        <option value="">-- 请选择已在第 3 步保存的爆款模板 --</option>
                        {creativeTemplates.map((t) => (
                          <option key={t.template_uid} value={t.template_uid}>
                            {t.name} ({t.category_id})
                          </option>
                        ))}
                      </select>
                    </label>

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
                        二创策略
                        <select
                          className="ot-input"
                          style={{ width: "100%", marginTop: 3 }}
                          value={templateRewriteLevel}
                          onChange={(e) => setTemplateRewriteLevel(e.target.value as "ai_remix" | "slot_swap")}
                        >
                          <option value="ai_remix">AI 融合剧本与资产深度二创</option>
                          <option value="slot_swap">仅替换资产槽位极速复刻</option>
                        </select>
                      </label>
                      <label style={{ fontSize: 11.5, color: "#CBD5E1" }}>
                        批量产出条数 (1~5)
                        <input
                          type="number"
                          className="ot-input"
                          min={1}
                          max={5}
                          style={{ width: "100%", marginTop: 3 }}
                          value={maxCreatives}
                          onChange={(e) => setMaxCreatives(Math.max(1, Math.min(5, Number(e.target.value) || 1)))}
                        />
                      </label>
                    </div>

                    {scriptEpisodes.length > 0 && (
                      <div>
                        <div style={{ fontSize: 11.5, color: "#9AA7BD", marginBottom: 4 }}>
                          可选：勾选剧本分集融入爆款模板（已选 {selectedEpNums.length} 集）：
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 5, maxHeight: 84, overflowY: "auto" }}>
                          {scriptEpisodes.map((se) => {
                            const picked = selectedEpNums.includes(se.episode_num);
                            return (
                              <button
                                key={se.script_ep_uid}
                                type="button"
                                onClick={() => toggleEpNum(se.episode_num)}
                                style={{
                                  height: 22,
                                  padding: "0 7px",
                                  borderRadius: 5,
                                  fontSize: 11,
                                  cursor: "pointer",
                                  border: `1px solid ${picked ? "#A855F7" : "#263145"}`,
                                  background: picked ? "rgba(168,85,247,0.18)" : "#10151f",
                                  color: picked ? "#E9D5FF" : "#CBD5E1",
                                }}
                              >
                                {se.episode_label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Stop Checkpoint Selection */}
              <div className="ot-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
                    ② 设置停止检查点（Stop-at Checkpoint）
                  </span>
                  <span style={{ fontSize: 11, color: "#6EE7B7" }}>默认停在画布草稿（0 积分保护）</span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {STAGE_META.map((st) => {
                    const active = stopAt === st.id;
                    return (
                      <label
                        key={st.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                          padding: "8px 10px",
                          borderRadius: 8,
                          border: `1px solid ${active ? "#3B82F6" : "#242e42"}`,
                          background: active ? "rgba(37,99,235,0.16)" : "#10151f",
                          cursor: "pointer",
                        }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <input
                            type="radio"
                            name="autopilot-stop-at"
                            checked={active}
                            onChange={() => setStopAt(st.id)}
                          />
                          <div>
                            <div style={{ fontSize: 12.5, fontWeight: 600, color: "#F1F5F9" }}>{st.title}</div>
                            <div style={{ fontSize: 11, color: "#9AA7BD" }}>{st.hint}</div>
                          </div>
                        </span>
                        <span
                          style={{
                            fontSize: 10.5,
                            padding: "2px 7px",
                            borderRadius: 999,
                            background:
                              st.id === "video_submitted" || st.id === "delivered"
                                ? "rgba(245,158,11,0.16)"
                                : "rgba(16,185,129,0.16)",
                            color:
                              st.id === "video_submitted" || st.id === "delivered" ? "#FCD34D" : "#6EE7B7",
                            flexShrink: 0,
                          }}
                        >
                          {st.costTag}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Execution Parameters */}
              <div className="ot-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>③ 执行参数与预算护栏</div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "#9AA7BD" }}>
                    <span>创作大类</span>
                    <select
                      className="ot-select"
                      style={{ height: 30, fontSize: 12 }}
                      value={categoryId}
                      onChange={(e) => setCategoryId(e.target.value)}
                    >
                      {creativeCategories.length > 0 ? (
                        creativeCategories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))
                      ) : (
                        <option value={categoryId}>{categoryId}</option>
                      )}
                    </select>
                  </label>

                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <DialogueLanguageSelect
                      value={dialogueLanguage}
                      onChange={setDialogueLanguage}
                      label="对白语言"
                    />
                  </div>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "#9AA7BD" }}>
                    <span>成片目标时长</span>
                    <select
                      className="ot-select"
                      style={{ height: 30, fontSize: 12 }}
                      value={targetTotalSeconds}
                      onChange={(e) => setTargetTotalSeconds(Number(e.target.value))}
                    >
                      {[25, 30, 35, 45].map((sec) => (
                        <option key={sec} value={sec}>
                          {sec} 秒
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "#9AA7BD" }}>
                    <span>并发集数</span>
                    <select
                      className="ot-select"
                      style={{ height: 30, fontSize: 12 }}
                      value={concurrency}
                      onChange={(e) => setConcurrency(Number(e.target.value))}
                    >
                      {[1, 2, 3].map((n) => (
                        <option key={n} value={n}>
                          {n} 并发
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "#9AA7BD" }}>
                  <span>积分预算熔断上限（maxTotalCredits）</span>
                  <input
                    type="number"
                    min={0}
                    step={100}
                    className="ot-input"
                    style={{ height: 30, fontSize: 12 }}
                    value={maxTotalCredits}
                    onChange={(e) => setMaxTotalCredits(Math.max(0, Number(e.target.value) || 0))}
                  />
                </label>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 12, color: "#CBD5E1" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={generateMissingAssets}
                      onChange={(e) => setGenerateMissingAssets(e.target.checked)}
                    />
                    缺失角色/场景图自动生图补全
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={stripGlossesBeforeCanvas}
                      onChange={(e) => setStripGlossesBeforeCanvas(e.target.checked)}
                    />
                    推画布前自动去除对白中文译注
                  </label>
                </div>

                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5, color: "#9AA7BD" }}>
                  <span>附加导演指令（可选）</span>
                  <input
                    type="text"
                    className="ot-input"
                    style={{ height: 30, fontSize: 12 }}
                    placeholder="如：节奏更紧凑、前 3 秒加强戏剧冲突"
                    value={extraInstruction}
                    onChange={(e) => setExtraInstruction(e.target.value)}
                  />
                </label>
              </div>
            </>
          ) : (
            <>
              {/* Monitor Toolbar */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                {projectRuns.length > 1 ? (
                  <select
                    className="ot-select"
                    style={{ height: 28, fontSize: 11.5, flex: 1, minWidth: 0 }}
                    value={selectedRun?.run_id || ""}
                    onChange={(e) => setSelectedRunId(e.target.value)}
                    aria-label="选择 Autopilot 批次"
                  >
                    {projectRuns.map((r) => (
                      <option key={r.run_id} value={r.run_id}>
                        {r.run_id} · {getRunStatusVisual(r.status).label} ({r.completed_items}/{r.total_items})
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#CBD5E1" }}>
                    {selectedRun ? `任务批次：${selectedRun.run_id}` : "任务队列"}
                  </span>
                )}

                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 28, fontSize: 11.5 }}
                  onClick={() => void refreshAutopilotRuns(activeProject.project_code)}
                >
                  <RefreshCw size={12} /> 刷新
                </button>
              </div>

              {!selectedRun ? (
                <div
                  className="ot-card"
                  style={{
                    padding: 24,
                    textAlign: "center",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: 10,
                  }}
                >
                  <Bot size={28} color="#60A5FA" />
                  <div style={{ fontSize: 13.5, fontWeight: 600, color: "#E2E8F0" }}>
                    当前项目暂无 Autopilot 运行记录
                  </div>
                  <div style={{ fontSize: 12, color: "#9AA7BD", maxWidth: 420 }}>
                    你可以直接在这里派发批量任务，也可以让 Antigravity / Codex / Claude Code 通过 MCP 自动下发，两边进度实时同步。
                  </div>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    onClick={() => setInnerTab("dispatch")}
                  >
                    <Sparkles size={13} /> 去派发新任务
                  </button>
                </div>
              ) : (
                <>
                  {/* Run Summary Card */}
                  <div className="ot-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span
                          style={{
                            padding: "3px 9px",
                            borderRadius: 999,
                            fontSize: 11.5,
                            fontWeight: 700,
                            color: runVisual!.color,
                            background: runVisual!.bg,
                            border: `1px solid ${runVisual!.border}`,
                          }}
                        >
                          {runVisual!.label}
                        </span>
                        <span style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                          目标：{STAGE_META.find((s) => s.id === selectedRun.stop_at)?.shortLabel || selectedRun.stop_at}
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <button
                          type="button"
                          className="ot-btn ot-btn-subtle ot-btn-xs"
                          disabled={exportingDelivery}
                          onClick={() =>
                            void handleExportDelivery(
                              selectedRun.items.map((it) => it.ep_uid).filter((id): id is string => Boolean(id)),
                            )
                          }
                          title="将本批已生成的全部成片规范命名汇总导出到 99_delivery 目录"
                        >
                          <PackageCheck size={11} /> {exportingDelivery ? "导出中..." : "汇总导出投放包"}
                        </button>
                        {selectedRun.status === "RUNNING" && (
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ borderColor: "rgba(239,68,68,0.5)", color: "#FCA5A5", height: 28 }}
                            disabled={actingRunId === selectedRun.run_id}
                            onClick={() => void handleCancelRun()}
                          >
                            <Square size={12} /> 终止任务
                          </button>
                        )}
                      </div>
                    </div>

                    {/* 4-Stage Pipeline Strip */}
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6 }}>
                      {STAGE_META.map((stage, idx) => {
                        const reached = idx <= highestReachedIdx;
                        const isStopTarget = idx === targetStageIdx;
                        return (
                          <div
                            key={stage.id}
                            style={{
                              padding: "6px 6px",
                              borderRadius: 6,
                              border: `1px solid ${
                                isStopTarget
                                  ? "#3B82F6"
                                  : reached
                                    ? "rgba(16,185,129,0.45)"
                                    : "#232C3D"
                              }`,
                              background: reached
                                ? "rgba(16,185,129,0.12)"
                                : isStopTarget
                                  ? "rgba(37,99,235,0.12)"
                                  : "#10141d",
                              fontSize: 10.5,
                              color: reached ? "#6EE7B7" : isStopTarget ? "#93C5FD" : "#647188",
                              textAlign: "center",
                              fontWeight: reached || isStopTarget ? 700 : 500,
                            }}
                          >
                            {stage.shortLabel}
                          </div>
                        );
                      })}
                    </div>

                    {/* Metrics */}
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>
                      <div style={{ padding: "7px 9px", borderRadius: 6, background: "#10141d", border: "1px solid #20293a" }}>
                        <div style={{ fontSize: 10.5, color: "#9AA7BD" }}>已完成</div>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: "#F1F5F9" }}>
                          {selectedRun.completed_items} / {selectedRun.total_items}
                        </div>
                      </div>
                      <div style={{ padding: "7px 9px", borderRadius: 6, background: "#10141d", border: "1px solid #20293a" }}>
                        <div style={{ fontSize: 10.5, color: "#9AA7BD" }}>失败</div>
                        <div
                          style={{
                            fontSize: 13.5,
                            fontWeight: 700,
                            color: selectedRun.failed_items > 0 ? "#FCA5A5" : "#E2E8F0",
                          }}
                        >
                          {selectedRun.failed_items}
                        </div>
                      </div>
                      <div style={{ padding: "7px 9px", borderRadius: 6, background: "#10141d", border: "1px solid #20293a" }}>
                        <div style={{ fontSize: 10.5, color: "#9AA7BD" }}>预估消耗 / 上限</div>
                        <div style={{ fontSize: 13, fontWeight: 700, color: "#FCD34D" }}>
                          {selectedRun.spent_credits_est} / {selectedRun.max_total_credits}
                        </div>
                      </div>
                      <div style={{ padding: "7px 9px", borderRadius: 6, background: "#10141d", border: "1px solid #20293a" }}>
                        <div style={{ fontSize: 10.5, color: "#9AA7BD" }}>来源</div>
                        <div
                          style={{
                            fontSize: 11.5,
                            fontWeight: 600,
                            color: "#CBD5E1",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={SOURCE_LABELS[selectedRun.source]}
                        >
                          {SOURCE_LABELS[selectedRun.source]}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Checkpoint / Budget Approval Bar */}
                  {canApproveOrResume && (
                    <div
                      className="ot-card"
                      style={{
                        borderColor:
                          selectedRun.status === "AWAITING_APPROVAL"
                            ? "rgba(245,158,11,0.62)"
                            : "rgba(59,130,246,0.5)",
                        background:
                          selectedRun.status === "AWAITING_APPROVAL"
                            ? "rgba(245,158,11,0.09)"
                            : "rgba(37,99,235,0.09)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        {selectedRun.status === "AWAITING_APPROVAL" ? (
                          <ShieldAlert size={16} color="#FBBF24" />
                        ) : (
                          <PauseCircle size={16} color="#60A5FA" />
                        )}
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: "#F1F5F9" }}>
                          {selectedRun.status === "AWAITING_APPROVAL"
                            ? `预算已达上限（当前已预留 ${selectedRun.spent_credits_est} / 上限 ${selectedRun.max_total_credits} 积分），审批放行前不会扣费`
                            : `当前批次已安全停在「${STAGE_META.find((s) => s.id === selectedRun.stop_at)?.shortLabel || selectedRun.stop_at}」，确认无误后可继续推进`}
                        </div>
                      </div>

                      <div style={{ display: "flex", alignItems: "flex-end", gap: 10, flexWrap: "wrap" }}>
                        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "#9AA7BD", flex: "1 1 180px" }}>
                          <span>下一目标检查点 (nextStopAt)</span>
                          <select
                            className="ot-select"
                            style={{ height: 30, fontSize: 12 }}
                            value={resumeNextStopAt}
                            onChange={(e) => setResumeNextStopAt(e.target.value as AutopilotStopStage)}
                          >
                            {STAGE_META.map((st) => (
                              <option key={st.id} value={st.id}>
                                {st.title}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "#9AA7BD", width: 145 }}>
                          <span>新预算上限（积分）</span>
                          <input
                            type="number"
                            min={0}
                            step={100}
                            className="ot-input"
                            style={{ height: 30, fontSize: 12 }}
                            value={resumeMaxCredits}
                            onChange={(e) => setResumeMaxCredits(Math.max(0, Number(e.target.value) || 0))}
                          />
                        </label>

                        <button
                          type="button"
                          className="ot-btn ot-btn-primary"
                          style={{ height: 30 }}
                          disabled={actingRunId === selectedRun.run_id}
                          onClick={() => void handleResumeRun()}
                        >
                          <Play size={12} /> 审批放行并继续
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Per-Item List */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#CBD5E1" }}>
                      单集执行明细（{selectedRun.items.length}）
                    </div>
                    {selectedRun.items.map((item, idx) => {
                      const stVis = getItemStatusVisual(item.status);
                      const reachedIdx = getStageIndex(item.reached_stage);
                      return (
                        <div
                          key={`${item.ep_uid || "row"}-${idx}`}
                          className="ot-card"
                          style={{
                            padding: "10px 12px",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                              <span style={{ fontSize: 12, fontWeight: 700, color: "#93C5FD" }}>
                                {item.episode_id}
                              </span>
                              <span
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: 600,
                                  color: "#F1F5F9",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {item.title}
                              </span>
                              <span
                                style={{
                                  padding: "1px 7px",
                                  borderRadius: 999,
                                  fontSize: 10.5,
                                  fontWeight: 700,
                                  color: stVis.color,
                                  background: stVis.bg,
                                  flexShrink: 0,
                                }}
                              >
                                {stVis.label}
                              </span>
                            </div>

                            {item.ep_uid && (
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ height: 25, fontSize: 11, flexShrink: 0 }}
                                onClick={() => handleOpenItem(item)}
                              >
                                <ExternalLink size={11} /> 打开查看
                              </button>
                            )}
                          </div>

                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                              {STAGE_META.map((st, sIdx) => {
                                const doneDot = sIdx <= reachedIdx;
                                return (
                                  <span
                                    key={st.id}
                                    title={st.shortLabel}
                                    style={{
                                      width: 8,
                                      height: 8,
                                      borderRadius: "50%",
                                      background: doneDot ? "#10B981" : "#273247",
                                      display: "inline-block",
                                    }}
                                  />
                                );
                              })}
                              <span style={{ fontSize: 11.5, color: "#9AA7BD", marginLeft: 4 }}>
                                {item.stage_detail}
                              </span>
                            </div>

                            <span style={{ fontSize: 11, color: "#CBD5E1", flexShrink: 0 }}>
                              {item.estimated_credits > 0 ? `${item.estimated_credits} 积分` : "0 积分"}
                            </span>
                          </div>

                          {item.error && (
                            <div
                              style={{
                                padding: "5px 8px",
                                borderRadius: 6,
                                background: "rgba(239,68,68,0.12)",
                                border: "1px solid rgba(239,68,68,0.35)",
                                color: "#FCA5A5",
                                fontSize: 11,
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                            >
                              <AlertTriangle size={12} />
                              <span style={{ wordBreak: "break-word" }}>{item.error}</span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}

          {/* Collapsible External AI Integration Strip */}
          <div
            style={{
              marginTop: "auto",
              borderRadius: 8,
              border: "1px solid #222B3C",
              background: "#0c1119",
              overflow: "hidden",
            }}
          >
            <button
              type="button"
              onClick={() => setExternalInfoOpen((v) => !v)}
              style={{
                width: "100%",
                padding: "8px 12px",
                border: "none",
                background: "transparent",
                color: "#9AA7BD",
                fontSize: 11.5,
                fontWeight: 600,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                cursor: "pointer",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <CheckCircle2 size={12} color="#34D399" />
                外部 AI 协同接入信息（Antigravity / Codex CLI / Claude Code）
              </span>
              {externalInfoOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {externalInfoOpen && (
              <div
                style={{
                  padding: "8px 12px 10px",
                  borderTop: "1px solid #1C2433",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  fontSize: 11,
                  color: "#CBD5E1",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span>Sidecar API：{SIDECAR_BASE}</span>
                  <span>MCP 启动：`pnpm -C OpenTake/sidecar mcp`</span>
                  <span>已装 Skill：`magiclight-autopilot`</span>
                </div>
                <button type="button" className="ot-btn" style={{ height: 26, fontSize: 11 }} onClick={() => void handleCopyExternalInfo()}>
                  {copiedExternalInfo ? <Check size={11} color="#34D399" /> : <Copy size={11} />}
                  {copiedExternalInfo ? "已复制" : "复制接入信息"}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Sticky Dispatch Footer */}
        {innerTab === "dispatch" && (
          <div
            style={{
              padding: "12px 18px",
              borderTop: "1px solid #1E293B",
              background: "#0c1119",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexShrink: 0,
            }}
          >
            <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
              停止检查点：
              <strong style={{ color: "#E2E8F0" }}>
                {STAGE_META.find((s) => s.id === stopAt)?.shortLabel || stopAt}
              </strong>
              {" · 预算上限 "}
              <strong style={{ color: "#FCD34D" }}>{maxTotalCredits}</strong> 积分
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="ot-btn"
                onClick={() => setAutopilotDrawerOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary"
                disabled={dispatchInvalid}
                onClick={() => void handleDispatch()}
              >
                <Sparkles size={13} />
                {submitting ? "正在派发..." : "启动 AI Autopilot"}
              </button>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
