import { useState } from "react";
import {
  Bot,
  Clapperboard,
  FolderKanban,
  SlidersHorizontal,
  Sparkles,
  Cpu,
  ChevronDown,
  ListChecks,
  RefreshCw,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { useStudioStore, type StudioTab } from "../store/useStudioStore";
import { WindowControls } from "./WindowControls";

export function StudioTopBar() {
  const appView = useEditorUiStore((s) => s.view);
  const setAppView = useEditorUiStore((s) => s.setView);
  const pushToast = useEditorUiStore((s) => s.pushToast);

  const {
    sidecarOnline,
    studioPage,
    activeTab,
    activeProject,
    episodeDetail,
    dreaminaStatus,
    llmSnapshot,
    autopilotRun,
    taskCenterOpen,
    taskCenterSnapshot,
    setActiveTab,
    setStudioPage,
    setStudioShellActive,
    setAutopilotDrawerOpen,
    setTaskCenterOpen,
    refreshLlmProviders,
    selectLlmProvider,
    refreshDreamina,
    bootstrap,
  } = useStudioStore();

  const [specOpen, setSpecOpen] = useState(false);

  const isCreativeProj = activeProject?.workspace_mode === "creative";
  const currentTab: StudioTab | null = studioPage === "hub" ? null : activeTab;

  function openHub() {
    setStudioShellActive(true);
    setStudioPage("hub");
    if (appView !== "studio") setAppView("studio");
  }

  function handleSelectTab(tab: StudioTab) {
    if (!activeProject) {
      pushToast("请先选择或新建一个创意项目");
      openHub();
      return;
    }
    setStudioShellActive(true);
    setActiveTab(tab);
    if (appView !== "studio") setAppView("studio");
  }

  const activeLlm = llmSnapshot?.providers.find((p) => p.id === llmSnapshot.selectedId);
  const cap = episodeDetail?.episode.capacity_override || activeProject?.default_capacity || 30;
  const aspect = activeProject?.aspect_ratio || "9:16";
  const credits = dreaminaStatus?.data?.availableCredits;
  const scopedAutopilot =
    autopilotRun && activeProject && autopilotRun.project_code === activeProject.project_code
      ? autopilotRun
      : null;
  const activeTaskCount =
    (taskCenterSnapshot?.summary.running || 0) + (taskCenterSnapshot?.summary.queued || 0);
  const failedTaskCount = taskCenterSnapshot?.summary.failed || 0;
  const pendingActionCount = taskCenterSnapshot?.summary.pending_actions || 0;

  function openAutopilotDrawer() {
    setStudioShellActive(true);
    if (appView !== "studio") setAppView("studio");
    setAutopilotDrawerOpen(true);
  }

  const tabs: Array<{ id: StudioTab; label: string; icon: JSX.Element }> = isCreativeProj
    ? [
        { id: 1, label: "1. 资产库", icon: <FolderKanban size={13} /> },
        { id: 2, label: "2. 创意策划", icon: <Sparkles size={13} /> },
        { id: 3, label: "3. 分镜与提示词", icon: <Clapperboard size={13} /> },
        { id: 4, label: "4. 即梦生成与裂变", icon: <Cpu size={13} /> },
      ]
    : [
        { id: 1, label: "1. 立项与资产", icon: <FolderKanban size={13} /> },
        { id: 2, label: "2. 分镜与提示词", icon: <Sparkles size={13} /> },
        { id: 3, label: "3. 即梦抽卡监控", icon: <Cpu size={13} /> },
      ];

  return (
    <header className="ot-topbar" data-tauri-drag-region>
      {/* Left: Brand + Project Switcher */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, height: "100%", flexShrink: 0 }}>
        <div
          style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", flexShrink: 0 }}
          onClick={openHub}
          title="回到项目中心"
        >
          <div
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              background: "linear-gradient(135deg, #2563EB 0%, #38BDF8 100%)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow: "0 0 12px rgba(37, 99, 235, 0.35)",
            }}
          >
            <Clapperboard size={13} color="#fff" />
          </div>
          <span title="MagicLight AI Studio" style={{ fontWeight: 700, fontSize: 13.5, letterSpacing: "-0.01em", whiteSpace: "nowrap" }}>
            魔光 AI
          </span>
        </div>

        <button
          type="button"
          className="ot-pill"
          style={studioPage === "hub" && appView === "studio" ? { borderColor: "rgba(59,130,246,0.5)", color: "#fff" } : undefined}
          onClick={openHub}
          title="切换或新建项目"
        >
          <FolderKanban size={12} color="#94A3B8" />
          <span className="ot-pill-ellipsis">
            {activeProject ? `《${activeProject.project_name}》` : "项目大厅"}
          </span>
          <ChevronDown size={12} color="#64748B" />
        </button>
      </div>

      {/* Center: Stage Segmented Rail */}
      <nav className="ot-tab-strip" aria-label="Studio Stages">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`ot-tab-btn${currentTab === t.id ? " is-active" : ""}`}
            onClick={() => void handleSelectTab(t.id)}
          >
            {t.icon}
            <span>{t.label}</span>
          </button>
        ))}
      </nav>

      {/* Right: Engine/Spec Pill + Task Center + AI Dispatch + Dreamina + Window Controls */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, height: "100%", flexShrink: 0, position: "relative" }}>
        <button
          type="button"
          className="ot-pill"
          onClick={() => setSpecOpen((v) => !v)}
          title={`当前规格: ${cap}s · ${aspect}（点击切换本机分镜大模型或打开引擎中心）`}
        >
          <SlidersHorizontal size={12} color="#60A5FA" />
          <span>
            {activeLlm
              ? activeLlm.kind === "codex"
                ? "Codex"
                : activeLlm.kind === "antigravity"
                  ? "Antigravity"
                  : activeLlm.model
              : "选择引擎"}
          </span>
          <span className="ot-pill-sub" style={{ color: "#64748B", borderLeft: "1px solid rgba(148,163,184,0.18)", paddingLeft: 6 }}>
            {cap}s · {aspect}
          </span>
        </button>

        {specOpen && (
          <div
            className="ot-panel"
            style={{
              position: "absolute",
              top: 44,
              right: 120,
              width: 316,
              padding: 12,
              zIndex: 250,
              boxShadow: "0 16px 40px rgba(0,0,0,0.6)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>大模型引擎（{cap}s · {aspect}）</span>
              <button type="button" className="ot-btn ot-btn-ghost ot-btn-xs" onClick={() => void refreshLlmProviders(true)}>
                <RefreshCw size={11} /> 检索
              </button>
            </div>
            <div className="ot-studio-scroll" style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 220, overflowY: "auto" }}>
              {(llmSnapshot?.providers || []).map((pv) => (
                <button
                  key={pv.id}
                  type="button"
                  disabled={!pv.available}
                  onClick={() => {
                    void selectLlmProvider(pv.id);
                    setSpecOpen(false);
                  }}
                  style={{
                    textAlign: "left",
                    padding: "7px 9px",
                    borderRadius: 7,
                    border: `1px solid ${llmSnapshot?.selectedId === pv.id ? "rgba(59,130,246,0.55)" : "rgba(148,163,184,0.12)"}`,
                    background: llmSnapshot?.selectedId === pv.id ? "rgba(37,99,235,0.16)" : "#0B0E15",
                    color: pv.available ? "#F1F5F9" : "#64748B",
                    cursor: pv.available ? "pointer" : "not-allowed",
                    fontSize: 11.5,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{pv.label}</div>
                  <div style={{ fontSize: 10.5, color: "#94A3B8", marginTop: 1 }}>{pv.reason}</div>
                </button>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 8, borderTop: "1px solid rgba(148,163,184,0.12)" }}>
              <button
                type="button"
                className="ot-btn ot-btn-subtle ot-btn-xs"
                onClick={() => {
                  setSpecOpen(false);
                  setStudioShellActive(true);
                  setStudioPage("engines");
                }}
              >
                <Cpu size={11} /> 打开 AI 引擎中心
              </button>
              <button type="button" className="ot-btn ot-btn-ghost ot-btn-xs" onClick={() => setSpecOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          className="ot-pill"
          onClick={() => setTaskCenterOpen(!taskCenterOpen)}
          title="打开全局任务中心（查看后台队列进度、模型安装与环境待办）"
          style={
            activeTaskCount > 0
              ? { borderColor: "rgba(59,130,246,0.5)", color: "#93C5FD" }
              : failedTaskCount > 0
                ? { borderColor: "rgba(239,68,68,0.5)", color: "#FCA5A5" }
                : pendingActionCount > 0
                  ? { borderColor: "rgba(245,158,11,0.45)", color: "#FCD34D" }
                  : undefined
          }
        >
          <ListChecks
            size={12}
            color={
              activeTaskCount > 0
                ? "#60A5FA"
                : failedTaskCount > 0
                  ? "#F87171"
                  : pendingActionCount > 0
                    ? "#FBBF24"
                    : "#94A3B8"
            }
          />
          <span>
            {activeTaskCount > 0
              ? `任务 · ${activeTaskCount}`
              : failedTaskCount > 0
                ? `任务 · ${failedTaskCount}失败`
                : pendingActionCount > 0
                  ? `任务 · ${pendingActionCount}待配`
                  : "任务中心"}
          </span>
        </button>

        {activeProject && (
          <button
            type="button"
            className="ot-pill"
            onClick={openAutopilotDrawer}
            title="打开创意作品批量执行与投放导出控制台（AI Autopilot）"
            style={
              scopedAutopilot?.status === "RUNNING"
                ? { borderColor: "rgba(59,130,246,0.5)", color: "#93C5FD" }
                : scopedAutopilot?.status === "AWAITING_APPROVAL" || scopedAutopilot?.status === "PAUSED_AT_CHECKPOINT"
                  ? { borderColor: "rgba(245,158,11,0.5)", color: "#FCD34D" }
                  : undefined
            }
          >
            <Bot
              size={12}
              color={
                scopedAutopilot?.status === "AWAITING_APPROVAL" || scopedAutopilot?.status === "PAUSED_AT_CHECKPOINT"
                  ? "#FBBF24"
                  : "#60A5FA"
              }
            />
            <span>
              {scopedAutopilot?.status === "RUNNING"
                ? `批量 ${scopedAutopilot.completed_items}/${scopedAutopilot.total_items}`
                : scopedAutopilot?.status === "AWAITING_APPROVAL"
                  ? "批量待审批"
                  : scopedAutopilot?.status === "PAUSED_AT_CHECKPOINT"
                    ? "批量待放行"
                    : "批量执行"}
            </span>
          </button>
        )}

        <button
          type="button"
          className="ot-pill"
          onClick={() => (sidecarOnline ? void refreshDreamina() : void bootstrap())}
          title={
            !sidecarOnline
              ? "Sidecar 服务离线，点击尝试重连"
              : dreaminaStatus?.ok
                ? `即梦 CLI 已授权连接${credits !== undefined ? `（当前可用 ${credits} 积分）` : ""}，点击刷新状态`
                : "即梦 CLI 未授权，点击刷新状态"
          }
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: !sidecarOnline ? "#EF4444" : dreaminaStatus?.ok ? "#10B981" : "#F59E0B",
              boxShadow: !sidecarOnline
                ? "0 0 6px rgba(239,68,68,0.6)"
                : dreaminaStatus?.ok
                  ? "0 0 6px rgba(16,185,129,0.6)"
                  : "0 0 6px rgba(245,158,11,0.6)",
            }}
          />
          <span style={{ color: !sidecarOnline ? "#FCA5A5" : dreaminaStatus?.ok ? "#E2E8F0" : "#FCD34D" }}>
            {!sidecarOnline ? "离线重连" : dreaminaStatus?.ok ? (credits !== undefined ? `${credits} 积分` : "即梦在线") : "即梦未授权"}
          </span>
        </button>

        <WindowControls />
      </div>
    </header>
  );
}
