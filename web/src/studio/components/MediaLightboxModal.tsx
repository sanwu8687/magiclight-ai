import { useEffect } from "react";
import { Film, FolderOpen, Image as ImageIcon, X } from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";

export interface MediaLightboxItem {
  kind: "image" | "video";
  url: string;
  title: string;
  subtitle?: string;
  revealPath?: string;
}

export function MediaLightboxModal({
  item,
  onClose,
}: {
  item: MediaLightboxItem | null;
  onClose: () => void;
}) {
  const pushToast = useEditorUiStore((s) => s.pushToast);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 130,
        background: "rgba(4, 7, 12, 0.9)",
        backdropFilter: "blur(6px)",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
      onClick={onClose}
    >
      <div
        className="ot-panel"
        style={{
          maxWidth: "min(1080px, 94vw)",
          maxHeight: "92vh",
          padding: 14,
          display: "flex",
          flexDirection: "column",
          gap: 10,
          background: "#0B0E14",
          borderColor: "#263248",
          boxShadow: "0 24px 64px rgba(0,0,0,0.75)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            {item.kind === "video" ? (
              <Film size={15} color="#60A5FA" style={{ flexShrink: 0 }} />
            ) : (
              <ImageIcon size={15} color="#A78BFA" style={{ flexShrink: 0 }} />
            )}
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: 13.5,
                  fontWeight: 700,
                  color: "#F1F5F9",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {item.title}
              </div>
              {item.subtitle && (
                <div style={{ fontSize: 11, color: "#94A3B8", marginTop: 1 }}>{item.subtitle}</div>
              )}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {item.revealPath && (
              <button
                type="button"
                className="ot-btn"
                style={{ height: 28, padding: "0 10px" }}
                onClick={async () => {
                  try {
                    await studioApi.revealInExplorer(item.revealPath!);
                  } catch (e) {
                    pushToast(`打开位置失败: ${e instanceof Error ? e.message : String(e)}`);
                  }
                }}
                title="在系统文件管理器中定位该文件"
              >
                <FolderOpen size={13} /> 打开所在位置
              </button>
            )}
            <button
              type="button"
              className="ot-btn"
              style={{ height: 28, padding: "0 8px" }}
              onClick={onClose}
              title="关闭预览 (Esc)"
            >
              <X size={14} /> 关闭
            </button>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            overflow: "hidden",
            borderRadius: 8,
            background: "#05070B",
            border: "1px solid #1E293B",
          }}
        >
          {item.kind === "video" ? (
            <video
              src={item.url}
              controls
              autoPlay
              playsInline
              style={{
                maxWidth: "90vw",
                maxHeight: "78vh",
                display: "block",
                background: "#000",
              }}
            />
          ) : (
            <img
              src={item.url}
              alt={item.title}
              style={{
                maxWidth: "90vw",
                maxHeight: "78vh",
                objectFit: "contain",
                display: "block",
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
