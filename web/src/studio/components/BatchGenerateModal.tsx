import { useEffect, useState } from "react";
import { CheckCircle2, Clapperboard, Layers, Play, Sparkles, X } from "lucide-react";
import { studioApi } from "../api";
import type { BatchMode, BatchRunState, StudioEpisode } from "../types";

interface BatchGenerateModalProps {
  open: boolean;
  initialMode: BatchMode;
  projectCode: string;
  episodes: StudioEpisode[];
  defaultCapacity: 15 | 30;
  initialInstruction: string;
  initialSelectedEpUids?: string[];
  initialSkipExisting?: boolean;
  onClose: () => void;
  onStarted: (batch: BatchRunState) => void;
  onError: (msg: string) => void;
}

const MODE_CARDS: Array<{
  mode: BatchMode;
  title: string;
  subtitle: string;
}> = [
  {
    mode: "storyboards",
    title: "① 仅批量出电影分镜",
    subtitle: "阶段一：为所选剧集批量生成电影级分镜脚本（_storyboard.md）",
  },
  {
    mode: "prompts",
    title: "② 仅批量生 Seedance 提示词",
    subtitle: "阶段二：基于已有分镜与白名单批量编译提示词并校验入库",
  },
  {
    mode: "pipeline",
    title: "①→② 一键两阶段流水线",
    subtitle: "先全部批量出完电影分镜，再自动批量生完 Seedance 提示词",
  },
];

function parseEpisodeRangeNums(expr: string): Set<number> {
  const nums = new Set<number>();
  for (const part of expr.split(/[\s,，]+/)) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = token.match(/^(\d+)\s*(?:-|~|到|\.\.)\s*(\d+)$/);
    if (rangeMatch) {
      let a = Number(rangeMatch[1]);
      let b = Number(rangeMatch[2]);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b && i <= a + 500; i += 1) nums.add(i);
    } else if (/^\d+$/.test(token)) {
      nums.add(Number(token));
    }
  }
  return nums;
}

