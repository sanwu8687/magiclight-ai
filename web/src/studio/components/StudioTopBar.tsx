import { useState } from "react";
import {
  Clapperboard,
  FolderKanban,
  SlidersHorizontal,
  Sparkles,
  Film,
  Cpu,
  ChevronDown,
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
    activeEpisodeUid,
    episodeDetail,
    dreaminaStatus,
    llmSnapshot,
    setActiveTab,
    setStudioPage,
    setStudioShellActive,
    refreshLlmProviders,
    selectLlmProvider,
    refreshDreamina,
    bootstrap,
  } = useStudioStore();

  const [specOpen, setSpecOpen] = useState(false);

  const currentTab: StudioTab | null =
    appView === "editor" ? 4 : studioPage === "hub" ? null : activeTab;

  function openHub() {
    setStudioShellActive(true);
    setStudioPage("hub");
    if (appView !== "studio") setAppView("studio");
  }

  async function handleSelectTab(tab: StudioTab) {
    if (tab !== 4) {
      if (!activeProject) {
        pushToast("请先选择或新建一个短剧项目");
        openHub();
        return;
      }
      setActiveTab(tab);
      if (appView !== "studio") setAppView("studio");
      return;
    }

    // Tab 4: 粗剪时间线 — open built bundle in native editor or switch directly to editor
    setStudioShellActive(true);
    setActiveTab(4);
    const bundlePath = episodeDetail?.bundle_path;
    if (bundlePath) {
      try {
        const { openProjectPath } = await import("../../store/projectActions");
        await openProjectPath(bundlePath);
        setAppView("editor");
      } catch (e) {
        pushToast(`打开工程失败: ${e instanceof Error ? e.message : String(e)}`);
        setAppView("editor");
      }
    } else {
      setAppView("editor");
    }
  }

  const activeLlm = llmSnapshot?.providers.find((p) => p.id === llmSnapshot.selectedId);
  const cap = episodeDetail?.episode.capacity_override || activeProject?.default_capacity || 30;
  const aspect = activeProject?.aspect_ratio || "9:16";
  const credits = dreaminaStatus?.data?.availableCredits;

  const tabs: Array<{ id: StudioTab; label: string; icon: JSX.Element }> = [
    { id: 1, label: "1. 立项与资产", icon: <FolderKanban size={13} /> },
    { id: 2, label: "2. 分镜与提示词", icon: <Sparkles size={13} /> },
    { id: 3, label: "3. 即梦抽卡监控", icon: <Cpu size={13} /> },
    { id: 4, label: "4. 粗剪时间线", icon: <Film size={13} /> },
  ];

  return (
    <header className="ot-topbar" data-tauri-drag-region>
      {/* Left: Brand + 4 Stage Tabs */}
      <div style={{ display: "flex", alignItems: "center", gap: 14, height: "100%", flex: "1 1 auto", minWidth: 0, overflow: "hidden" }}>
        <div
          style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", flexShrink: 0 }}
          onClick={openHub}
          title="回到项目与剪辑中心"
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
              boxShadow: "0 0 12px rgba(37, 99, 235, 0.45)",
            }}
          >
            <Clapperboard size={13} color="#fff" />
          </div>
          <span title="MagicLight AI Studio" style={{ fontWeight: 700, fontSize: 13.5, letterSpacing: "-0.01em", whiteSpace: "nowrap" }}>
            魔光 AI <span className="ot-brand-sub" style={{ fontWeight: 500, fontSize: 11, color: "#94A3B8", marginLeft: 4 }}>MagicLight</span>
          </span>
        </div>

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
      </div>

      {/* Draggable empty header bridge */}
      <div data-tauri-drag-region style={{ flex: "0 1 28px", height: "100%", minWidth: 6 }} />

      {/* Right: Spec Pill + Project Hub Pill + Dreamina Status + Window Controls */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, height: "100%", flexShrink: 0, position: "relative" }}>
        <button
          type="button"
          className="ot-pill"
          onClick={() => setSpecOpen((v) => !v)}
          title="切换基准档位与本机分镜大模型"
        >
          <SlidersHorizontal size={12} color="#60A5FA" />
          <span><span className="ot-pill-prefix">基准档位: </span>{cap}s | {aspect}</span>
          {activeLlm && (
            <span className="ot-pill-sub" style={{ color: "#9AA7BD", borderLeft: "1px solid #2A3548", paddingLeft: 6 }}>
              {activeLlm.kind === "codex"
                ? "Codex"
                : activeLlm.kind === "antigravity"
                  ? "Antigravity"
                  : activeLlm.model}
            </span>
          )}
        </button>

        {specOpen && (
          <div
            className="ot-panel"
            style={{
              position: "absolute",
              top: 40,
              right: 120,
              width: 310,
              padding: 12,
              zIndex: 250,
              boxShadow: "0 14px 32px rgba(0,0,0,0.55)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>本机模型工具（仅运行分镜师）</span>
              <button type="button" className="ot-btn" style={{ height: 24, padding: "0 8px" }} onClick={() => void refreshLlmProviders(true)}>
                <RefreshCw size={11} /> 检索
              </button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 220, overflowY: "auto" }}>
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
                    padding: "6px 8px",
                    borderRadius: 6,
                    border: `1px solid ${llmSnapshot?.selectedId === pv.id ? "#3B82F6" : "#232C3D"}`,
                    background: llmSnapshot?.selectedId === pv.id ? "rgba(37,99,235,0.18)" : "#10141D",
                    color: pv.available ? "#EEF2F8" : "#647188",
                    cursor: pv.available ? "pointer" : "not-allowed",
                    fontSize: 11,
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{pv.label}</div>
                  <div style={{ fontSize: 10, color: "#8F9BB0" }}>{pv.reason}</div>
                </button>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 6, borderTop: "1px solid #232C3D" }}>
              <span style={{ fontSize: 11, color: "#9AA7BD" }}>
                {activeEpisodeUid ? `当前剧集: ${activeEpisodeUid}` : "未选剧集"}
              </span>
              <button type="button" className="ot-btn" style={{ height: 24 }} onClick={() => setSpecOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          className="ot-pill"
          style={studioPage === "hub" && appView === "studio" ? { borderColor: "#3B82F6", color: "#fff" } : undefined}
          onClick={openHub}
          title="切换或新建项目"
        >
          <FolderKanban size={12} color="#9AA7BD" />
          <span className="ot-pill-ellipsis">
            <span className="ot-pill-prefix">项目: </span>
            {activeProject ? `《${activeProject.project_name}》` : "项目大厅"}
          </span>
          <ChevronDown size={12} color="#647188" />
        </button>

        <button
          type="button"
          className="ot-pill"
          onClick={() => (sidecarOnline ? void refreshDreamina() : void bootstrap())}
          title={sidecarOnline ? "点击刷新即梦 CLI 账号状态" : "Sidecar 离线，点击重连"}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: !sidecarOnline ? "#EF4444" : dreaminaStatus?.ok ? "#10B981" : "#F59E0B",
              boxShadow: !sidecarOnline
                ? "0 0 8px #EF4444"
                : dreaminaStatus?.ok
                  ? "0 0 8px #10B981"
                  : "0 0 8px #F59E0B",
            }}
          />
          <span style={{ color: !sidecarOnline ? "#FCA5A5" : dreaminaStatus?.ok ? "#6EE7B7" : "#FCD34D" }}>
            {!sidecarOnline ? (
              "Sidecar 离线 (重连)"
            ) : dreaminaStatus?.ok ? (
              <>
                <span className="ot-pill-prefix">即梦 CLI 已连接 · </span>
                {credits ?? "?"} 积分
              </>
            ) : (
              "即梦 CLI 未授权"
            )}
          </span>
        </button>

        <WindowControls />
      </div>
    </header>
  );
}
