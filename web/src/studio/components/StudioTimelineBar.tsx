import { Suspense, lazy, useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Check,
  Download,
  Film,
  FolderKanban,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Ticket,
  Wand2,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import { StudioTopBar } from "./StudioTopBar";
import "../styles/studio.css";

const AiEditDirectorPanel = lazy(() =>
  import("./AiEditDirectorPanel").then((m) => ({ default: m.AiEditDirectorPanel })),
);
const DeliveryQcModal = lazy(() =>
  import("./DeliveryQcModal").then((m) => ({ default: m.DeliveryQcModal })),
);

export function StudioTimelineShell() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const setAppView = useEditorUiStore((s) => s.setView);
  const mediaPanelVisible = useEditorUiStore((s) => s.mediaPanelVisible);
  const inspectorPanelVisible = useEditorUiStore((s) => s.inspectorPanelVisible);
  const agentPanelVisible = useEditorUiStore((s) => s.agentPanelVisible);
  const toggleMediaPanel = useEditorUiStore((s) => s.toggleMediaPanel);
  const toggleInspectorPanel = useEditorUiStore((s) => s.toggleInspectorPanel);
  const toggleAgentPanel = useEditorUiStore((s) => s.toggleAgentPanel);
  const setExportDialogOpen = useEditorUiStore((s) => s.setExportDialogOpen);
  const {
    activeEpisodeUid,
    projectEpisodes,
    episodeDetail,
    tickets,
    openEpisode,
    refreshActiveEpisode,
    bootstrap,
    startEventStream,
    setActiveTab,
    setTab3SubView,
    openReworkModal,
  } = useStudioStore();

  const [showTickets, setShowTickets] = useState(false);
  const [directorOpen, setDirectorOpen] = useState(false);
  const [qcOpen, setQcOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function handleSmartBuild() {
    if (!activeEpisodeUid) return;
    setBusy(true);
    try {
      const res = await studioApi.smartBuildTimeline(activeEpisodeUid, {
        autoTrim: true,
        autoSelectBestTake: true,
        generateSrt: true,
      });
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(res.bundlePath);
      await refreshActiveEpisode();
      pushToast(
        `智能装轨完成：裁切 ${res.trimmedCount} 段气口，${res.srtPath ? `生成 ${res.srtCues} 条 SRT 字幕` : "已更新时间线"}`,
      );
    } catch (err) {
      pushToast(`智能装轨失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void bootstrap();
    const unsub = startEventStream();
    return () => unsub();
  }, [bootstrap, startEventStream]);

  const epTickets = tickets.filter(
    (t) => (!activeEpisodeUid || t.ep_uid === activeEpisodeUid) && t.status === "OPEN",
  );

  async function handleRebuild() {
    if (!activeEpisodeUid) {
      pushToast("请先选择一集");
      return;
    }
    try {
      setBusy(true);
      const res = await studioApi.buildTimeline(activeEpisodeUid);
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(res.bundlePath);
      await refreshActiveEpisode();
      pushToast(`重新装轨完成：${res.clips} 个片段 (${res.totalSec}s)`);
    } catch (e) {
      pushToast(`装轨失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleExport(format: "fcpxml" | "xmeml") {
    if (!activeEpisodeUid) {
      pushToast("请先选择一集");
      return;
    }
    try {
      setBusy(true);
      const res = await studioApi.exportTimeline(activeEpisodeUid, format);
      pushToast(`已导出 ${res.format.toUpperCase()}：${res.outputPath}`);
    } catch (e) {
      pushToast(`导出失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchEpisode(epUid: string) {
    await openEpisode(epUid, 4);
    const latest = useStudioStore.getState().episodeDetail;
    if (latest?.bundle_path) {
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(latest.bundle_path);
    }
  }

  return (
    <div className="ot-studio-root" style={{ height: "auto", flexShrink: 0 }}>
      <StudioTopBar />

      {/* Slim 36px Studio Rough-Cut Action Bar */}
      <div
        style={{
          height: 36,
          padding: "0 14px",
          background: "#0C1017",
          borderBottom: "1px solid #232C3D",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          fontSize: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {projectEpisodes.length > 0 && (
            <select
              className="ot-input"
              style={{ height: 24, padding: "0 8px", fontSize: 11, fontWeight: 700 }}
              value={activeEpisodeUid || ""}
              onChange={(e) => e.target.value && void handleSwitchEpisode(e.target.value)}
            >
              {projectEpisodes.map((ep) => (
                <option key={ep.ep_uid} value={ep.ep_uid}>
                  {ep.episode_id}
                </option>
              ))}
            </select>
          )}
          <span style={{ color: "#9AA7BD" }}>
            {episodeDetail
              ? `粗剪工作台 · 右键时间线片段可【保头补尾】或【整卡打回】`
              : "未关联 Studio 剧集 — 可直接剪辑当前工程或切回步骤 1~3 选集"}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, position: "relative" }}>
          <button
            type="button"
            className={`ot-btn${mediaPanelVisible ? " ot-btn-primary" : ""}`}
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            title="显示 / 隐藏素材面板 (Ctrl+0)"
            onClick={toggleMediaPanel}
          >
            <FolderKanban size={11} /> 素材
          </button>
          <button
            type="button"
            className={`ot-btn${inspectorPanelVisible ? " ot-btn-primary" : ""}`}
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            title="显示 / 隐藏属性检查器 (Ctrl+Alt+0)"
            onClick={toggleInspectorPanel}
          >
            <SlidersHorizontal size={11} /> 检查器
          </button>
          <button
            type="button"
            className={`ot-btn${agentPanelVisible ? " ot-btn-primary" : ""}`}
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            title="显示 / 隐藏 AI 剪辑助手 (Ctrl+Alt+A)"
            onClick={toggleAgentPanel}
          >
            <Bot size={11} /> AI 剪辑
          </button>
          <div style={{ width: 1, height: 14, background: "#232C3D", margin: "0 2px" }} />
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 24, padding: "0 9px", fontSize: 11 }}
            disabled={busy || !activeEpisodeUid}
            title="FFmpeg 首尾静音检测自动去气口 + 生成双语对话 SRT + 自动装轨"
            onClick={() => void handleSmartBuild()}
          >
            <Wand2 size={11} /> 智能装轨
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{
              height: 24,
              padding: "0 9px",
              fontSize: 11,
              borderColor: "rgba(96, 165, 250, 0.45)",
              color: "#93C5FD",
            }}
            disabled={!activeEpisodeUid}
            title="打开 Codex AI 剪辑导演，输出结构化裁切/选卡/返修建议"
            onClick={() => setDirectorOpen(true)}
          >
            <Sparkles size={11} /> AI 剪辑导演
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, padding: "0 9px", fontSize: 11 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleRebuild()}
          >
            <RefreshCw size={11} /> 一键重新装轨
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-amber"
            style={{ height: 24, padding: "0 9px", fontSize: 11 }}
            disabled={!activeEpisodeUid}
            title="发起结构化返修工单，送往 Step 3 返修重抽队列"
            onClick={() =>
              activeEpisodeUid &&
              openReworkModal({
                epUid: activeEpisodeUid,
                defaultMode: "redraw",
              })
            }
          >
            <AlertTriangle size={11} /> + 标记返修
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{
              height: 24,
              padding: "0 9px",
              fontSize: 11,
              borderColor: "rgba(16, 185, 129, 0.45)",
              color: "#6EE7B7",
            }}
            disabled={!activeEpisodeUid}
            title="运行成片交付质检并一键打包输出 MP4 + SRT + FCPXML/PR XML"
            onClick={() => setQcOpen(true)}
          >
            <ShieldCheck size={11} /> 交付质检打包
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 24, padding: "0 10px", fontSize: 11 }}
            title="导出 MP4 成片视频"
            onClick={() => setExportDialogOpen(true)}
          >
            <Film size={11} /> 导出 MP4
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, padding: "0 10px", fontSize: 11 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleExport("fcpxml")}
          >
            <Download size={11} /> 导出 FCPXML
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, padding: "0 9px", fontSize: 11 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleExport("xmeml")}
          >
            <Download size={11} /> 导出 PR XML
          </button>
          <button
            type="button"
            className={`ot-btn${epTickets.length > 0 ? " ot-btn-amber" : ""}`}
            style={{ height: 24, padding: "0 9px", fontSize: 11 }}
            onClick={() => setShowTickets((v) => !v)}
          >
            <Ticket size={11} /> 工单 ({epTickets.length})
          </button>

          {showTickets && (
            <div
              className="ot-panel ot-studio-scroll"
              style={{
                position: "absolute",
                top: 30,
                right: 0,
                width: 320,
                maxHeight: 280,
                overflowY: "auto",
                padding: 10,
                zIndex: 250,
                boxShadow: "0 14px 32px rgba(0,0,0,0.6)",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 700 }}>待处理打回 / 补抽工单 ({epTickets.length})</div>
                <button
                  type="button"
                  className="ot-btn ot-btn-amber"
                  style={{ height: 22, padding: "0 8px", fontSize: 10 }}
                  onClick={() => {
                    setShowTickets(false);
                    setTab3SubView("rework");
                    setActiveTab(3);
                    setAppView("studio");
                  }}
                >
                  进入返修重抽队列 <ArrowRight size={10} />
                </button>
              </div>
              {epTickets.length === 0 ? (
                <div style={{ fontSize: 11, color: "#647188" }}>暂无待处理工单</div>
              ) : (
                epTickets.map((tk) => (
                  <div key={tk.ticket_id} className="ot-card" style={{ padding: 8, fontSize: 11, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <div>
                      <div style={{ fontWeight: 600, color: "#FBBF24" }}>{tk.reason_category}</div>
                      <div style={{ color: "#CBD5E1" }}>{tk.comment}</div>
                    </div>
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 22, padding: "0 6px", fontSize: 10 }}
                      onClick={() =>
                        void studioApi.resolveTicket(tk.ticket_id).then(() => refreshActiveEpisode())
                      }
                    >
                      <Check size={10} /> 完成
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      <Suspense fallback={null}>
        {directorOpen && (
          <AiEditDirectorPanel open={directorOpen} onClose={() => setDirectorOpen(false)} />
        )}
        {qcOpen && <DeliveryQcModal open={qcOpen} onClose={() => setQcOpen(false)} />}
      </Suspense>
    </div>
  );
}
