import { Suspense, lazy, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Wrench, X } from "lucide-react";
import { useEditorUiStore } from "../store/uiStore";
import { useStudioStore } from "./store/useStudioStore";
import { formatFriendlyStudioError } from "./utils/friendlyErrors";
import { StudioTopBar } from "./components/StudioTopBar";
import { StudioSidebar } from "./components/StudioSidebar";
import { CreateCreativeModal } from "./components/CreateCreativeModal";
import { CreativeBatchModal } from "./components/CreativeBatchModal";
import { StudioHubView } from "./pages/StudioHubView";
import "./styles/studio.css";

const BatchIssuesModal = lazy(() =>
  import("./components/BatchIssuesModal").then((m) => ({ default: m.BatchIssuesModal })),
);
const AutopilotDrawer = lazy(() =>
  import("./components/AutopilotDrawer").then((m) => ({ default: m.AutopilotDrawer })),
);
const Tab1AssetsWall = lazy(() =>
  import("./pages/Tab1_AssetsWall").then((m) => ({ default: m.Tab1AssetsWall })),
);
const Tab2PromptsBoard = lazy(() =>
  import("./pages/Tab2_PromptsBoard").then((m) => ({ default: m.Tab2PromptsBoard })),
);
const Tab3DrawMonitor = lazy(() =>
  import("./pages/Tab3_DrawMonitor").then((m) => ({ default: m.Tab3DrawMonitor })),
);
const Tab2CreativePlan = lazy(() =>
  import("./pages/Tab2CreativePlan").then((m) => ({ default: m.Tab2CreativePlan })),
);
const Tab3CreativeStoryboard = lazy(() =>
  import("./pages/Tab3CreativeStoryboard").then((m) => ({ default: m.Tab3CreativeStoryboard })),
);
const Tab4DreaminaStudio = lazy(() =>
  import("./pages/Tab4DreaminaStudio").then((m) => ({ default: m.Tab4DreaminaStudio })),
);
const GlobalAssetsView = lazy(() =>
  import("./pages/GlobalAssetsView").then((m) => ({ default: m.GlobalAssetsView })),
);
const ProjectOutputsView = lazy(() =>
  import("./pages/ProjectOutputsView").then((m) => ({ default: m.ProjectOutputsView })),
);
const AiEnginesCenterPage = lazy(() =>
  import("./pages/AiEnginesCenterPage").then((m) => ({ default: m.AiEnginesCenterPage })),
);
const TemplateLibraryModal = lazy(() =>
  import("./components/TemplateLibraryModal").then((m) => ({ default: m.TemplateLibraryModal })),
);
const TaskCenterDrawer = lazy(() =>
  import("./components/TaskCenterDrawer").then((m) => ({ default: m.TaskCenterDrawer })),
);

