import { useEffect, useState } from "react";
import {
  CheckSquare,
  Cpu,
  Eye,
  FileText,
  Film,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Wand2,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi, subscribeStudioEvents } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type {
  AiEditAction,
  AiEditGoal,
  CodexDirectorEvent,
  CodexDirectorSessionState,
  CodexDirectorTurnResult,
  CodexSandboxMode,
} from "../types";

interface AiEditDirectorPanelProps {
  open: boolean;
  onClose: () => void;
}

const GOALS: Array<{ id: AiEditGoal; label: string; desc: string }> = [
  { id: "tighten_pacing", label: "节奏紧凑化", desc: "结合抽帧看片去首尾气口、静止帧" },
  { id: "emotion_beats", label: "情绪卡点选卡", desc: "视觉对比 V1/V2 备选卡择优主轨" },
  { id: "dialogue_sync", label: "台词画面核对", desc: "联动剧本与音画检查时长/口型" },
  { id: "custom", label: "自定义导演指令", desc: "按多轮对话细化粗剪与工具检查" },
];

const SANDBOX_OPTIONS: Array<{ id: CodexSandboxMode; label: string; hint: string }> = [
  { id: "read-only", label: "只读审片 (read-only)", hint: "仅读取剧本/分镜/抽帧图进行分析，禁止修改磁盘" },
  { id: "workspace-write", label: "工作区执行 (workspace-write)", hint: "可读取并运行 ffprobe/ffmpeg 工具核验切片（推荐）" },
  { id: "danger-full-access", label: "本机完整权限 (full-access)", hint: "解放本机 Codex CLI 全权限，调用外部资产与全盘脚本" },
];

function actionBadge(type: AiEditAction["type"]) {
  if (type === "trim") return { label: "裁切出入点", color: "#60A5FA", bg: "rgba(59,130,246,0.16)" };
  if (type === "switch_take") return { label: "切换备选卡", color: "#34D399", bg: "rgba(16,185,129,0.16)" };
  return { label: "标记打回返修", color: "#FBBF24", bg: "rgba(245,158,11,0.16)" };
}

