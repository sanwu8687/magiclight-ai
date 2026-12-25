import { useEffect, useState } from "react";
import { CheckSquare, FilePlus2, Square, Trash2, Zap } from "lucide-react";
import type { ScriptCreativeProposal } from "../types";

export interface CreativeProposalPoolProps {
  proposals: ScriptCreativeProposal[];
  heading: string;
  defaultTargetSeconds?: number;
  confirmClear?: boolean;
  onRequestConfirmClear?: (confirm: boolean) => void;
  onDeleteProposal: (proposalId: string) => void;
  onClearAll: () => void;
  onExpandSingle?: (proposalId: string, createNewCreative: boolean) => void;
  onFastTrack?: (proposalId: string) => void;
  onBatchExpand: (proposalIds: string[]) => void;
}

export function CreativeProposalPool({
  proposals,
  heading,
  defaultTargetSeconds = 30,
  confirmClear = false,
  onRequestConfirmClear,
  onDeleteProposal,
  onClearAll,
  onExpandSingle,
  onFastTrack,
  onBatchExpand,
}: CreativeProposalPoolProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [internalConfirmClear, setInternalConfirmClear] = useState(false);

  const validIdSet = new Set(proposals.map((p) => p.id));
  const activeSelected = selectedIds.filter((id) => validIdSet.has(id));
  const allChecked = proposals.length > 0 && activeSelected.length === proposals.length;
  const isConfirming = onRequestConfirmClear ? confirmClear : internalConfirmClear;
  const setConfirming = onRequestConfirmClear || setInternalConfirmClear;

  useEffect(() => {
    setSelectedIds((prev) => prev.filter((id) => proposals.some((p) => p.id === id)));
  }, [proposals]);

  if (proposals.length === 0) return null;

  function toggleOne(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function toggleAll() {
    if (allChecked) {
      setSelectedIds([]);
    } else {
      setSelectedIds(proposals.map((p) => p.id));
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: "#E2E8F0" }}>
            {heading}（{proposals.length} 套 · 已选{" "}
            <strong style={{ color: "#60A5FA" }}>{activeSelected.length}</strong>）
          </span>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-xs"
            onClick={toggleAll}
          >
            {allChecked ? <CheckSquare size={12} color="#60A5FA" /> : <Square size={12} />}
            {allChecked ? "取消全选" : "全选"}
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ot-btn ot-btn-primary ot-btn-sm"
            disabled={activeSelected.length === 0}
            onClick={() => onBatchExpand(activeSelected)}
            title="将勾选的多个创意方案同步提交到任务中心，为每套方案独立生成 1 条新 CRxx 创意单"
          >
            <FilePlus2 size={12} /> 一键批量建单 ({activeSelected.length} 套)
          </button>

          {isConfirming ? (
            <div style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
              <button
                type="button"
                className="ot-btn ot-btn-danger ot-btn-xs"
                onClick={() => {
                  setConfirming(false);
                  onClearAll();
                }}
              >
                确认清空 ({proposals.length})
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-xs"
                onClick={() => setConfirming(false)}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs"
              onClick={() => setConfirming(true)}
            >
              <Trash2 size={11} /> 清空全部
            </button>
          )}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
          gap: 12,
        }}
      >
        {proposals.map((p) => {
          const checked = activeSelected.includes(p.id);
          return (
            <div
              key={p.id}
              className="ot-card"
              style={{
                padding: 15,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                borderColor: checked ? "rgba(59, 130, 246, 0.55)" : undefined,
                background: checked ? "rgba(37, 99, 235, 0.08)" : undefined,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    aria-label={`选择方案 ${p.title}`}
                    onChange={() => toggleOne(p.id)}
                    style={{ cursor: "pointer", width: 14, height: 14, accentColor: "#2563EB" }}
                  />
                  <span
                    style={{
                      padding: "2px 8px",
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      background: "rgba(59,130,246,0.14)",
                      color: "#93C5FD",
                    }}
                  >
                    {p.angle_label}
                  </span>
                  {p.source_episodes && p.source_episodes.length > 0 && (
                    <span style={{ fontSize: 10.5, color: "#64748B", fontFamily: "monospace" }}>
                      第{p.source_episodes.join(",")}集
                    </span>
                  )}
                  {p.dialogue_language && p.dialogue_language !== "中文" && (
                    <span
                      style={{
                        fontSize: 10.5,
                        padding: "1px 6px",
                        borderRadius: 4,
                        background: "rgba(16,185,129,0.12)",
                        color: "#6EE7B7",
                      }}
                    >
                      {p.dialogue_language}
                    </span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 11, color: "#94A3B8", fontFamily: "monospace" }}>
                    ~{p.target_seconds || defaultTargetSeconds}s
                  </span>
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-xs ot-hover-reveal"
                    style={{ width: 22, padding: 0 }}
                    title="删除这条创意方案"
                    onClick={() => onDeleteProposal(p.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              <div style={{ fontSize: 14.5, fontWeight: 700, color: "#F8FAFC" }}>{p.title}</div>
              {p.hook && (
                <div style={{ fontSize: 12, color: "#FCD34D", lineHeight: 1.45 }}>Hook：{p.hook}</div>
              )}
              <div style={{ fontSize: 12, color: "#CBD5E1", lineHeight: 1.55 }}>{p.pitch}</div>

              {p.outline_beats && p.outline_beats.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4, paddingTop: 2 }}>
                  {p.outline_beats.map((b, idx) => (
                    <div key={idx} style={{ fontSize: 11.5, color: "#94A3B8", lineHeight: 1.45 }}>
                      • <strong style={{ color: "#CBD5E1" }}>{b.title}</strong> ({b.seconds}s)：{b.desc}
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: "flex", gap: 6, marginTop: "auto", paddingTop: 8, borderTop: "1px solid var(--st-border)", flexWrap: "wrap" }}>
                {onExpandSingle && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary ot-btn-sm"
                    style={{ flex: "1 1 130px" }}
                    onClick={() => onExpandSingle(p.id, false)}
                  >
                    展开为分镜脚本 →
                  </button>
                )}
                {onFastTrack && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-sm"
                    style={{ color: "#6EE7B7" }}
                    onClick={() => onFastTrack(p.id)}
                    title="自动展开分镜 + AI 预选角补图 + 生成提示词 + 零扣费推送即梦画布草稿"
                  >
                    <Zap size={12} /> 直推画布
                  </button>
                )}
                {onExpandSingle ? (
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-sm"
                    onClick={() => onExpandSingle(p.id, true)}
                    title="保留当前策划页，克隆成一条新的创意单展开"
                  >
                    + 存为新单
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary ot-btn-sm"
                    style={{ flex: 1 }}
                    onClick={() => onBatchExpand([p.id])}
                    title="直接创建 1 条新 CRxx 创意单并进入分镜审校"
                  >
                    + 以此方案新建创意单 →
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
