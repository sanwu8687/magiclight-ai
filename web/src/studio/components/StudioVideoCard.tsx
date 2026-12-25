import { useEffect, useRef, useState } from "react";
import {
  Camera,
  Check,
  FolderOpen,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  Volume2,
  VolumeX,
  AlertTriangle,
  Clock,
  Sparkles,
} from "lucide-react";
import { mediaStreamUrl } from "../api";
import type { StudioVideoTake } from "../types";

function parseAspectRatioCss(aspect?: string | null): string {
  const s = (aspect || "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)$/);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w > 0 && h > 0) return `${w} / ${h}`;
  }
  return "9 / 16";
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const whole = Math.floor(sec);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function statusBadgeMeta(status: StudioVideoTake["status"]): {
  label: string;
  bg: string;
  fg: string;
  border: string;
} {
  switch (status) {
    case "COMPLETED":
      return {
        label: "已生成",
        bg: "rgba(16, 185, 129, 0.2)",
        fg: "#6EE7B7",
        border: "rgba(16, 185, 129, 0.4)",
      };
    case "FAILED":
      return {
        label: "失败",
        bg: "rgba(239, 68, 68, 0.22)",
        fg: "#FCA5A5",
        border: "rgba(239, 68, 68, 0.45)",
      };
    case "AWAITING_APPROVAL":
      return {
        label: "待确认",
        bg: "rgba(245, 158, 11, 0.22)",
        fg: "#FCD34D",
        border: "rgba(245, 158, 11, 0.45)",
      };
    case "SUBMITTED":
      return {
        label: "云端生成中",
        bg: "rgba(59, 130, 246, 0.22)",
        fg: "#93C5FD",
        border: "rgba(59, 130, 246, 0.45)",
      };
    default:
      return {
        label: "排队中",
        bg: "rgba(100, 116, 139, 0.25)",
        fg: "#CBD5E1",
        border: "rgba(148, 163, 184, 0.35)",
      };
  }
}

export interface StudioVideoCardProps {
  take: StudioVideoTake;
  aspectHint?: string | null;
  isMain?: boolean;
  onPreviewLightbox: (take: StudioVideoTake, videoUrl: string) => void;
  onRevealLocation: (absPath: string) => void;
  onSetMain?: (take: StudioVideoTake) => void;
  onHarvestFrame?: (take: StudioVideoTake) => void;
  onSyncRemote?: () => void;
  onApprove?: (takeUid: string) => void;
}

export function StudioVideoCard({
  take,
  aspectHint,
  isMain = false,
  onPreviewLightbox,
  onRevealLocation,
  onSetMain,
  onHarvestFrame,
  onSyncRemote,
  onApprove,
}: StudioVideoCardProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [duration, setDuration] = useState<number>(take.actual_duration_sec || 0);
  const [currentTime, setCurrentTime] = useState(0);
  const [naturalAspect, setNaturalAspect] = useState<string | null>(null);

  const videoUrl = mediaStreamUrl(take.abs_path);
  const badge = statusBadgeMeta(take.status);
  const frameAspect = naturalAspect || parseAspectRatioCss(aspectHint);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setNaturalAspect(null);
    setDuration(take.actual_duration_sec || 0);
  }, [take.take_uid, take.abs_path, take.actual_duration_sec]);

  function togglePlay() {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused || el.ended) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }

  function toggleMute(e: React.MouseEvent) {
    e.stopPropagation();
    const el = videoRef.current;
    const next = !muted;
    setMuted(next);
    if (el) el.muted = next;
  }

  function handleSeek(e: React.ChangeEvent<HTMLInputElement>) {
    e.stopPropagation();
    const el = videoRef.current;
    if (!el) return;
    const next = Number(e.target.value);
    el.currentTime = next;
    setCurrentTime(next);
  }

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div
      style={{
        borderRadius: 10,
        overflow: "hidden",
        background: "#0B111D",
        border: `1px solid ${isMain ? "#10B981" : "#223048"}`,
        boxShadow: isMain
          ? "0 0 0 1px rgba(16, 185, 129, 0.28), 0 10px 24px rgba(0, 0, 0, 0.42)"
          : "0 8px 20px rgba(0, 0, 0, 0.32)",
        display: "flex",
        flexDirection: "column",
        transition: "border-color 0.16s ease, box-shadow 0.16s ease",
      }}
    >
      {/* Video Frame Container (matches real aspect ratio, zero letterbox bars) */}
      <div
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onClick={() => {
          if (videoUrl) togglePlay();
        }}
        onDoubleClick={() => {
          if (videoUrl) onPreviewLightbox(take, videoUrl);
        }}
        title={videoUrl ? "单击播放/暂停 · 双击全屏大图预览" : badge.label}
        style={{
          position: "relative",
          width: "100%",
          aspectRatio: frameAspect,
          background: "linear-gradient(180deg, #090E17 0%, #05070B 100%)",
          cursor: videoUrl ? "pointer" : "default",
          overflow: "hidden",
          userSelect: "none",
        }}
      >
        {videoUrl ? (
          <video
            ref={videoRef}
            src={videoUrl}
            preload="metadata"
            playsInline
            muted={muted}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
              if (el.videoWidth > 0 && el.videoHeight > 0) {
                setNaturalAspect(`${el.videoWidth} / ${el.videoHeight}`);
              }
              if (Number.isFinite(el.duration) && el.duration > 0) {
                setDuration(el.duration);
              }
            }}
            style={{
              width: "100%",
              height: "100%",
              display: "block",
              objectFit: "cover",
              background: "#05070B",
            }}
          />
        ) : (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              padding: 14,
              textAlign: "center",
              color: "#94A3B8",
            }}
          >
            {take.status === "FAILED" ? (
              <AlertTriangle size={24} color="#F87171" />
            ) : take.status === "SUBMITTED" ? (
              <Sparkles size={24} color="#60A5FA" />
            ) : (
              <Clock size={24} color="#94A3B8" />
            )}
            <div style={{ fontSize: 12, fontWeight: 600, color: badge.fg }}>{badge.label}</div>
            {take.dreamina_node_id && (
              <div style={{ fontSize: 10.5, color: "#64748B", wordBreak: "break-all" }}>
                节点 {take.dreamina_node_id.slice(0, 14)}
              </div>
            )}
          </div>
        )}

        {/* Top Floating Overlay */}
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            padding: "8px 8px 18px",
            background: "linear-gradient(180deg, rgba(4, 7, 13, 0.82) 0%, rgba(4, 7, 13, 0) 100%)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 6,
            pointerEvents: "none",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            <span
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                padding: "2px 7px",
                borderRadius: 999,
                background: isMain ? "rgba(16, 185, 129, 0.25)" : "rgba(15, 23, 42, 0.78)",
                color: isMain ? "#6EE7B7" : "#E2E8F0",
                border: `1px solid ${isMain ? "rgba(16, 185, 129, 0.55)" : "rgba(148, 163, 184, 0.28)"}`,
                backdropFilter: "blur(6px)",
              }}
            >
              Take #{take.take_num}
              {isMain ? " · 主用 V1" : ""}
            </span>
            {take.variant_label?.trim() && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "2px 6px",
                  borderRadius: 999,
                  background: "rgba(139, 92, 246, 0.28)",
                  color: "#DDD6FE",
                  border: "1px solid rgba(167, 139, 250, 0.55)",
                  backdropFilter: "blur(6px)",
                  maxWidth: 130,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={take.variant_label}
              >
                {take.variant_label}
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 4, pointerEvents: "auto" }}>
            <span
              style={{
                fontSize: 10,
                fontWeight: 600,
                padding: "2px 6px",
                borderRadius: 999,
                background: badge.bg,
                color: badge.fg,
                border: `1px solid ${badge.border}`,
                backdropFilter: "blur(6px)",
              }}
            >
              {duration > 0 && take.status === "COMPLETED" ? formatClock(duration) : badge.label}
            </span>
            {videoUrl && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onPreviewLightbox(take, videoUrl);
                }}
                title="放大预览 (支持双击)"
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 999,
                  border: "1px solid rgba(148, 163, 184, 0.32)",
                  background: "rgba(9, 13, 22, 0.72)",
                  color: "#E2E8F0",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  backdropFilter: "blur(6px)",
                }}
              >
                <Maximize2 size={11} />
              </button>
            )}
          </div>
        </div>

        {/* Center Play / Pause Button */}
        {videoUrl && (!playing || hovered) && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              pointerEvents: "none",
            }}
          >
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: 999,
                background: "rgba(9, 14, 24, 0.74)",
                border: "1px solid rgba(255, 255, 255, 0.24)",
                color: "#F8FAFC",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                boxShadow: "0 8px 24px rgba(0, 0, 0, 0.48)",
                backdropFilter: "blur(8px)",
                transition: "transform 0.15s ease",
              }}
            >
              {playing ? (
                <Pause size={18} />
              ) : (
                <Play size={18} style={{ marginLeft: 2 }} />
              )}
            </div>
          </div>
        )}

        {/* Bottom Sleek Overlay Scrubber */}
        {videoUrl && (
          <div
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              padding: "16px 8px 7px",
              background: "linear-gradient(0deg, rgba(4, 7, 13, 0.88) 0%, rgba(4, 7, 13, 0) 100%)",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              opacity: !playing || hovered ? 1 : 0.78,
              transition: "opacity 0.16s ease",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                type="range"
                min={0}
                max={duration > 0 ? duration : 1}
                step={0.05}
                value={Math.min(currentTime, duration > 0 ? duration : 1)}
                onChange={handleSeek}
                aria-label="视频进度"
                style={{
                  flex: 1,
                  height: 3,
                  cursor: "pointer",
                  accentColor: isMain ? "#10B981" : "#60A5FA",
                  background: `linear-gradient(to right, ${isMain ? "#10B981" : "#60A5FA"} ${progressPct}%, rgba(255,255,255,0.22) ${progressPct}%)`,
                  borderRadius: 999,
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span
                style={{
                  fontSize: 10.5,
                  color: "#E2E8F0",
                  fontVariantNumeric: "tabular-nums",
                  letterSpacing: "0.02em",
                }}
              >
                {formatClock(currentTime)} / {formatClock(duration)}
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <button
                  type="button"
                  onClick={toggleMute}
                  title={muted ? "取消静音" : "静音"}
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 6,
                    border: "none",
                    background: "rgba(15, 23, 42, 0.55)",
                    color: "#CBD5E1",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                  }}
                >
                  {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Error Info if present */}
      {take.error_message && (
        <div
          style={{
            padding: "6px 8px",
            fontSize: 10.5,
            color: "#FCA5A5",
            background: "rgba(127, 29, 29, 0.2)",
            borderTop: "1px solid rgba(239, 68, 68, 0.25)",
          }}
        >
          {take.error_message}
        </div>
      )}

      {/* Action Footer */}
      <div
        style={{
          padding: "7px 8px",
          background: "#0F1624",
          borderTop: "1px solid #1C273B",
          display: "flex",
          gap: 5,
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        {take.abs_path && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, fontSize: 10.5, padding: "0 8px" }}
            onClick={() => onRevealLocation(take.abs_path!)}
            title="在系统文件管理器中定位该视频文件"
          >
            <FolderOpen size={11} /> 打开位置
          </button>
        )}
        {take.abs_path && onHarvestFrame && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, fontSize: 10.5, padding: "0 8px" }}
            onClick={() => onHarvestFrame(take)}
            title="截取此视频关键帧保存至资产库，方便下个镜头衔接引用"
          >
            <Camera size={11} /> 截帧存资产
          </button>
        )}
        {!isMain && take.abs_path && onSetMain && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, fontSize: 10.5, padding: "0 8px" }}
            onClick={() => onSetMain(take)}
            title="设为此镜头首选版本 V1"
          >
            <Check size={11} /> 设为主用
          </button>
        )}
        {take.status !== "COMPLETED" && take.dreamina_node_id && onSyncRemote && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 24, fontSize: 10.5, padding: "0 8px", borderColor: "#10B981", color: "#6EE7B7" }}
            onClick={onSyncRemote}
            title="若在即梦网页端已生成完成，点此直接下载该节点的成片到本地"
          >
            <RefreshCw size={11} /> 拉取远端成片
          </button>
        )}
        {take.status === "AWAITING_APPROVAL" && onApprove && (
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 24, fontSize: 10.5, padding: "0 8px" }}
            onClick={() => onApprove(take.take_uid)}
          >
            确认生成
          </button>
        )}
      </div>
    </div>
  );
}