export function AiEditDirectorPanel({ open, onClose }: AiEditDirectorPanelProps) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const { activeEpisodeUid, episodeDetail, refreshActiveEpisode } = useStudioStore();

  const [goal, setGoal] = useState<AiEditGoal>("tighten_pacing");
  const [customInstruction, setCustomInstruction] = useState("");
  const [sandboxMode, setSandboxMode] = useState<CodexSandboxMode>("workspace-write");
  const [attachFrames, setAttachFrames] = useState(true);
  const [busy, setBusy] = useState(false);

  const [session, setSession] = useState<CodexDirectorSessionState | null>(null);
  const [turnResult, setTurnResult] = useState<CodexDirectorTurnResult | null>(null);
  const [liveEvents, setLiveEvents] = useState<CodexDirectorEvent[]>([]);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !activeEpisodeUid) return;
    let cancelled = false;
    void studioApi
      .getDirectorSession(activeEpisodeUid)
      .then((s) => {
        if (cancelled) return;
        setSession(s);
        setSandboxMode(s.lastSandboxMode || "workspace-write");
      })
      .catch(() => {
        // ignore session fetch failures silently
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeEpisodeUid]);

  useEffect(() => {
    if (!open || !activeEpisodeUid) return;
    const unsub = subscribeStudioEvents((type, payload) => {
      if (type !== "director:event" || !payload || typeof payload !== "object") return;
      const ev = payload as CodexDirectorEvent;
      if (ev.epUid !== activeEpisodeUid) return;
      setLiveEvents((prev) => [...prev.slice(-39), ev]);
    });
    return unsub;
  }, [open, activeEpisodeUid]);

  if (!open) return null;

  async function reloadBundle(bundlePath: string) {
    const { openProjectPath } = await import("../../store/projectActions");
    await openProjectPath(bundlePath);
    await refreshActiveEpisode();
  }

  async function handleSmartAutoCut(forceRetrim: boolean) {
    if (!activeEpisodeUid) {
      pushToast("请先选择剧集");
      return;
    }
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const res = await studioApi.smartBuildTimeline(activeEpisodeUid, {
        autoTrim: true,
        autoSelectBestTake: true,
        generateSrt: true,
        forceRetrim,
      });
      await reloadBundle(res.bundlePath);
      const summary = `智能装轨完成：${res.clips} 段 (${res.totalSec}s)，FFmpeg 自动去废帧 ${res.trimmedCount} 段，优选主卡 ${res.selectedTakesCount} 组，生成 ${res.srtCues} 条字幕`;
      setStatusMsg(summary);
      pushToast(summary);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleGenerateSrtOnly() {
    if (!activeEpisodeUid) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await studioApi.generateTimelineSrt(activeEpisodeUid);
      setStatusMsg(`已同步生成字幕文件 (${res.cueCount} 条对话)：${res.srtPath}`);
      pushToast(`已生成 ${res.cueCount} 条 .srt 字幕`);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRunCodexDirector(messageOverride?: string) {
    if (!activeEpisodeUid) {
      pushToast("请先选择剧集");
      return;
    }
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    setLiveEvents([]);
    try {
      const msgText = (messageOverride ?? customInstruction).trim();
      const res = await studioApi.sendDirectorChat(activeEpisodeUid, {
        goal,
        message: msgText || undefined,
        sandboxMode,
        attachFrames,
      });
      setTurnResult(res);
      setCheckedIds(new Set(res.actions.map((a) => a.id)));
      setCustomInstruction("");
      const updatedSession = await studioApi.getDirectorSession(activeEpisodeUid);
      setSession(updatedSession);
      setStatusMsg(
        `本地 Codex (${res.model}) 审片完成：视觉看片 ${res.attachedImages.length} 组，输出 ${res.actions.length} 条可应用建议`,
      );
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleResetSession() {
    if (!activeEpisodeUid) return;
    const s = await studioApi.resetDirectorSession(activeEpisodeUid);
    setSession(s);
    setTurnResult(null);
    setLiveEvents([]);
    setStatusMsg("已重置本集 Codex 导演多轮会话上下文");
  }

  async function handleApplyPlan() {
    if (!activeEpisodeUid || !turnResult) return;
    const selected = turnResult.actions.filter((a) => checkedIds.has(a.id));
    if (selected.length === 0) {
      pushToast("请至少勾选一条剪辑建议");
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await studioApi.applyAiEditPlan(activeEpisodeUid, selected);
      await reloadBundle(res.bundlePath);
      const msg = `已应用 Codex 剪辑方案：裁切 ${res.appliedTrim} 段、切卡 ${res.appliedSwitch} 组、发起返修 ${res.flaggedRework} 条（总长 ${res.totalSec}s）`;
      setStatusMsg(msg);
      pushToast(msg);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function toggleChecked(id: string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div
      className="ot-panel ot-studio-scroll"
      style={{
        position: "fixed",
        top: 86,
        right: 14,
        width: "min(510px, calc(100vw - 28px))",
        maxHeight: "calc(100vh - 102px)",
        overflowY: "auto",
        zIndex: 450,
        padding: 14,
        border: "1px solid #2D3B55",
        boxShadow: "0 20px 60px rgba(0,0,0,0.68)",
        display: "flex",
        flexDirection: "column",
        gap: 11,
      }}
    >
      {/* Header + Local Codex Status */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#EEF2F8", display: "flex", alignItems: "center", gap: 6 }}>
            <Wand2 size={15} color="#60A5FA" /> 魔光 Codex 全能力 AI 剪辑导演
          </div>
          <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 3, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 3, color: session?.codexAvailable ? "#6EE7B7" : "#FBBF24" }}>
              <Cpu size={11} /> {session ? `${session.model} (${session.reasoningEffort})` : "正在检测本地 Codex CLI..."}
            </span>
            {session?.threadId && (
              <span style={{ fontFamily: "monospace", fontSize: 10.5, color: "#93C5FD" }}>
                · 会话 {session.threadId.slice(0, 8)} (多轮连续)
              </span>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 5 }}>
          {session?.threadId && (
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, padding: "0 8px", fontSize: 11 }}
              disabled={busy}
              title="清空当前分集的 Codex 记忆会话"
              onClick={() => void handleResetSession()}
            >
              <RotateCcw size={11} /> 重置会话
            </button>
          )}
          <button
            type="button"
            className="ot-btn"
            style={{ width: 26, height: 26, padding: 0, justifyContent: "center" }}
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Section 1: One-click Smart Assembly */}
      <div className="ot-card" style={{ padding: 9, display: "flex", flexDirection: "column", gap: 7 }}>
        <div style={{ fontSize: 11.5, fontWeight: 700, color: "#CBD5E1" }}>1. 本地 FFmpeg 自动化预处理</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ flex: 1, height: 29, fontSize: 11.5 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleSmartAutoCut(true)}
          >
            <Film size={12} /> {busy ? "处理中..." : "去废帧 + 字幕一键智能装轨"}
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 29, fontSize: 11.5 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleGenerateSrtOnly()}
          >
            <FileText size={12} /> 导出 .srt
          </button>
        </div>
      </div>

      {/* Section 2: Full Codex Capabilities Config + Prompt */}
      <div className="ot-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 11.5, fontWeight: 700, color: "#CBD5E1" }}>
          2. Codex 全权限看片与多轮导演对话 {episodeDetail ? `(${episodeDetail.episode.episode_id})` : ""}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <select
            className="ot-input"
            style={{ flex: 1, height: 29, fontSize: 11.5, minWidth: 200 }}
            value={sandboxMode}
            onChange={(e) => setSandboxMode(e.target.value as CodexSandboxMode)}
            title={SANDBOX_OPTIONS.find((o) => o.id === sandboxMode)?.hint}
          >
            {SANDBOX_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                权限模式：{opt.label}
              </option>
            ))}
          </select>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "#E2E8F0", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={attachFrames}
              onChange={(e) => setAttachFrames(e.target.checked)}
            />
            <Eye size={12} color="#93C5FD" /> 自动抽帧视觉看片 (-i)
          </label>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          {GOALS.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setGoal(g.id)}
              style={{
                padding: "6px 8px",
                borderRadius: 6,
                textAlign: "left",
                cursor: "pointer",
                border: `1px solid ${goal === g.id ? "#3B82F6" : "#232C3D"}`,
                background: goal === g.id ? "rgba(37,99,235,0.16)" : "#0D1118",
                color: "#EEF2F8",
              }}
            >
              <div style={{ fontSize: 11.5, fontWeight: 700 }}>{g.label}</div>
              <div style={{ fontSize: 10.5, color: "#9AA7BD", marginTop: 1 }}>{g.desc}</div>
            </button>
          ))}
        </div>

        {/* Multi-turn conversation history */}
        {session && session.history.length > 0 && (
          <div
            className="ot-studio-scroll"
            style={{
              maxHeight: 150,
              overflowY: "auto",
              background: "#0B0E14",
              border: "1px solid #1E293B",
              borderRadius: 6,
              padding: 8,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {session.history.map((h, i) => (
              <div
                key={i}
                style={{
                  fontSize: 11,
                  padding: "5px 7px",
                  borderRadius: 5,
                  background: h.role === "user" ? "rgba(59,130,246,0.12)" : "rgba(15,23,42,0.85)",
                  color: h.role === "user" ? "#BFDBFE" : "#E2E8F0",
                  whiteSpace: "pre-wrap",
                }}
              >
                <span style={{ fontWeight: 700, marginRight: 5 }}>
                  {h.role === "user" ? "剪辑师：" : "Codex 导演："}
                </span>
                {h.text}
                {h.actionsCount != null && h.actionsCount > 0 && (
                  <span style={{ marginLeft: 6, color: "#34D399", fontSize: 10.5 }}>
                    [{h.actionsCount} 条可执行建议]
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", gap: 6 }}>
          <input
            className="ot-input"
            style={{ flex: 1, fontSize: 11.5 }}
            placeholder={
              session?.threadId
                ? "继续追问 Codex 导演（如：把 G2 结尾收紧 0.8s，检查 Take 2 表情）..."
                : "输入导演指示（留空则按上方预设目标执行全集看片诊断）..."
            }
            value={customInstruction}
            onChange={(e) => setCustomInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !busy) {
                e.preventDefault();
                void handleRunCodexDirector();
              }
            }}
          />
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 32, padding: "0 12px", fontSize: 11.5, flexShrink: 0 }}
            disabled={busy || !activeEpisodeUid}
            onClick={() => void handleRunCodexDirector()}
          >
            {session?.threadId ? <Send size={12} /> : <Sparkles size={12} />}
            {busy ? "Codex 审片中..." : session?.threadId ? "追问" : "发起 Codex 审片"}
          </button>
        </div>
      </div>

      {/* Real-time Codex Execution Stream Console */}
      {liveEvents.length > 0 && (
        <div
          className="ot-studio-scroll"
          style={{
            background: "#070A10",
            border: "1px solid #1F2A3E",
            borderRadius: 6,
            padding: 8,
            maxHeight: 135,
            overflowY: "auto",
            fontFamily: "monospace",
            fontSize: 10.5,
            display: "flex",
            flexDirection: "column",
            gap: 3,
          }}
        >
          <div style={{ color: "#60A5FA", fontWeight: 700, display: "flex", alignItems: "center", gap: 4, marginBottom: 2 }}>
            <Terminal size={11} /> 本地 Codex 实时推理与工作区动作流
          </div>
          {liveEvents.map((ev, idx) => (
            <div
              key={idx}
              style={{
                color:
                  ev.kind === "error"
                    ? "#FCA5A5"
                    : ev.kind === "command" || ev.kind === "tool"
                      ? "#93C5FD"
                      : ev.kind === "message"
                        ? "#6EE7B7"
                        : "#9AA7BD",
                wordBreak: "break-all",
              }}
            >
              [{ev.kind}] {ev.text}
            </div>
          ))}
        </div>
      )}

      {errMsg && (
        <div style={{ fontSize: 11.5, color: "#FCA5A5", background: "rgba(239,68,68,0.14)", padding: "8px 10px", borderRadius: 6 }}>
          {errMsg}
        </div>
      )}

      {statusMsg && (
        <div style={{ fontSize: 11.5, color: "#6EE7B7", background: "rgba(16,185,129,0.14)", padding: "8px 10px", borderRadius: 6 }}>
          {statusMsg}
        </div>
      )}

      {turnResult && (
        <div className="ot-card" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: "#93C5FD" }}>
            方案诊断摘要：{turnResult.summary}
          </div>

          {turnResult.actions.length === 0 ? (
            <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
              Codex 评估当前时间线节奏已较为紧凑，未提出需要调整的剪辑项（可在上方继续追问细节）。
            </div>
          ) : (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {turnResult.actions.map((act) => {
                  const checked = checkedIds.has(act.id);
                  const badge = actionBadge(act.type);
                  return (
                    <div
                      key={act.id}
                      onClick={() => toggleChecked(act.id)}
                      style={{
                        padding: 8,
                        borderRadius: 6,
                        cursor: "pointer",
                        border: `1px solid ${checked ? "#3B82F6" : "#232C3D"}`,
                        background: checked ? "rgba(37,99,235,0.10)" : "#0D1118",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                      }}
                    >
                      {checked ? (
                        <CheckSquare size={14} color="#60A5FA" style={{ marginTop: 2, flexShrink: 0 }} />
                      ) : (
                        <Square size={14} color="#647188" style={{ marginTop: 2, flexShrink: 0 }} />
                      )}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 11.5, fontWeight: 700, color: "#EEF2F8" }}>{act.gid}</span>
                          <span style={{ fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 4, background: badge.bg, color: badge.color }}>
                            {badge.label}
                          </span>
                          {act.type === "trim" && (
                            <span style={{ fontSize: 10.5, fontFamily: "monospace", color: "#93C5FD" }}>
                              {act.trim_in_sec ?? 0}s → {act.trim_out_sec ?? "end"}s
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11, color: "#CBD5E1", marginTop: 3 }}>{act.reason}</div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <button
                type="button"
                className="ot-btn ot-btn-primary"
                style={{ height: 32, fontSize: 12 }}
                disabled={busy || checkedIds.size === 0}
                onClick={() => void handleApplyPlan()}
              >
                一键应用已选方案 ({checkedIds.size}) 到时间线
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
