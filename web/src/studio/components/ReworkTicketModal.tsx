import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, Scissors, Sparkles, X } from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";

const PRESET_DEFECT_TAGS = [
  "人物崩坏/穿模",
  "动作不连贯",
  "口型/台词错位",
  "构图/景别不对",
  "光影/场景穿帮",
  "尾段崩坏",
];

export function ReworkTicketModal() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    reworkModalTarget,
    closeReworkModal,
    episodeDetail,
    refreshActiveEpisode,
    setActiveTab,
    setTab3SubView,
  } = useStudioStore();

  const [mode, setMode] = useState<"redraw" | "tail_patch">("redraw");
  const [timecodeSec, setTimecodeSec] = useState<string>("0.50");
  const [selectedTags, setSelectedTags] = useState<string[]>(["人物崩坏/穿模"]);
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!reworkModalTarget) return;
    const nextMode = reworkModalTarget.defaultMode || "redraw";
    setMode(nextMode);
    setTimecodeSec(
      typeof reworkModalTarget.timecodeSec === "number"
        ? reworkModalTarget.timecodeSec.toFixed(2)
        : "0.50",
    );
    setSelectedTags(
      nextMode === "tail_patch" ? ["尾段崩坏", "动作不连贯"] : ["人物崩坏/穿模"],
    );
    setComment("");
    setErrMsg(null);
  }, [reworkModalTarget]);

  if (!reworkModalTarget) return null;

  function toggleTag(tag: string) {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  }

  async function handleSubmit(jumpToQueue: boolean) {
    if (!reworkModalTarget) return;
    setSubmitting(true);
    setErrMsg(null);
    try {
      const parsedSec = Number(timecodeSec);
      const tc = Number.isFinite(parsedSec) && parsedSec >= 0 ? parsedSec : undefined;
      const finalComment =
        comment.trim() ||
        (mode === "tail_patch"
          ? `在 ${(tc ?? 4.0).toFixed(2)}s 处保头补尾续抽`
          : selectedTags.join(" / ") || "画面未达预期，需 AI 改词重抽");

      const ticket = await studioApi.createStructuredTicket({
        epUid: reworkModalTarget.epUid,
        groupUid: reworkModalTarget.groupUid,
        takeUid: reworkModalTarget.takeUid,
        mediaPath: reworkModalTarget.mediaPath,
        mode,
        timecodeSec: tc,
        defectTags: selectedTags,
        reasonCategory: mode === "tail_patch" ? "TAIL_PATCH_15S" : "DRAW_DEFECT",
        comment: finalComment,
      });

      await refreshActiveEpisode();
      pushToast(
        mode === "tail_patch"
          ? `已截取尾帧并生成补丁返修工单 ${ticket.ticket_id}`
          : `已截取问题画面并创建返修工单 ${ticket.ticket_id}`,
      );
      closeReworkModal();

      if (jumpToQueue) {
        setTab3SubView("rework");
        setActiveTab(3);
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  const targetGroup = episodeDetail?.groups.find(
    (g) =>
      g.group_uid === reworkModalTarget.groupUid ||
      episodeDetail.takes.some(
        (t) => t.group_uid === g.group_uid && t.take_uid === reworkModalTarget.takeUid,
      ),
  );

  return (
    <div
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) closeReworkModal();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1100,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(5, 8, 14, 0.72)",
        backdropFilter: "blur(8px)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="发起剪辑返修与重抽"
        className="ot-studio-root"
        style={{
          width: "min(560px, 100%)",
          height: "auto",
          borderRadius: 12,
          border: "1px solid #28344B",
          background: "#0F131B",
          boxShadow: "0 24px 64px rgba(0,0,0,0.65)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #232C3D",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: "#131822",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={16} color="#FBBF24" />
            <span style={{ fontSize: 14, fontWeight: 700, color: "#EEF2F8" }}>
              发起剪辑返修 / 补抽工单
            </span>
            {targetGroup && (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 7px",
                  borderRadius: 5,
                  background: "rgba(59,130,246,0.16)",
                  color: "#93C5FD",
                  fontWeight: 700,
                }}
              >
                {targetGroup.gid}
              </span>
            )}
          </div>
          <button
            type="button"
            className="ot-btn"
            style={{ width: 26, height: 26, padding: 0, justifyContent: "center" }}
            disabled={submitting}
            onClick={closeReworkModal}
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <button
              type="button"
              onClick={() => setMode("redraw")}
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                textAlign: "left",
                cursor: "pointer",
                border: `1px solid ${mode === "redraw" ? "#3B82F6" : "#232C3D"}`,
                background: mode === "redraw" ? "rgba(37,99,235,0.16)" : "#0B0E14",
                color: "#EEF2F8",
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <Sparkles size={13} color="#60A5FA" /> 整卡返修重抽
              </div>
              <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 2 }}>
                自动抓拍问题帧 + AI 按意见改词重抽并热替换
              </div>
            </button>

            <button
              type="button"
              onClick={() => setMode("tail_patch")}
              style={{
                padding: "9px 12px",
                borderRadius: 8,
                textAlign: "left",
                cursor: "pointer",
                border: `1px solid ${mode === "tail_patch" ? "#F59E0B" : "#232C3D"}`,
                background: mode === "tail_patch" ? "rgba(245,158,11,0.14)" : "#0B0E14",
                color: "#EEF2F8",
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <Scissors size={13} color="#FBBF24" /> 保头补尾（续抽 15s）
              </div>
              <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 2 }}>
                保留前半好镜头，截尾帧当首帧锚点生成补丁卡
              </div>
            </button>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "160px 1fr", gap: 10, alignItems: "center" }}>
            <label style={{ fontSize: 12, color: "#9AA7BD", display: "flex", flexDirection: "column", gap: 4 }}>
              <span>{mode === "tail_patch" ? "截断时间点（秒）" : "问题发生时间点（秒）"}</span>
              <input
                type="number"
                step="0.1"
                min="0"
                className="ot-input"
                value={timecodeSec}
                onChange={(e) => setTimecodeSec(e.target.value)}
              />
            </label>
            <div style={{ fontSize: 11.5, color: "#647188", paddingTop: 16 }}>
              {mode === "tail_patch"
                ? "系统将在该秒数自动锁定原视频出点，并截取该帧为补丁卡首帧。"
                : "系统将自动从原视频该秒数截取一帧图片，同步送往 Tab 3「返修重抽队列」作为视觉参考。"}
            </div>
          </div>

          <div>
            <div style={{ fontSize: 12, color: "#9AA7BD", marginBottom: 6 }}>问题标签（可多选，AI 将据此定向修改提示词）</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {PRESET_DEFECT_TAGS.map((tag) => {
                const active = selectedTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    className={`ot-btn${active ? " ot-btn-primary" : ""}`}
                    style={{ height: 26, padding: "0 10px", fontSize: 11.5 }}
                    onClick={() => toggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>

          <label style={{ fontSize: 12, color: "#9AA7BD", display: "flex", flexDirection: "column", gap: 5 }}>
            具体返修 / 改词建议
            <textarea
              className="ot-input"
              rows={3}
              style={{ resize: "vertical", padding: 8, lineHeight: 1.5 }}
              placeholder="例如：第4秒转身处女主左手穿模，改成慢动作正脸特写，避免大角度甩手；或第8秒台词口型对不上。"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </label>

          {errMsg && (
            <div style={{ fontSize: 12, color: "#FCA5A5", background: "rgba(239,68,68,0.14)", padding: "6px 10px", borderRadius: 6 }}>
              {errMsg}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
            <button type="button" className="ot-btn" disabled={submitting} onClick={closeReworkModal}>
              取消
            </button>
            <button type="button" className="ot-btn" disabled={submitting} onClick={() => void handleSubmit(false)}>
              {submitting ? "提交中..." : "仅记录工单（继续看片）"}
            </button>
            <button type="button" className="ot-btn ot-btn-primary" disabled={submitting} onClick={() => void handleSubmit(true)}>
              <span>记录并前往返修队列</span>
              <ArrowRight size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