export function BatchGenerateModal({
  open,
  initialMode,
  projectCode,
  episodes,
  defaultCapacity,
  initialInstruction,
  initialSelectedEpUids,
  initialSkipExisting = true,
  onClose,
  onStarted,
  onError,
}: BatchGenerateModalProps) {
  const [mode, setMode] = useState<BatchMode>(initialMode);
  const [capacity, setCapacity] = useState<15 | 30>(defaultCapacity);
  const [concurrency, setConcurrency] = useState<number>(2);
  const [skipExisting, setSkipExisting] = useState<boolean>(initialSkipExisting);
  const [instruction, setInstruction] = useState<string>(initialInstruction);
  const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set());
  const [rangeText, setRangeText] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setCapacity(defaultCapacity);
    setSkipExisting(initialSkipExisting);
    setInstruction(initialInstruction);
    setRangeText("");
    setSubmitting(false);

    if (initialSelectedEpUids && initialSelectedEpUids.length > 0) {
      setSelectedUids(new Set(initialSelectedEpUids));
      return;
    }

    const withScript = episodes.filter((e) => e.script_word_count > 0);
    if (initialMode === "storyboards") {
      const pending = withScript.filter((e) => !e.has_storyboard);
      setSelectedUids(new Set((pending.length > 0 ? pending : withScript).map((e) => e.ep_uid)));
    } else if (initialMode === "prompts") {
      const pending = withScript.filter(
        (e) => (e.groups_count || 0) === 0 || (e.blocked_groups_count || 0) > 0,
      );
      setSelectedUids(new Set((pending.length > 0 ? pending : withScript).map((e) => e.ep_uid)));
    } else {
      setSelectedUids(new Set((withScript.length > 0 ? withScript : episodes).map((e) => e.ep_uid)));
    }
  }, [open, initialMode, defaultCapacity, initialInstruction, initialSelectedEpUids, initialSkipExisting, episodes]);

  if (!open) return null;

  const sortedEps = [...episodes].sort((a, b) => a.episode_num - b.episode_num);
  const blockedEps = sortedEps.filter((e) => (e.blocked_groups_count || 0) > 0);
  const selectedList = sortedEps.filter((e) => selectedUids.has(e.ep_uid)).map((e) => e.ep_uid);

  const toggleUid = (uid: string) => {
    setSelectedUids((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

  const applyRange = () => {
    const nums = parseEpisodeRangeNums(rangeText);
    if (nums.size === 0) return;
    setSelectedUids(
      new Set(sortedEps.filter((e) => nums.has(e.episode_num)).map((e) => e.ep_uid)),
    );
  };

  const handleStart = async () => {
    if (selectedList.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      const res = await studioApi.startBatch(projectCode, {
        mode,
        epUids: selectedList,
        capacity,
        concurrency,
        skipExisting,
        extraInstruction: instruction.trim() || undefined,
      });
      onStarted(res.batch);
      onClose();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="ot-modal-backdrop" onClick={onClose}>
      <div
        className="ot-panel"
        style={{
          width: "min(920px, 95vw)",
          maxHeight: "90vh",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, display: "flex", alignItems: "center", gap: 8 }}>
              <Layers size={17} color="#60A5FA" /> 批量分镜与提示词自动化工作台
            </div>
            <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 3 }}>
              支持整部剧多集并发自动生成：可单跑阶段一分镜、阶段二提示词，或两阶段串联全自动执行
            </div>
          </div>
          <button
            type="button"
            className="ot-btn"
            style={{ width: 30, padding: 0 }}
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        {/* Mode Selector */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10 }}>
          {MODE_CARDS.map((card) => {
            const active = mode === card.mode;
            return (
              <button
                key={card.mode}
                type="button"
                onClick={() => setMode(card.mode)}
                className={`ot-card${active ? " is-running" : ""}`}
                style={{
                  textAlign: "left",
                  cursor: "pointer",
                  padding: "11px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                  background: active
                    ? "linear-gradient(180deg, rgba(37, 99, 235, 0.22) 0%, #171d29 100%)"
                    : undefined,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700, color: active ? "#FFFFFF" : "#D4DCE8", display: "flex", alignItems: "center", gap: 6 }}>
                  {card.mode === "storyboards" ? (
                    <Clapperboard size={14} color={active ? "#93C5FD" : "#60A5FA"} />
                  ) : card.mode === "prompts" ? (
                    <Sparkles size={14} color={active ? "#93C5FD" : "#60A5FA"} />
                  ) : (
                    <Layers size={14} color={active ? "#34D399" : "#10B981"} />
                  )}
                  <span>{card.title}</span>
                </div>
                <div style={{ fontSize: 11.5, color: "#9AA7BD", lineHeight: 1.4 }}>{card.subtitle}</div>
              </button>
            );
          })}
        </div>

        {/* Execution Settings */}
        <div
          className="ot-card"
          style={{
            padding: "10px 12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 14,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
            <label style={{ fontSize: 12, color: "#CBD5E1", display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span>并发集数</span>
              <select
                className="ot-input"
                style={{ height: 28 }}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
              >
                <option value={1}>1 集串行（最稳妥）</option>
                <option value={2}>2 集并发（推荐）</option>
                <option value={3}>3 集并发</option>
                <option value={4}>4 集并发</option>
              </select>
            </label>

            {mode !== "storyboards" && (
              <label style={{ fontSize: 12, color: "#CBD5E1", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>提示词容量上限</span>
                <select
                  className="ot-input"
                  style={{ height: 28 }}
                  value={capacity}
                  onChange={(e) => setCapacity(Number(e.target.value) as 15 | 30)}
                >
                  <option value={30}>上限 30s (2.5)</option>
                  <option value={15}>上限 15s (2.0/2.5)</option>
                </select>
              </label>
            )}
          </div>

          <label
            style={{
              fontSize: 12,
              color: "#CBD5E1",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={skipExisting}
              onChange={(e) => setSkipExisting(e.target.checked)}
            />
            <span>跳过已有成果（断点续跑）</span>
          </label>
        </div>

        {/* Episode Selector */}
        <div
          className="ot-card"
          style={{
            padding: 12,
            flex: 1,
            minHeight: 190,
            display: "flex",
            flexDirection: "column",
            gap: 10,
            overflow: "hidden",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0", marginRight: 4 }}>
                选择剧集 ({selectedList.length}/{sortedEps.length})
              </span>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() => setSelectedUids(new Set(sortedEps.map((e) => e.ep_uid)))}
              >
                全选
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() => setSelectedUids(new Set())}
              >
                清空
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() =>
                  setSelectedUids(
                    new Set(
                      sortedEps
                        .filter((e) => e.script_word_count > 0 && !e.has_storyboard)
                        .map((e) => e.ep_uid),
                    ),
                  )
                }
              >
                仅选待出分镜
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                onClick={() =>
                  setSelectedUids(
                    new Set(
                      sortedEps
                        .filter(
                          (e) =>
                            e.script_word_count > 0 &&
                            ((e.groups_count || 0) === 0 || (e.blocked_groups_count || 0) > 0),
                        )
                        .map((e) => e.ep_uid),
                    ),
                  )
                }
              >
                仅选待出提示词
              </button>
              {blockedEps.length > 0 && (
                <button
                  type="button"
                  className="ot-btn ot-btn-danger"
                  style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                  onClick={() => {
                    setSelectedUids(new Set(blockedEps.map((e) => e.ep_uid)));
                    setSkipExisting(false);
                  }}
                >
                  仅选报错集 ({blockedEps.length})
                </button>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <input
                className="ot-input"
                style={{ width: 150, height: 26, fontSize: 11.5 }}
                placeholder="如 1-10 或 1,3,5-8"
                value={rangeText}
                onChange={(e) => setRangeText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyRange();
                  }
                }}
              />
              <button
                type="button"
                className="ot-btn"
                style={{ height: 26, padding: "0 9px", fontSize: 11 }}
                onClick={applyRange}
              >
                应用区间
              </button>
            </div>
          </div>

          <div
            className="ot-studio-scroll"
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: "auto",
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(152px, 1fr))",
              gap: 8,
              alignContent: "start",
              paddingRight: 4,
            }}
          >
            {sortedEps.map((ep) => {
              const checked = selectedUids.has(ep.ep_uid);
              const noScript = ep.script_word_count <= 0;
              const sbReady = Boolean(ep.has_storyboard);
              const grpCount = ep.groups_count || 0;
              const blkCount = ep.blocked_groups_count || 0;
              return (
                <div
                  key={ep.ep_uid}
                  onClick={() => toggleUid(ep.ep_uid)}
                  style={{
                    padding: "8px 9px",
                    borderRadius: 7,
                    border: `1px solid ${checked ? "#3B82F6" : "#232C3D"}`,
                    background: checked ? "rgba(37, 99, 235, 0.14)" : "#10141E",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 700, color: checked ? "#FFFFFF" : "#CBD5E1", display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        readOnly
                        style={{ pointerEvents: "none", margin: 0 }}
                      />
                      {ep.episode_id}
                    </span>
                    <span style={{ fontSize: 10.5, color: noScript ? "#F87171" : "#647188" }}>
                      {noScript ? "无剧本" : `${ep.script_word_count}字`}
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: 5, fontSize: 10.5, flexWrap: "wrap" }}>
                    <span
                      style={{
                        padding: "1px 5px",
                        borderRadius: 4,
                        background: sbReady ? "rgba(16, 185, 129, 0.14)" : "rgba(148, 163, 184, 0.1)",
                        color: sbReady ? "#34D399" : "#9AA7BD",
                      }}
                    >
                      {sbReady ? "分镜✓" : "待分镜"}
                    </span>
                    <span
                      style={{
                        padding: "1px 5px",
                        borderRadius: 4,
                        background:
                          blkCount > 0
                            ? "rgba(239, 68, 68, 0.16)"
                            : grpCount > 0
                              ? "rgba(59, 130, 246, 0.16)"
                              : "rgba(148, 163, 184, 0.1)",
                        color: blkCount > 0 ? "#FCA5A5" : grpCount > 0 ? "#93C5FD" : "#9AA7BD",
                      }}
                    >
                      {blkCount > 0 ? `⚠ ${blkCount}阻断` : grpCount > 0 ? `提示词 ${grpCount}组` : "待词"}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Shared Director Instruction */}
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <label style={{ fontSize: 12, fontWeight: 600, color: "#93C5FD" }}>
            批量导演附加要求（将注入每一集的生成提示词）
          </label>
          <textarea
            className="ot-input ot-studio-scroll"
            style={{ height: 52, resize: "vertical", fontSize: 12, lineHeight: 1.45 }}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="可选：统一的情绪节奏、景别运镜要求或本剧特别提示..."
          />
        </div>

        {/* Footer */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
          <span style={{ fontSize: 12, color: "#9AA7BD", display: "inline-flex", alignItems: "center", gap: 6 }}>
            <CheckCircle2 size={13} color="#34D399" />
            已选 {selectedList.length} 集 · 启动后后台并发执行，可随时切换剧集查看实时成果
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="ot-btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              disabled={selectedList.length === 0 || submitting}
              onClick={() => void handleStart()}
            >
              <Play size={13} />
              {submitting ? "正在启动..." : `开始批量任务（共 ${selectedList.length} 集）`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