export function StudioApp() {
  const openSettingsPane = useEditorUiStore((s) => s.openSettingsPane);
  const {
    sidecarOnline,
    studioPage,
    activeProject,
    activeTab,
    mainMode,
    errorBanner,
    dreaminaStatus,
    llmSnapshot,
    setStudioShellActive,
    setError,
    bootstrap,
    startEventStream,
    setStudioPage,
    templateModalOpen,
    templateModalTargetEpUid,
    closeTemplateModal,
    refreshProjectEpisodes,
    openEpisode,
  } = useStudioStore();
  const isCreativeProj = activeProject?.workspace_mode === "creative";
  const [showRawError, setShowRawError] = useState(false);
  const [readinessDismissed, setReadinessDismissed] = useState(() => {
    try {
      return typeof sessionStorage !== "undefined" && sessionStorage.getItem("ml_readiness_dismissed") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    setShowRawError(false);
  }, [errorBanner]);

  const hasAvailableLlm = (llmSnapshot?.providers || []).some((p) => p.available);
  const dreaminaReady = Boolean(dreaminaStatus?.ok);
  const showReadinessGuide =
    sidecarOnline &&
    !readinessDismissed &&
    llmSnapshot !== null &&
    dreaminaStatus !== null &&
    (!hasAvailableLlm || !dreaminaReady);

  const friendlyErr = errorBanner ? formatFriendlyStudioError(errorBanner) : null;

  function handleDismissReadiness() {
    setReadinessDismissed(true);
    try {
      sessionStorage.setItem("ml_readiness_dismissed", "1");
    } catch {
      // ignore storage errors
    }
  }

  useEffect(() => {
    setStudioShellActive(true);
    void bootstrap();
    const unsub = startEventStream();
    return () => unsub();
  }, [bootstrap, startEventStream, setStudioShellActive]);

  return (
    <div className="ot-studio-root">
      <StudioTopBar />

      {showReadinessGuide && (
        <div
          style={{
            padding: "7px 18px",
            background: "rgba(245,158,11,0.11)",
            borderBottom: "1px solid rgba(245,158,11,0.38)",
            color: "#FDE68A",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <AlertTriangle size={14} color="#FBBF24" />
            <span style={{ fontWeight: 600 }}>环境就绪自检：</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#6EE7B7" }}>
              <CheckCircle2 size={12} /> 后台服务已就绪
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: hasAvailableLlm ? "#6EE7B7" : "#FCA5A5" }}>
              {hasAvailableLlm ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
              大模型引擎 {hasAvailableLlm ? "已就绪" : "未配置"}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: dreaminaReady ? "#6EE7B7" : "#FCD34D" }}>
              {dreaminaReady ? <CheckCircle2 size={12} /> : <AlertTriangle size={12} />}
              即梦 CLI {dreaminaReady ? "已授权" : "未登录"}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 24, fontSize: 11, borderColor: "rgba(245,158,11,0.55)", color: "#FDE68A" }}
              onClick={() => setStudioPage("engines")}
            >
              <Wrench size={11} /> 前往 AI 引擎中心配置
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 24, fontSize: 11, padding: "0 8px" }}
              onClick={handleDismissReadiness}
            >
              <X size={11} /> 稍后提醒
            </button>
          </div>
        </div>
      )}

      {friendlyErr && (
        <div
          className="ot-studio-scroll"
          style={{
            padding: "8px 18px",
            maxHeight: 150,
            overflowY: "auto",
            background: "rgba(239,68,68,0.16)",
            borderBottom: "1px solid rgba(239,68,68,0.45)",
            color: "#FCA5A5",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 12,
            flexShrink: 0,
          }}
        >
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", lineHeight: 1.45 }}>
              <span style={{ fontWeight: 600, color: "#FECACA" }}>{friendlyErr.title}</span>
              {friendlyErr.raw && friendlyErr.raw !== friendlyErr.title && (
                <button
                  type="button"
                  onClick={() => setShowRawError((v) => !v)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#FCA5A5",
                    fontSize: 11,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: 0,
                    textDecoration: "underline",
                  }}
                >
                  {showRawError ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  {showRawError ? "收起原始报错" : "查看原始报错"}
                </button>
              )}
            </div>
            {showRawError && friendlyErr.raw !== friendlyErr.title && (
              <div style={{ fontSize: 11, color: "#FCA5A5", opacity: 0.9, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                {friendlyErr.raw}
              </div>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {friendlyErr.action === "settings" && (
              <button
                type="button"
                className="ot-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() => openSettingsPane("storage")}
              >
                <Wrench size={11} /> {friendlyErr.actionLabel || "前往设置"}
              </button>
            )}
            <button
              type="button"
              className="ot-btn"
              style={{ height: 22 }}
              onClick={() => setError(null)}
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {studioPage === "hub" ? (
        <StudioHubView />
      ) : studioPage === "engines" ? (
        <Suspense
          fallback={
            <div style={{ padding: 24, color: "#9AA7BD", fontSize: 12 }}>正在加载 AI 引擎中心...</div>
          }
        >
          <AiEnginesCenterPage />
        </Suspense>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
          <StudioSidebar />
          <main style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: "hidden" }}>
            <Suspense
              fallback={
                <div style={{ padding: 24, color: "#9AA7BD", fontSize: 12 }}>
                  正在加载工作台模块...
                </div>
              }
            >
              {mainMode === "global_assets" ? (
                <GlobalAssetsView initialTab="assets" />
              ) : mainMode === "script_split" ? (
                <GlobalAssetsView initialTab="split" />
              ) : mainMode === "outputs" ? (
                <ProjectOutputsView />
              ) : mainMode === "templates" ? (
                <TemplateLibraryModal
                  open
                  embedded
                  epUid={templateModalTargetEpUid}
                  defaultCategoryId={activeProject?.default_category}
                  onClose={closeTemplateModal}
                  onApplied={async (res) => {
                    await refreshProjectEpisodes();
                    if (res?.episode?.ep_uid) {
                      await openEpisode(res.episode.ep_uid, 3);
                    }
                  }}
                />
              ) : isCreativeProj ? (
                activeTab === 1 ? (
                  <GlobalAssetsView initialTab="assets" />
                ) : activeTab === 2 ? (
                  <Tab2CreativePlan />
                ) : activeTab === 3 ? (
                  <Tab3CreativeStoryboard />
                ) : (
                  <Tab4DreaminaStudio />
                )
              ) : activeTab === 1 ? (
                <Tab1AssetsWall />
              ) : activeTab === 2 ? (
                <Tab2PromptsBoard />
              ) : (
                <Tab3DrawMonitor />
              )}
            </Suspense>
          </main>
        </div>
      )}

      {studioPage === "workspace" && (
        <Suspense fallback={null}>
          <BatchIssuesModal />
          <CreateCreativeModal />
          <CreativeBatchModal />
        </Suspense>
      )}

      {activeProject && (
        <Suspense fallback={null}>
          <AutopilotDrawer />
        </Suspense>
      )}

      <Suspense fallback={null}>
        <TaskCenterDrawer />
        <TemplateLibraryModal
          open={templateModalOpen}
          epUid={templateModalTargetEpUid}
          defaultCategoryId={activeProject?.default_category}
          onClose={closeTemplateModal}
          onApplied={async (res) => {
            await refreshProjectEpisodes();
            if (res?.episode?.ep_uid) {
              await openEpisode(res.episode.ep_uid, 3);
            }
          }}
        />
      </Suspense>
    </div>
  );
}
