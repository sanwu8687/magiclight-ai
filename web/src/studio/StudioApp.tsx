import { Suspense, lazy, useEffect } from "react";
import { Radio } from "lucide-react";
import { useStudioStore } from "./store/useStudioStore";
import { StudioTopBar } from "./components/StudioTopBar";
import { StudioSidebar } from "./components/StudioSidebar";
import { StudioHubView } from "./pages/StudioHubView";
import "./styles/studio.css";

const BatchIssuesModal = lazy(() =>
  import("./components/BatchIssuesModal").then((m) => ({ default: m.BatchIssuesModal })),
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
const GlobalAssetsView = lazy(() =>
  import("./pages/GlobalAssetsView").then((m) => ({ default: m.GlobalAssetsView })),
);
const ProjectOutputsView = lazy(() =>
  import("./pages/ProjectOutputsView").then((m) => ({ default: m.ProjectOutputsView })),
);

export function StudioApp() {
  const {
    studioPage,
    activeTab,
    mainMode,
    busyLabel,
    errorBanner,
    setStudioShellActive,
    setError,
    bootstrap,
    startEventStream,
  } = useStudioStore();

  useEffect(() => {
    setStudioShellActive(true);
    void bootstrap();
    const unsub = startEventStream();
    return () => unsub();
  }, [bootstrap, startEventStream, setStudioShellActive]);

  return (
    <div className="ot-studio-root">
      <StudioTopBar />

      {busyLabel && (
        <div
          style={{
            padding: "5px 18px",
            background: "rgba(37,99,235,0.18)",
            borderBottom: "1px solid rgba(59,130,246,0.45)",
            color: "#93C5FD",
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexShrink: 0,
          }}
        >
          <Radio size={13} /> <span>{busyLabel}</span>
        </div>
      )}

      {errorBanner && (
        <div
          style={{
            padding: "5px 18px",
            background: "rgba(239,68,68,0.16)",
            borderBottom: "1px solid rgba(239,68,68,0.45)",
            color: "#FCA5A5",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <span>{errorBanner}</span>
          <button type="button" className="ot-btn" style={{ height: 22 }} onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}

      {studioPage === "hub" ? (
        <StudioHubView />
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
        </Suspense>
      )}
    </div>
  );
}
