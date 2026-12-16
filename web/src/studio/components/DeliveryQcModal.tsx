import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  PackageCheck,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Wrench,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { DeliveryPackageResult, DeliveryQcItem, DeliveryQcReport } from "../types";

interface DeliveryQcModalProps {
  open: boolean;
  onClose: () => void;
}

function severityBadge(sev: DeliveryQcItem["severity"]) {
  if (sev === "PASS") {
    return { label: "通过", color: "#34D399", bg: "rgba(16,185,129,0.16)", Icon: CheckCircle2 };
  }
  if (sev === "WARN") {
    return { label: "警告", color: "#FBBF24", bg: "rgba(245,158,11,0.16)", Icon: AlertTriangle };
  }
  return { label: "阻塞", color: "#F87171", bg: "rgba(239,68,68,0.18)", Icon: ShieldAlert };
}

export function DeliveryQcModal({ open, onClose }: DeliveryQcModalProps) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const setAppView = useEditorUiStore((s) => s.setView);
  const { activeEpisodeUid, episodeDetail, refreshActiveEpisode, setActiveTab, setTab3SubView } =
    useStudioStore();

  const [qc, setQc] = useState<DeliveryQcReport | null>(null);
  const [packaged, setPackaged] = useState<DeliveryPackageResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [packaging, setPackaging] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const [includeMp4, setIncludeMp4] = useState(true);
  const [includeSrt, setIncludeSrt] = useState(true);
  const [includeFcpxml, setIncludeFcpxml] = useState(true);
  const [includeXmeml, setIncludeXmeml] = useState(true);

  async function refreshQc() {
    if (!activeEpisodeUid) return;
    setLoading(true);
    setErrMsg(null);
    try {
      const report = await studioApi.runDeliveryQc(activeEpisodeUid);
      setQc(report);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open && activeEpisodeUid) {
      setPackaged(null);
      void refreshQc();
    }
  }, [open, activeEpisodeUid]);

  if (!open) return null;

  async function handleQuickHint(hint: DeliveryQcItem["actionHint"]) {
    if (!activeEpisodeUid || !hint) return;
    if (hint === "open_rework") {
      onClose();
      setTab3SubView("rework");
      setActiveTab(3);
      setAppView("studio");
      return;
    }
    setLoading(true);
    setErrMsg(null);
    try {
      if (hint === "generate_srt") {
        const res = await studioApi.generateTimelineSrt(activeEpisodeUid);
        pushToast(`已生成 ${res.cueCount} 条字幕 (${res.srtPath})`);
      } else if (hint === "smart_build") {
        const res = await studioApi.smartBuildTimeline(activeEpisodeUid, {
          autoTrim: true,
          autoSelectBestTake: true,
          generateSrt: true,
        });
        const { openProjectPath } = await import("../../store/projectActions");
        await openProjectPath(res.bundlePath);
        pushToast("已完成智能装轨与字幕对齐");
      }
      await refreshActiveEpisode();
      await refreshQc();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handlePackage(force: boolean) {
    if (!activeEpisodeUid) return;
    setPackaging(true);
    setErrMsg(null);
    try {
      const res = await studioApi.packageDelivery(activeEpisodeUid, {
        includeMp4,
        includeSrt,
        includeFcpxml,
        includeXmeml,
        force,
      });
      setPackaged(res);
      setQc(res.qc);
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(res.bundlePath);
      await refreshActiveEpisode();
      pushToast(`全套成片交付打包完成（总长 ${res.totalDurationSec}s）`);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPackaging(false);
    }
  }

  const overallBadge = qc ? severityBadge(qc.status) : null;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 520,
        background: "rgba(6, 10, 18, 0.72)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="ot-panel ot-studio-scroll"
        style={{
          width: "min(680px, 96vw)",
          maxHeight: "88vh",
          overflowY: "auto",
          padding: 18,
          border: "1px solid #2D3B55",
          boxShadow: "0 24px 64px rgba(0,0,0,0.7)",
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
      >
        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700, color: "#EEF2F8", display: "flex", alignItems: "center", gap: 7 }}>
              <ShieldCheck size={16} color="#60A5FA" /> 阶段三 · 成片交付质检与一键打包
            </div>
            <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 2 }}>
              分集：{episodeDetail?.episode.episode_id || activeEpisodeUid} ｜ 导出前自动核查未闭环工单、缺失素材、过期 Take 与字幕时长
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 28, padding: "0 9px", fontSize: 11.5 }}
              disabled={loading || packaging}
              onClick={() => void refreshQc()}
            >
              <RefreshCw size={12} /> 复检
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ width: 28, height: 28, padding: 0, justifyContent: "center" }}
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Summary Strip */}
        {qc && overallBadge && (
          <div
            className="ot-card"
            style={{
              padding: "10px 12px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 4,
                  padding: "3px 9px",
                  borderRadius: 999,
                  fontSize: 11.5,
                  fontWeight: 700,
                  background: overallBadge.bg,
                  color: overallBadge.color,
                }}
              >
                <overallBadge.Icon size={13} /> 综合状态：{overallBadge.label}
              </span>
              <span style={{ fontSize: 12, color: "#CBD5E1" }}>
                有效片段 <strong style={{ color: "#EEF2F8" }}>{qc.clipCount}/{qc.totalGroups}</strong> 组 ·
                总时长 <strong style={{ color: "#93C5FD" }}>{qc.totalDurationSec}s</strong> ·
                字幕 <strong style={{ color: "#EEF2F8" }}>{qc.srtCues}</strong> 条 ·
                待返修 <strong style={{ color: qc.openTicketsCount > 0 ? "#FBBF24" : "#34D399" }}>{qc.openTicketsCount}</strong> 条
              </span>
            </div>
          </div>
        )}

        {/* 6 QC Checklist Items */}
        {qc && (
          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            {qc.items.map((item) => {
              const badge = severityBadge(item.severity);
              return (
                <div
                  key={item.id}
                  className="ot-card"
                  style={{
                    padding: "9px 11px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        padding: "2px 7px",
                        borderRadius: 5,
                        fontSize: 10.5,
                        fontWeight: 700,
                        background: badge.bg,
                        color: badge.color,
                        flexShrink: 0,
                        marginTop: 1,
                      }}
                    >
                      <badge.Icon size={11} /> {badge.label}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, color: "#EEF2F8" }}>{item.title}</div>
                      <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 2 }}>{item.detail}</div>
                    </div>
                  </div>
                  {item.actionHint && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-amber"
                      style={{ height: 25, padding: "0 9px", fontSize: 11, flexShrink: 0 }}
                      disabled={loading || packaging}
                      onClick={() => void handleQuickHint(item.actionHint)}
                    >
                      <Wrench size={11} />
                      {item.actionHint === "open_rework"
                        ? "去返修队列"
                        : item.actionHint === "generate_srt"
                          ? "一键生字幕"
                          : "智能装轨"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Deliverable Selection */}
        <div className="ot-card" style={{ padding: 11, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#CBD5E1" }}>选择一并打包输出的交付物：</div>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, color: "#E2E8F0" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={includeMp4} onChange={(e) => setIncludeMp4(e.target.checked)} />
              粗剪成片 (.mp4)
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={includeSrt} onChange={(e) => setIncludeSrt(e.target.checked)} />
              SRT 字幕 (.srt)
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={includeFcpxml} onChange={(e) => setIncludeFcpxml(e.target.checked)} />
              Final Cut XML (.fcpxml)
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={includeXmeml} onChange={(e) => setIncludeXmeml(e.target.checked)} />
              Premiere XML (.xml)
            </label>
          </div>
        </div>

        {errMsg && (
          <div style={{ fontSize: 11.5, color: "#FCA5A5", background: "rgba(239,68,68,0.14)", padding: "8px 10px", borderRadius: 6 }}>
            {errMsg}
          </div>
        )}

        {packaged && (
          <div className="ot-card" style={{ padding: 11, borderColor: "#10B981", background: "rgba(16,185,129,0.08)", display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: "#6EE7B7" }}>
                ✓ 成片与工程文件已归档至 06_timeline（同步纳入「产出文件」）
              </div>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() => void studioApi.revealInExplorer(packaged.outputDir)}
              >
                <FolderOpen size={11} /> 打开交付目录
              </button>
            </div>
            <div style={{ fontSize: 11, color: "#CBD5E1", fontFamily: "monospace", display: "flex", flexDirection: "column", gap: 2 }}>
              {packaged.mp4Path && <div>• MP4 成片：{packaged.mp4Path}</div>}
              {packaged.srtPath && <div>• SRT 字幕：{packaged.srtPath}</div>}
              {packaged.fcpxmlPath && <div>• FCPXML：{packaged.fcpxmlPath}</div>}
              {packaged.xmemlPath && <div>• PR XML：{packaged.xmemlPath}</div>}
              <div>• 质检报告：{packaged.reportPath}</div>
            </div>
          </div>
        )}

        {/* Footer Action */}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="ot-btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 34, padding: "0 16px", fontSize: 12.5 }}
            disabled={loading || packaging || !qc || qc.clipCount === 0}
            onClick={() => void handlePackage(qc?.status === "BLOCK")}
          >
            <PackageCheck size={14} />
            {packaging ? "正在 FFmpeg 合成与打包交付物..." : "一键生成质检交付包 (MP4 + SRT + XML)"}
          </button>
        </div>
      </div>
    </div>
  );
}
