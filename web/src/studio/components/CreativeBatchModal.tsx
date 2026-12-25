import { useEffect, useState } from "react";
import { CheckSquare, Layers, Play, Square, X } from "lucide-react";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { CreativeBatchMode } from "../types";

export function CreativeBatchModal() {
  const {
    creativeBatchModalOpen,
    setCreativeBatchModalOpen,
    activeProject,
    projectEpisodes,
    creativeCategories,
    creativeBatchRun,
    refreshCreativeBatchStatus,
    refreshProjectEpisodes,
    openEpisode,
    setError,
  } = useStudioStore();

  const [mode, setMode] = useState<CreativeBatchMode>("video_pipeline");
  const [selectedUids, setSelectedUids] = useState<string[]>([]);
  const [concurrency, setConcurrency] = useState(2);
  const [skipExisting, setSkipExisting] = useState(true);
  const [autoRemix, setAutoRemix] = useState(false);
  const [rewriteLevel, setRewriteLevel] = useState<"light" | "medium" | "deep">("light");
  const [customNote, setCustomNote] = useState("");
  const [autoLock, setAutoLock] = useState(false);
  const [extraInstruction, setExtraInstruction] = useState("");
  const [starting, setStarting] = useState(false);

  const creativeItems = projectEpisodes.filter((e) => e.source_type !== "DRAMA_EPISODE");
  const candidates = creativeItems.length > 0 ? creativeItems : projectEpisodes;

  useEffect(() => {
    if (!creativeBatchModalOpen || !activeProject) return;
    void refreshCreativeBatchStatus(activeProject.project_code);
    const unfinished = candidates
      .filter((e) => (e.groups_count || 0) === 0)
      .map((e) => e.ep_uid);
    const initial = unfinished.length > 0 ? unfinished : candidates.map((e) => e.ep_uid);
    setSelectedUids(initial);
    const videoCnt = candidates.filter((e) => e.source_type === "VIDEO_REMIX").length;
    setMode(videoCnt > 0 ? "video_pipeline" : "compile_manual");
  }, [creativeBatchModalOpen, activeProject?.project_code]);

  if (!creativeBatchModalOpen || !activeProject) return null;

  const isRunning = creativeBatchRun?.status === "RUNNING" && creativeBatchRun.project_code === activeProject.project_code;
  const activeRun = creativeBatchRun?.project_code === activeProject.project_code ? creativeBatchRun : null;

  function toggleUid(uid: string) {
    setSelectedUids((prev) => (prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]));
  }

  async function handleStart() {
    if (!activeProject || selectedUids.length === 0 || starting || isRunning) return;
    setStarting(true);
    try {
      setError(null);
      await studioApi.startCreativeBatch(activeProject.project_code, {
        mode,
        epUids: selectedUids,
        concurrency,
        skipExisting,
        autoRemix: mode === "video_pipeline" ? autoRemix : false,
        rewriteLevel,
        customNote: customNote.trim() || undefined,
        autoLock,
        extraInstruction: extraInstruction.trim() || undefined,
      });
      await refreshCreativeBatchStatus(activeProject.project_code);
      await refreshProjectEpisodes();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  }

  async function handleCancel() {
    if (!activeProject || !activeRun) return;
    try {
      await studioApi.cancelCreativeBatch(activeProject.project_code, activeRun.batch_id);
      await refreshCreativeBatchStatus(activeProject.project_code);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="ot-modal-backdrop" onClick={() => setCreativeBatchModalOpen(false)}>
      <div
        className="ot-panel ot-studio-scroll"
        style={{
          width: "min(880px, 94vw)",
          maxHeight: "90vh",
          overflowY: "auto",
          padding: 20,
          display: "flex",
          flexDirection: "column",
          gap: 14,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Layers size={18} color="#60A5FA" />
            <div>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>创意视频批量生成中心</h3>
              <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                项目：{activeProject.project_name} · 批量执行参考视频拉片反推、手动方案 AI 编排或一键锁本放行
              </div>
            </div>
          </div>
          <button type="button" className="ot-btn" style={{ padding: "0 8px" }} onClick={() => setCreativeBatchModalOpen(false)}>
            <X size={15} />
          </button>
        </div>

        {/* Mode Selection */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
          {(
            [
              {
                id: "video_pipeline" as CreativeBatchMode,
                title: "视频批量拉片与反推",
                desc: "对所有 VIDEO_REMIX 任务自动执行 FFmpeg 切镜 + 多模态反推蓝图与提示词（可选自动二创）。",
              },
              {
                id: "compile_manual" as CreativeBatchMode,
                title: "手动方案批量编排",
                desc: "根据每条任务的 Brief 灵感想法批量拆解 5/10/15s 节拍并生成首帧与视频提示词。",
              },
              {
                id: "lock_ready" as CreativeBatchMode,
                title: "批量锁本放行抽卡",
                desc: "将所有已生成好且无阻断报错的创意单一键锁本放行，可直接去 Tab3 批量提交即梦抽卡。",
              },
            ]
          ).map((m) => {
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                disabled={isRunning}
                onClick={() => setMode(m.id)}
                style={{
                  textAlign: "left",
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: `1px solid ${active ? "#3B82F6" : "#263145"}`,
                  background: active ? "rgba(37, 99, 235, 0.16)" : "#0E131C",
                  color: "#E2E8F0",
                  cursor: isRunning ? "not-allowed" : "pointer",
                }}
              >
                <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 4 }}>{m.title}</div>
                <div style={{ fontSize: 11, color: "#9AA7BD", lineHeight: 1.45 }}>{m.desc}</div>
              </button>
            );
          })}
        </div>

        {/* Item Picker */}
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "#0B0E14",
            border: "1px solid #232C3D",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
              选择创意单（已选 {selectedUids.length} / {candidates.length}）
            </span>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={() => setSelectedUids(candidates.map((c) => c.ep_uid))}
              >
                全选
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={() =>
                  setSelectedUids(candidates.filter((c) => c.source_type === "VIDEO_REMIX").map((c) => c.ep_uid))
                }
              >
                仅选视频二创
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={() =>
                  setSelectedUids(candidates.filter((c) => (c.groups_count || 0) === 0).map((c) => c.ep_uid))
                }
              >
                仅选未生成
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 24, fontSize: 11 }}
                onClick={() => setSelectedUids([])}
              >
                清空
              </button>
            </div>
          </div>

          <div
            className="ot-studio-scroll"
            style={{ maxHeight: 190, overflowY: "auto", display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 6 }}
          >
            {candidates.length === 0 ? (
              <div style={{ padding: 14, color: "#647188", fontSize: 12 }}>当前项目暂无创意单</div>
            ) : (
              candidates.map((ep) => {
                const picked = selectedUids.includes(ep.ep_uid);
                const cat = creativeCategories.find((c) => c.id === ep.category_id);
                return (
                  <button
                    key={ep.ep_uid}
                    type="button"
                    onClick={() => toggleUid(ep.ep_uid)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      padding: "6px 9px",
                      borderRadius: 6,
                      border: `1px solid ${picked ? "#3B82F6" : "#263145"}`,
                      background: picked ? "rgba(37,99,235,0.16)" : "#10141D",
                      color: "#E2E8F0",
                      cursor: "pointer",
                      textAlign: "left",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <CheckSquare size={13} color={picked ? "#60A5FA" : "#475569"} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {ep.episode_id} · {ep.title || ep.episode_id}
                        </div>
                        <div style={{ fontSize: 10.5, color: "#8F9BB0" }}>
                          {ep.source_type || "MANUAL"} · {cat?.short_name || ep.category_id} · {ep.groups_count || 0} 卡
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Params */}
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", fontSize: 12 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            并发度
            <select
              className="ot-input"
              style={{ height: 28, fontSize: 12 }}
              value={concurrency}
              onChange={(e) => setConcurrency(Number(e.target.value))}
            >
              <option value={1}>1 路（串行稳定）</option>
              <option value={2}>2 路（推荐）</option>
              <option value={3}>3 路（高速并发）</option>
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
            <input type="checkbox" checked={skipExisting} onChange={(e) => setSkipExisting(e.target.checked)} />
            跳过已有镜头卡的任务
          </label>

          {mode !== "lock_ready" && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={autoLock} onChange={(e) => setAutoLock(e.target.checked)} />
              生成完成后自动锁本放行
            </label>
          )}

          {mode === "video_pipeline" && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
              <input type="checkbox" checked={autoRemix} onChange={(e) => setAutoRemix(e.target.checked)} />
              反推后顺便自动 AI 二改文案
            </label>
          )}
        </div>

        {mode === "video_pipeline" && autoRemix && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select
              className="ot-input"
              style={{ height: 28, fontSize: 12 }}
              value={rewriteLevel}
              onChange={(e) => setRewriteLevel(e.target.value as "light" | "medium" | "deep")}
            >
              <option value="medium">中度改写（保留节奏换卖点/台词）</option>
              <option value="deep">深度重构（借鉴节奏全新原创）</option>
              <option value="light">轻度换壳（保留结构）</option>
            </select>
            <input
              className="ot-input"
              style={{ flex: 1, minWidth: 220, height: 28, fontSize: 12 }}
              placeholder="统一二改指令（例如：所有主角改为冷酷女总裁人设，节奏更紧凑）"
              value={customNote}
              onChange={(e) => setCustomNote(e.target.value)}
            />
          </div>
        )}

        {mode !== "lock_ready" && (
          <input
            className="ot-input"
            style={{ width: "100%", height: 30, fontSize: 12 }}
            placeholder="可选统一创作要求（会附加传给每条任务的大模型上下文）"
            value={extraInstruction}
            onChange={(e) => setExtraInstruction(e.target.value)}
          />
        )}

        {/* Live Progress */}
        {activeRun && (
          <div
            style={{
              padding: 12,
              borderRadius: 8,
              background: "#0B0E14",
              border: "1px solid #263145",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
                当前批次：{activeRun.status}（{activeRun.completed_items} / {activeRun.total_items}）
              </span>
              {isRunning && (
                <button type="button" className="ot-btn ot-btn-danger" style={{ height: 24, fontSize: 11 }} onClick={() => void handleCancel()}>
                  <Square size={10} /> 停止批次
                </button>
              )}
            </div>
            <div style={{ height: 6, borderRadius: 99, background: "#141A24", overflow: "hidden" }}>
              <div
                style={{
                  width: `${activeRun.total_items > 0 ? Math.round((activeRun.completed_items / activeRun.total_items) * 100) : 0}%`,
                  height: "100%",
                  background: activeRun.status === "PARTIAL_FAILED" ? "#F59E0B" : "#10B981",
                  transition: "width 0.25s",
                }}
              />
            </div>
            <div className="ot-studio-scroll" style={{ maxHeight: 160, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
              {activeRun.items.map((it) => (
                <div
                  key={it.ep_uid}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "5px 8px",
                    borderRadius: 5,
                    background: "#10141D",
                    fontSize: 11.5,
                  }}
                >
                  <span style={{ fontWeight: 600, color: "#E2E8F0", minWidth: 130 }}>
                    {it.episode_id} · {it.title}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      color:
                        it.status === "FAILED"
                          ? "#FCA5A5"
                          : it.status === "DONE"
                            ? "#34D399"
                            : it.status === "RUNNING"
                              ? "#60A5FA"
                              : "#9AA7BD",
                    }}
                  >
                    [{it.status}] {it.error || it.stage_detail}
                  </span>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 22, fontSize: 10.5 }}
                    onClick={() => {
                      setCreativeBatchModalOpen(false);
                      void openEpisode(it.ep_uid, 2);
                    }}
                  >
                    打开
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" className="ot-btn" onClick={() => setCreativeBatchModalOpen(false)}>
            关闭
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            disabled={selectedUids.length === 0 || starting || isRunning}
            onClick={() => void handleStart()}
          >
            <Play size={13} /> {isRunning ? "批量任务运行中..." : `开始批量处理 (${selectedUids.length} 条)`}
          </button>
        </div>
      </div>
    </div>
  );
}
