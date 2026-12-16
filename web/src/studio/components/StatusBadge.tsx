import type { NodeStatus } from "../types";

const PILL_STYLES: Record<NodeStatus, { bg: string; fg: string; border: string; label: string }> = {
  LOCKED: { bg: "rgba(100,113,136,0.16)", fg: "#9AA7BD", border: "rgba(100,113,136,0.35)", label: "未解锁" },
  RUNNING: { bg: "rgba(37,99,235,0.20)", fg: "#60A5FA", border: "rgba(59,130,246,0.5)", label: "云端渲染中" },
  SYNCED: { bg: "rgba(16,185,129,0.16)", fg: "#34D399", border: "rgba(16,185,129,0.45)", label: "已就绪" },
  DIRTY: { bg: "rgba(245,158,11,0.16)", fg: "#FBBF24", border: "rgba(245,158,11,0.45)", label: "待重跑 DIRTY" },
  AWAITING_APPROVAL: { bg: "rgba(249,115,22,0.18)", fg: "#FB923C", border: "rgba(249,115,22,0.5)", label: "待批积分" },
  BLOCKED: { bg: "rgba(239,68,68,0.18)", fg: "#F87171", border: "rgba(239,68,68,0.5)", label: "异常拦截 BLOCKED" },
};

export function StatusBadge({ status, text }: { status: NodeStatus; text?: string }) {
  const s = PILL_STYLES[status] || PILL_STYLES.LOCKED;
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        padding: "2px 9px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: s.bg,
        color: s.fg,
        border: `1px solid ${s.border}`,
        whiteSpace: "nowrap",
      }}
    >
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          background: s.fg,
          boxShadow: `0 0 6px ${s.fg}`,
        }}
      />
      {text || s.label}
    </span>
  );
}
