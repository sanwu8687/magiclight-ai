import { useEffect, useState } from "react";
import { Check, Eye, Search, Trash2, X } from "lucide-react";
import type { ProjectScriptEpisode } from "../types";

export interface ScriptLibraryPreviewModalProps {
  open: boolean;
  episodes: ProjectScriptEpisode[];
  initialEpisodeNum: number | null;
  selectedEpNums: number[];
  onToggleSelectEpisode: (epNum: number) => void;
  onClearLibrary: () => Promise<void> | void;
  onClose: () => void;
}

function parseStringArray(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function ScriptLibraryPreviewModal({
  open,
  episodes,
  initialEpisodeNum,
  selectedEpNums,
  onToggleSelectEpisode,
  onClearLibrary,
  onClose,
}: ScriptLibraryPreviewModalProps) {
  const [viewingEpNum, setViewingEpNum] = useState<number | null>(initialEpisodeNum);
  const [keyword, setKeyword] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKeyword("");
    setConfirmClear(false);
    setViewingEpNum(initialEpisodeNum ?? episodes[0]?.episode_num ?? null);
  }, [open, initialEpisodeNum, episodes]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const q = keyword.trim().toLowerCase();
  const filteredEpisodes = q
    ? episodes.filter(
        (ep) =>
          ep.episode_label.toLowerCase().includes(q) ||
          (ep.title || "").toLowerCase().includes(q) ||
          (ep.characters_json || "").toLowerCase().includes(q) ||
          (ep.content || "").toLowerCase().includes(q),
      )
    : episodes;

  const activeEp =
    episodes.find((ep) => ep.episode_num === viewingEpNum) ||
    filteredEpisodes[0] ||
    episodes[0] ||
    null;

  const characters = activeEp ? parseStringArray(activeEp.characters_json) : [];
  const tags = activeEp ? parseStringArray(activeEp.tags_json) : [];
  const isSelected = activeEp ? selectedEpNums.includes(activeEp.episode_num) : false;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="剧本核对预览"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        background: "rgba(2,6,23,0.75)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
    >
      <div
        className="ot-panel"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(1040px, 94vw)",
          height: "min(760px, 88vh)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          borderColor: "#334155",
          background: "#0B1120",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "11px 16px",
            borderBottom: "1px solid #1E293B",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Eye size={16} color="#60A5FA" />
            <span style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
              剧本原片核对预览（共 {episodes.length} 集）
            </span>
            <span style={{ fontSize: 11.5, color: "#94A3B8" }}>
              查看每集正文与出场人物，确认没有导入错剧本
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <Search size={12} color="#64748B" style={{ position: "absolute", left: 9, pointerEvents: "none" }} />
              <input
                className="ot-input"
                style={{ height: 28, width: 210, paddingLeft: 26, fontSize: 12 }}
                placeholder="搜集数 / 角色名 / 台词..."
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
              />
            </div>

            {episodes.length > 0 && (
              confirmClear ? (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{
                      height: 28,
                      fontSize: 11.5,
                      borderColor: "#EF4444",
                      background: "rgba(239,68,68,0.18)",
                      color: "#FCA5A5",
                    }}
                    onClick={() => void onClearLibrary()}
                  >
                    确认清空错剧本?
                  </button>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 28, fontSize: 11.5 }}
                    onClick={() => setConfirmClear(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 28, fontSize: 11.5, color: "#FCA5A5", borderColor: "rgba(239,68,68,0.35)" }}
                  onClick={() => setConfirmClear(true)}
                  title="如果导入错了剧本，可点此清空当前项目的剧本分集库并重新导入"
                >
                  <Trash2 size={12} /> 清空重导
                </button>
              )
            )}

            <button
              type="button"
              className="ot-btn"
              style={{ height: 28, width: 28, padding: 0, justifyContent: "center" }}
              onClick={onClose}
              title="关闭"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Body */}
        {episodes.length === 0 ? (
          <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#94A3B8", fontSize: 13 }}>
            当前项目剧本库为空，请先导入 `.txt / .md / .docx` 剧本或粘贴文本。
          </div>
        ) : (
          <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
            {/* Episode List Sidebar */}
            <div
              className="ot-studio-scroll"
              style={{
                width: 230,
                borderRight: "1px solid #1E293B",
                overflowY: "auto",
                padding: 8,
                display: "flex",
                flexDirection: "column",
                gap: 5,
                flexShrink: 0,
                background: "#080D19",
              }}
            >
              {filteredEpisodes.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12, color: "#64748B", textAlign: "center" }}>
                  无匹配集数
                </div>
              ) : (
                filteredEpisodes.map((ep) => {
                  const isActive = activeEp?.episode_num === ep.episode_num;
                  const checked = selectedEpNums.includes(ep.episode_num);
                  return (
                    <button
                      key={ep.script_ep_uid}
                      type="button"
                      onClick={() => setViewingEpNum(ep.episode_num)}
                      style={{
                        textAlign: "left",
                        padding: "8px 10px",
                        borderRadius: 6,
                        cursor: "pointer",
                        border: `1px solid ${isActive ? "#3B82F6" : checked ? "rgba(16,185,129,0.45)" : "#1E293B"}`,
                        background: isActive ? "rgba(37,99,235,0.22)" : checked ? "rgba(16,185,129,0.08)" : "#0F172A",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, color: isActive ? "#DBEAFE" : "#E2E8F0" }}>
                          {ep.episode_label}
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                          {checked && (
                            <span
                              style={{
                                fontSize: 9.5,
                                padding: "1px 5px",
                                borderRadius: 999,
                                background: "rgba(16,185,129,0.22)",
                                color: "#6EE7B7",
                                fontWeight: 700,
                              }}
                            >
                              已选
                            </span>
                          )}
                          <span style={{ fontSize: 10.5, color: "#FBBF24" }}>{ep.hook_score}</span>
                        </div>
                      </div>
                      <div
                        style={{
                          fontSize: 10.5,
                          color: "#94A3B8",
                          marginTop: 2,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {ep.word_count} 字 · {ep.scene_count} 场 · {ep.title || ep.summary || ""}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Active Episode Script Viewer */}
            {activeEp && (
              <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
                <div
                  style={{
                    padding: "10px 16px",
                    borderBottom: "1px solid #1E293B",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    flexWrap: "wrap",
                    background: "#0F172A",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 14, fontWeight: 700, color: "#F8FAFC" }}>
                        {activeEp.episode_label}
                        {activeEp.title ? ` · ${activeEp.title}` : ""}
                      </span>
                      <span style={{ fontSize: 11, color: "#94A3B8", fontFamily: "monospace" }}>
                        {activeEp.word_count} 字 · {activeEp.scene_count} 场 · 高能分 {activeEp.hook_score}
                      </span>
                    </div>
                    {(characters.length > 0 || tags.length > 0) && (
                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                        {characters.length > 0 && (
                          <span style={{ fontSize: 11, color: "#93C5FD" }}>
                            人物：{characters.slice(0, 12).join("、")}
                          </span>
                        )}
                        {tags.slice(0, 5).map((tag) => (
                          <span
                            key={tag}
                            style={{
                              fontSize: 10,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: "rgba(59,130,246,0.14)",
                              color: "#CBD5E1",
                            }}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`ot-btn ${isSelected ? "ot-btn-primary" : ""}`}
                    style={{
                      height: 30,
                      fontSize: 12,
                      flexShrink: 0,
                      ...(isSelected
                        ? { background: "#059669", borderColor: "#10B981" }
                        : {}),
                    }}
                    onClick={() => onToggleSelectEpisode(activeEp.episode_num)}
                  >
                    <Check size={13} />
                    {isSelected ? "已勾选用于发散（点击取消）" : "勾选此集用于 AI 发散"}
                  </button>
                </div>

                <pre
                  className="ot-studio-scroll"
                  style={{
                    flex: 1,
                    margin: 0,
                    padding: "16px 20px",
                    overflowY: "auto",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontFamily: "'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
                    fontSize: 13,
                    lineHeight: 1.8,
                    color: "#E2E8F0",
                    background: "#0B1120",
                  }}
                >
                  {activeEp.content || activeEp.summary || "（该集暂无剧本正文内容）"}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
