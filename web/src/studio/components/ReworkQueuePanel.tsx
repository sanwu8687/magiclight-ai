import { useState } from "react";
import {
  ArrowLeft,
  Check,
  Flame,
  Lock,
  Play,
  Sparkles,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { mediaStreamUrl, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { StudioTicket, StudioVideoTake } from "../types";

interface ReworkQueuePanelProps {
  runBusy: <T>(label: string, fn: () => Promise<T>) => Promise<T | null | undefined>;
  runVerifyCanvas: () => Promise<unknown>;
  onGoTimeline: () => Promise<void>;
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

export function ReworkQueuePanel({
  runBusy,
  runVerifyCanvas,
  onGoTimeline,
}: ReworkQueuePanelProps) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const { episodeDetail, refreshActiveEpisode } = useStudioStore();
  const [showResolved, setShowResolved] = useState(false);
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({});
  const [extraHints, setExtraHints] = useState<Record<string, string>>({});

  if (!episodeDetail) return null;

  const { episode, groups, takes, tickets } = episodeDetail;
  const openTickets = tickets.filter((t) => t.status === "OPEN");
  const resolvedTickets = tickets.filter((t) => t.status === "RESOLVED");
  const visibleTickets = showResolved ? tickets : openTickets;

  async function handleAiRewrite(tk: StudioTicket) {
    const res = await runBusy(`正在根据返修意见让 AI 重写 ${tk.ticket_id} 提示词...`, () =>
      studioApi.aiRewriteTicketPrompt(tk.ticket_id, {
        extraInstruction: extraHints[tk.ticket_id]?.trim() || undefined,
      }),
    );
    if (!res) return;
    setPromptDrafts((prev) => ({ ...prev, [tk.ticket_id]: res.suggestedPrompt }));
    await refreshActiveEpisode();
    pushToast(`AI 已生成修订提示词 (${res.usedProviderId})`);
  }

  async function handleApplyPrompt(tk: StudioTicket, text: string) {
    const res = await runBusy(`校验改词并锁本放行...`, () =>
      studioApi.applyTicketPrompt(tk.ticket_id, text),
    );
    if (!res) return;
    await refreshActiveEpisode();
    pushToast("改词已保存并通过格式校验，可直接重抽");
  }

  async function handleRedrawUnit(tk: StudioTicket) {
    if (!tk.group_uid) return;
    await runBusy(`正在同步节点并为返修单元重抽 1 卡...`, async () => {
      await studioApi.startDraw(episode.ep_uid, {
        groupUids: [tk.group_uid!],
        stageOnly: true,
      });
      await runVerifyCanvas();
      await studioApi.drawExtraTake(tk.group_uid!);
      await refreshActiveEpisode();
      await runVerifyCanvas();
    });
    pushToast("已提交/完成返修重抽，请对比新卡后点击【热替换回时间线】");
  }

  async function handleHotSwap(tk: StudioTicket, take: StudioVideoTake) {
    const res = await runBusy(`正在将 Take ${take.take_num} 热替换回时间线...`, () =>
      studioApi.hotSwapTicketTake(tk.ticket_id, take.take_uid),
    );
    if (!res) return;
    try {
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(res.bundlePath);
    } catch {
      // ok if timeline isn't currently mounted
    }
    await refreshActiveEpisode();
    pushToast(`已将 Take ${take.take_num} 热替换回时间线主轨并关闭返修工单`);
  }

  return (
    <div
      className="ot-studio-scroll"
      style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 20px 20px", display: "flex", flexDirection: "column", gap: 12 }}
    >
      {/* Toolbar */}
      <div
        className="ot-panel"
        style={{ padding: "10px 14px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>
            {episode.episode_id} 剪辑返修与重抽队列
          </div>
          <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 2 }}>
            闭环流程：查看剪辑抓拍问题帧 → AI 按意见改词 → 立即重抽 → 热替换回时间线主轨（保留其余手动剪辑）
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className={`ot-btn${showResolved ? " ot-btn-primary" : ""}`}
            style={{ height: 28, fontSize: 11.5 }}
            onClick={() => setShowResolved((v) => !v)}
          >
            {showResolved ? `隐藏已闭环 (${resolvedTickets.length})` : `显示已闭环 (${resolvedTickets.length})`}
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 28, fontSize: 11.5 }}
            onClick={() => void onGoTimeline()}
          >
            <ArrowLeft size={12} /> 装轨返回粗剪时间线
          </button>
        </div>
      </div>

      {visibleTickets.length === 0 ? (
        <div className="ot-panel" style={{ padding: 36, textAlign: "center", color: "#9AA7BD", fontSize: 13 }}>
          当前没有待处理的返修重抽工单。可在「4. 粗剪时间线」审片时点击【+ 标记返修】或右键视频片段发起返修。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {visibleTickets.map((tk) => {
            const group = groups.find((g) => g.group_uid === tk.group_uid);
            const groupTakes = tk.group_uid
              ? takes.filter((t) => t.group_uid === tk.group_uid && t.status === "COMPLETED")
              : [];
            const sourceTake = groupTakes.find((t) => t.take_uid === tk.source_take_uid);
            const tags = parseTags(tk.defect_tags);
            const currentPromptText =
              promptDrafts[tk.ticket_id] ??
              tk.suggested_prompt ??
              group?.prompt_text ??
              tk.original_prompt ??
              "";
            const isOpen = tk.status === "OPEN";

            return (
              <div
                key={tk.ticket_id}
                className="ot-card"
                style={{
                  padding: 14,
                  borderColor: isOpen ? "rgba(245,158,11,0.45)" : "rgba(16,185,129,0.4)",
                  display: "grid",
                  gridTemplateColumns: "300px 1.15fr 1fr",
                  gap: 14,
                }}
              >
                {/* Column 1: Problem Snapshot & Feedback */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span
                        style={{
                          fontSize: 10.5,
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: 4,
                          background: isOpen ? "rgba(245,158,11,0.2)" : "rgba(16,185,129,0.2)",
                          color: isOpen ? "#FCD34D" : "#6EE7B7",
                        }}
                      >
                        {isOpen ? "待返修" : "已热替换闭环"}
                      </span>
                      {group && (
                        <span style={{ fontSize: 12, fontWeight: 700, color: "#60A5FA" }}>{group.gid}</span>
                      )}
                      {tk.timecode && (
                        <span style={{ fontSize: 11, color: "#9AA7BD", fontFamily: "monospace" }}>@{tk.timecode}</span>
                      )}
                    </div>
                    <span style={{ fontSize: 10.5, color: "#647188" }}>{tk.reason_category}</span>
                  </div>

                  {tags.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                      {tags.map((tag) => (
                        <span
                          key={tag}
                          style={{
                            fontSize: 10.5,
                            padding: "2px 6px",
                            borderRadius: 4,
                            background: "#10141D",
                            border: "1px solid #232C3D",
                            color: "#FBBF24",
                          }}
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}

                  <div
                    style={{
                      padding: 8,
                      borderRadius: 6,
                      background: "#0B0E14",
                      border: "1px solid #232C3D",
                      fontSize: 12,
                      color: "#E2E8F0",
                      lineHeight: 1.5,
                    }}
                  >
                    {tk.comment}
                  </div>

                  {tk.snapshot_path && (
                    <div>
                      <div style={{ fontSize: 10.5, color: "#9AA7BD", marginBottom: 4 }}>问题画面抓帧参考</div>
                      <img
                        src={mediaStreamUrl(tk.snapshot_path)}
                        alt="问题帧"
                        style={{
                          width: "100%",
                          maxHeight: 170,
                          objectFit: "cover",
                          borderRadius: 6,
                          border: "1px solid #232C3D",
                        }}
                      />
                    </div>
                  )}

                  {sourceTake?.abs_path && (
                    <div>
                      <div style={{ fontSize: 10.5, color: "#647188", marginBottom: 3 }}>
                        原被打回成片 (Take {sourceTake.take_num})
                      </div>
                      <video
                        src={mediaStreamUrl(sourceTake.abs_path)}
                        controls
                        style={{ width: "100%", maxHeight: 140, borderRadius: 6, background: "#000" }}
                      />
                    </div>
                  )}
                </div>

                {/* Column 2: AI Prompt Rewrite & Validation */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#CBD5E1" }}>
                      {group ? `${group.gid} 提示词修订` : "未绑定生成单元"}
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="ot-btn ot-btn-primary"
                        style={{ height: 26, padding: "0 10px", fontSize: 11 }}
                        disabled={!tk.group_uid}
                        onClick={() => void handleAiRewrite(tk)}
                      >
                        <Sparkles size={11} /> AI 按意见改词
                      </button>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, padding: "0 10px", fontSize: 11 }}
                        disabled={!tk.group_uid || !currentPromptText.trim()}
                        onClick={() => void handleApplyPrompt(tk, currentPromptText)}
                      >
                        <Lock size={11} /> 保存改词并放行
                      </button>
                    </div>
                  </div>

                  <input
                    className="ot-input"
                    style={{ fontSize: 11.5 }}
                    placeholder="可选：补充额外 AI 改词要求（如：改为近景仰拍、取消快速运镜）..."
                    value={extraHints[tk.ticket_id] || ""}
                    onChange={(e) => setExtraHints((prev) => ({ ...prev, [tk.ticket_id]: e.target.value }))}
                  />

                  <textarea
                    className="ot-input ot-studio-scroll"
                    style={{
                      flex: 1,
                      minHeight: 190,
                      padding: 10,
                      fontSize: 11.5,
                      lineHeight: 1.55,
                      resize: "vertical",
                      fontFamily: "var(--font-mono, Consolas, monospace)",
                    }}
                    value={currentPromptText}
                    onChange={(e) => setPromptDrafts((prev) => ({ ...prev, [tk.ticket_id]: e.target.value }))}
                  />
                </div>

                {/* Column 3: Redraw & Hot-Swap Back to Timeline */}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#CBD5E1" }}>
                      重抽与热替换 ({groupTakes.length} 个成片)
                    </span>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="ot-btn ot-btn-primary"
                        style={{ height: 26, padding: "0 10px", fontSize: 11 }}
                        disabled={!tk.group_uid}
                        onClick={() => void handleRedrawUnit(tk)}
                      >
                        <Play size={11} /> 立即重抽 1 卡
                      </button>
                      {isOpen && (
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                          onClick={() =>
                            void studioApi.resolveTicket(tk.ticket_id).then(() => refreshActiveEpisode())
                          }
                        >
                          <Check size={11} /> 关闭
                        </button>
                      )}
                    </div>
                  </div>

                  {groupTakes.length === 0 ? (
                    <div
                      style={{
                        flex: 1,
                        padding: 16,
                        borderRadius: 8,
                        background: "#0B0E14",
                        border: "1px dashed #28344B",
                        fontSize: 12,
                        color: "#647188",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        textAlign: "center",
                      }}
                    >
                      完成左侧【保存改词并放行】后，点击上方【立即重抽 1 卡】，生成的新视频将直接显示在此处等待热替换。
                    </div>
                  ) : (
                    <div
                      className="ot-studio-scroll"
                      style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 310, overflowY: "auto" }}
                    >
                      {groupTakes.map((t) => {
                        const isReplacement = tk.replacement_take_uid === t.take_uid;
                        const isSource = tk.source_take_uid === t.take_uid;
                        return (
                          <div
                            key={t.take_uid}
                            style={{
                              padding: 8,
                              borderRadius: 7,
                              background: "#0B0E14",
                              border: `1px solid ${isReplacement ? "rgba(16,185,129,0.55)" : t.timeline_role === "MAIN_V1" ? "#3B82F6" : "#232C3D"}`,
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                <strong style={{ color: "#EEF2F8" }}>Take {t.take_num}</strong>
                                {t.timeline_role === "MAIN_V1" && (
                                  <span style={{ color: "#34D399", fontWeight: 700 }}>主轨 MAIN_V1</span>
                                )}
                                {isSource && (
                                  <span style={{ color: "#F87171" }}>原被打回版本</span>
                                )}
                                {isReplacement && (
                                  <span style={{ color: "#6EE7B7" }}>已热替换</span>
                                )}
                              </div>
                              <button
                                type="button"
                                className="ot-btn ot-btn-primary"
                                style={{ height: 24, padding: "0 8px", fontSize: 10.5 }}
                                onClick={() => void handleHotSwap(tk, t)}
                              >
                                <Flame size={11} /> 热替换回时间线
                              </button>
                            </div>
                            {t.abs_path && (
                              <video
                                src={mediaStreamUrl(t.abs_path)}
                                controls
                                style={{ width: "100%", maxHeight: 130, borderRadius: 5, background: "#000" }}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
