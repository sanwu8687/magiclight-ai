import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Download,
  EyeOff,
  ListChecks,
  Maximize2,
  Minimize2,
  RefreshCw,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { studioApi } from "../api";
import { useStudioStore, type StudioTab } from "../store/useStudioStore";
import type { TaskActionItem, TaskCategory, TaskCenterItem, TaskEffectiveStatus } from "../types";

const DISMISSED_ACTIONS_KEY = "ml_dismissed_task_actions";

const CATEGORY_TABS: Array<{ id: "ALL" | TaskCategory; label: string }> = [
  { id: "ALL", label: "全部类型" },
  { id: "CREATIVE_PLAN", label: "创意策划" },
  { id: "VIDEO_ANALYSIS", label: "视频反推" },
  { id: "STORYBOARD_PROMPT", label: "分镜与提示词" },
  { id: "ASSET_IMAGE", label: "资产与生图" },
  { id: "DREAMINA_RENDER", label: "即梦与成片" },
  { id: "MODEL_ENV", label: "模型与环境" },
  { id: "PIPELINE_SYSTEM", label: "批量与系统" },
];

type StatusFilter = "ALL" | "ACTIVE" | "SUCCEEDED" | "FAILED";

function readDismissedActions(): string[] {
  try {
    const raw = localStorage.getItem(DISMISSED_ACTIONS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveDismissedActions(ids: string[]) {
  try {
    localStorage.setItem(DISMISSED_ACTIONS_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

function statusMeta(st: TaskEffectiveStatus): { label: string; color: string; bg: string; border: string } {
  switch (st) {
    case "RUNNING":
      return {
        label: "运行中",
        color: "#93C5FD",
        bg: "rgba(37, 99, 235, 0.22)",
        border: "rgba(59, 130, 246, 0.55)",
      };
    case "QUEUED":
      return {
        label: "排队中",
        color: "#FCD34D",
        bg: "rgba(245, 158, 11, 0.16)",
        border: "rgba(245, 158, 11, 0.45)",
      };
    case "SUCCEEDED":
      return {
        label: "已完成",
        color: "#6EE7B7",
        bg: "rgba(16, 185, 129, 0.16)",
        border: "rgba(16, 185, 129, 0.45)",
      };
    case "FAILED":
      return {
        label: "失败",
        color: "#FCA5A5",
        bg: "rgba(239, 68, 68, 0.16)",
        border: "rgba(239, 68, 68, 0.48)",
      };
    case "CANCELLED":
      return {
        label: "已取消",
        color: "#94A3B8",
        bg: "rgba(100, 116, 139, 0.18)",
        border: "rgba(100, 116, 139, 0.40)",
      };
  }
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 19) || iso;
  return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function TaskCenterDrawer() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    taskCenterOpen,
    taskCenterExpanded,
    taskCenterSnapshot,
    activeProject,
    setTaskCenterOpen,
    refreshTaskCenter,
    setStudioPage,
    openEpisode,
    setAutopilotDrawerOpen,
    setError,
  } = useStudioStore();

  const [categoryFilter, setCategoryFilter] = useState<"ALL" | TaskCategory>("ALL");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [onlyCurrentProject, setOnlyCurrentProject] = useState(false);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [dismissedActionIds, setDismissedActionIds] = useState<string[]>(() => readDismissedActions());
  const [showDismissedActions, setShowDismissedActions] = useState(false);
  const [actingId, setActingId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (!taskCenterOpen) return;
    void refreshTaskCenter(true);
  }, [taskCenterOpen]);

  const allActionItems = taskCenterSnapshot?.action_items || [];
  const visibleActions = useMemo(() => {
    const dismissSet = new Set(dismissedActionIds);
    return allActionItems.filter((a) => showDismissedActions || !a.dismissible || !dismissSet.has(a.action_id));
  }, [allActionItems, dismissedActionIds, showDismissedActions]);

  const filteredTasks = useMemo(() => {
    const all = taskCenterSnapshot?.tasks || [];
    return all.filter((t) => {
      if (categoryFilter !== "ALL" && t.category !== categoryFilter) return false;
      if (statusFilter === "ACTIVE" && t.effective_status !== "RUNNING" && t.effective_status !== "QUEUED") {
        return false;
      }
      if (statusFilter === "SUCCEEDED" && t.effective_status !== "SUCCEEDED") return false;
      if (statusFilter === "FAILED" && t.effective_status !== "FAILED" && t.effective_status !== "CANCELLED") {
        return false;
      }
      if (onlyCurrentProject && activeProject && t.project_code && t.project_code !== activeProject.project_code) {
        return false;
      }
      return true;
    });
  }, [taskCenterSnapshot?.tasks, categoryFilter, statusFilter, onlyCurrentProject, activeProject?.project_code]);

  if (!taskCenterOpen) return null;

  const summary = taskCenterSnapshot?.summary || {
    running: 0,
    queued: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    pending_actions: 0,
  };

  async function handleManualRefresh() {
    setRefreshing(true);
    try {
      await refreshTaskCenter(true);
    } finally {
      setRefreshing(false);
    }
  }

  async function handleCancelTask(task: TaskCenterItem) {
    setActingId(task.task_id);
    try {
      await studioApi.cancelTask(task.task_id);
      pushToast(`已发送取消指令：${task.title}`);
      await refreshTaskCenter(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingId(null);
    }
  }

  async function handleClearCompleted() {
    try {
      await studioApi.clearCompletedTasks(onlyCurrentProject && activeProject ? activeProject.project_code : undefined);
      await refreshTaskCenter(false);
      pushToast("已清理已完成的历史任务记录");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleActionTrigger(item: TaskActionItem) {
    if (item.action_type === "open_engines") {
      setTaskCenterOpen(false);
      setStudioPage("engines");
      return;
    }
    if (!item.engine_id) return;
    setActingId(item.action_id);
    try {
      await studioApi.startEngineDeploy(item.engine_id, { mirror: "cn" });
      pushToast(`已加入任务中心：正在通过国内镜像部署 ${item.title}`);
      await refreshTaskCenter(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingId(null);
    }
  }

  function handleDismissAction(actionId: string) {
    const next = [...new Set([...dismissedActionIds, actionId])];
    setDismissedActionIds(next);
    saveDismissedActions(next);
  }

  async function handleNavigateToTask(task: TaskCenterItem) {
    if (task.source === "engine_deploy" || task.category === "MODEL_ENV") {
      setTaskCenterOpen(false);
      setStudioPage("engines");
      return;
    }
    if (task.source === "autopilot") {
      setTaskCenterOpen(false);
      setAutopilotDrawerOpen(true);
      return;
    }
    if (task.ep_uid) {
      setTaskCenterOpen(false);
      await openEpisode(task.ep_uid, (task.target_tab || 2) as StudioTab);
    }
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 92,
        background: "rgba(5, 8, 13, 0.56)",
        display: "flex",
        justifyContent: "flex-end",
      }}
      onClick={() => setTaskCenterOpen(false)}
    >
      <aside
        style={{
          width: taskCenterExpanded ? "min(1180px, 95vw)" : "min(560px, 96vw)",
          height: "100%",
          background: "#0B1019",
          borderLeft: "1px solid #222B3B",
          boxShadow: "-12px 0 36px rgba(0, 0, 0, 0.55)",
          display: "flex",
          flexDirection: "column",
          transition: "width 0.18s ease",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #1E2738",
            background: "#0E1420",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <ListChecks size={17} color="#60A5FA" />
            <div>
              <div style={{ fontSize: 14.5, fontWeight: 700, color: "#EEF2F8" }}>
                全局任务中心
              </div>
              <div style={{ fontSize: 11, color: "#8C9AB0" }}>
                运行中 {summary.running} · 排队 {summary.queued} · 完成 {summary.succeeded} · 失败 {summary.failed}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11 }}
              disabled={refreshing}
              onClick={() => void handleManualRefresh()}
              title="刷新任务与模型环境检查"
            >
              <RefreshCw size={11} /> {refreshing ? "刷新中..." : "刷新"}
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11 }}
              onClick={() => void handleClearCompleted()}
              title="清除已完成和失败的历史任务"
            >
              <Trash2 size={11} /> 清空已完成
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, padding: "0 8px", fontSize: 11 }}
              onClick={() => setTaskCenterOpen(true, !taskCenterExpanded)}
              title={taskCenterExpanded ? "收窄为右侧抽屉" : "展开为全屏任务台"}
            >
              {taskCenterExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, padding: "0 8px" }}
              onClick={() => setTaskCenterOpen(false)}
              aria-label="关闭任务中心"
            >
              <X size={13} />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div
          className="ot-studio-scroll"
          style={{ flex: 1, overflowY: "auto", padding: "12px 16px", display: "flex", flexDirection: "column", gap: 14 }}
        >
          {/* Section 1: Model Install & Configuration Pending Actions */}
          {(visibleActions.length > 0 || dismissedActionIds.length > 0) && (
            <section
              className="ot-card"
              style={{
                background: "#0E1523",
                borderColor: visibleActions.some((a) => a.severity === "error") ? "rgba(239,68,68,0.45)" : "#233046",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0", display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <Cpu size={13} color="#A855F7" /> 模型安装与环境待办 ({visibleActions.length})
                </span>
                {dismissedActionIds.length > 0 && (
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 22, fontSize: 10.5, padding: "0 7px" }}
                    onClick={() => setShowDismissedActions((v) => !v)}
                  >
                    {showDismissedActions ? "隐藏已忽略" : `查看已忽略 (${dismissedActionIds.length})`}
                  </button>
                )}
              </div>

              {visibleActions.length === 0 ? (
                <div style={{ fontSize: 11.5, color: "#8C9AB0" }}>暂无待处理模型/环境提醒。</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {visibleActions.map((item) => {
                    const sevColor =
                      item.severity === "error" ? "#FCA5A5" : item.severity === "warning" ? "#FCD34D" : "#93C5FD";
                    const sevLabel = item.severity === "error" ? "必配" : item.severity === "warning" ? "建议配置" : "可选安装";
                    const isBusy = actingId === item.action_id;

                    return (
                      <div
                        key={item.action_id}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 7,
                          border: `1px solid ${item.severity === "error" ? "rgba(239,68,68,0.42)" : "#233046"}`,
                          background: "#121A2B",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 10,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontSize: 10,
                                fontWeight: 700,
                                padding: "1px 6px",
                                borderRadius: 4,
                                background: "rgba(15,23,42,0.7)",
                                border: `1px solid ${sevColor}`,
                                color: sevColor,
                              }}
                            >
                              {sevLabel}
                            </span>
                            <span style={{ fontSize: 12.5, fontWeight: 700, color: "#EEF2F8" }}>{item.title}</span>
                          </div>
                          <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 3, lineHeight: 1.45 }}>
                            {item.description}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                          <button
                            type="button"
                            className="ot-btn ot-btn-primary"
                            style={{ height: 26, fontSize: 11 }}
                            disabled={isBusy}
                            onClick={() => void handleActionTrigger(item)}
                          >
                            {item.action_type === "deploy_engine" ? <Download size={11} /> : <Wrench size={11} />}
                            {isBusy ? "启动中..." : item.action_label}
                          </button>
                          {item.dismissible && (
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 26, padding: "0 7px", fontSize: 11, color: "#8C9AB0" }}
                              title="忽略此项建议"
                              onClick={() => handleDismissAction(item.action_id)}
                            >
                              <EyeOff size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Section 2: Filter Bars */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                {[
                  { id: "ALL" as StatusFilter, label: `全部 (${taskCenterSnapshot?.tasks.length || 0})` },
                  { id: "ACTIVE" as StatusFilter, label: `进行/排队 (${summary.running + summary.queued})` },
                  { id: "SUCCEEDED" as StatusFilter, label: `已完成 (${summary.succeeded})` },
                  { id: "FAILED" as StatusFilter, label: `失败/取消 (${summary.failed + summary.cancelled})` },
                ].map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`ot-btn${statusFilter === s.id ? " ot-btn-primary" : ""}`}
                    style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                    onClick={() => setStatusFilter(s.id)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>

              {activeProject && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "#9AA7BD", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={onlyCurrentProject}
                    onChange={(e) => setOnlyCurrentProject(e.target.checked)}
                  />
                  仅看《{activeProject.project_name}》
                </label>
              )}
            </div>

            <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
              {CATEGORY_TABS.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  className={`ot-btn${categoryFilter === cat.id ? " ot-btn-primary" : ""}`}
                  style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                  onClick={() => setCategoryFilter(cat.id)}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* Section 3: Unified Task Cards */}
          {filteredTasks.length === 0 ? (
            <div className="ot-card" style={{ padding: 28, textAlign: "center", color: "#8C9AB0", fontSize: 12.5, lineHeight: 1.7 }}>
              当前筛选下暂无后台任务。
              <br />
              在第 2 步发散创意、第 3 步编译提示词、第 4 步即梦生成或模型镜像部署后，所有任务都将在此集中管理。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {filteredTasks.map((task) => {
                const sm = statusMeta(task.effective_status);
                const logsOpen = Boolean(expandedTaskIds[task.task_id]);
                const canJump = Boolean(
                  task.ep_uid || task.source === "autopilot" || task.source === "engine_deploy" || task.category === "MODEL_ENV",
                );

                return (
                  <div
                    key={task.task_id}
                    className="ot-card"
                    style={{
                      padding: "10px 12px",
                      background: "#0F1623",
                      borderColor: task.effective_status === "RUNNING" ? "rgba(59, 130, 246, 0.50)" : "#212B3D",
                      display: "flex",
                      flexDirection: "column",
                      gap: 7,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: sm.bg,
                              border: `1px solid ${sm.border}`,
                              color: sm.color,
                            }}
                          >
                            {sm.label}
                          </span>
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: "#162033",
                              border: "1px solid #283652",
                              color: "#CBD5E1",
                            }}
                          >
                            {task.category_label}
                          </span>
                          {task.project_code && (
                            <span style={{ fontSize: 10.5, color: "#8C9AB0" }}>项目 {task.project_code}</span>
                          )}
                          {task.episode_id && (
                            <span style={{ fontSize: 10.5, color: "#93C5FD" }}>{task.episode_id}</span>
                          )}
                          <span style={{ fontSize: 10.5, color: "#64748B" }}>
                            <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 2 }} />
                            {formatShortTime(task.updated_at || task.created_at)}
                          </span>
                        </div>
                        <div style={{ fontSize: 13, fontWeight: 700, color: "#EEF2F8" }}>{task.title}</div>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                        {task.can_cancel && (
                          <button
                            type="button"
                            className="ot-btn ot-btn-danger"
                            style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                            disabled={actingId === task.task_id || task.cancel_requested}
                            onClick={() => void handleCancelTask(task)}
                          >
                            <XCircle size={11} /> {task.cancel_requested ? "取消中" : "取消"}
                          </button>
                        )}
                        {canJump && (
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 24, fontSize: 11, padding: "0 8px" }}
                            onClick={() => void handleNavigateToTask(task)}
                          >
                            前往查看 <ArrowRight size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Progress & Stage */}
                    {(task.effective_status === "RUNNING" || task.effective_status === "QUEUED") && (
                      <div style={{ height: 5, borderRadius: 999, background: "#182235", overflow: "hidden" }}>
                        <div
                          style={{
                            width: `${Math.max(4, task.progress_pct)}%`,
                            height: "100%",
                            background: task.effective_status === "QUEUED" ? "#F59E0B" : "#3B82F6",
                            transition: "width 0.25s ease",
                          }}
                        />
                      </div>
                    )}

                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 11.5 }}>
                      <span
                        style={{
                          color:
                            task.effective_status === "FAILED"
                              ? "#FCA5A5"
                              : task.effective_status === "SUCCEEDED"
                                ? "#6EE7B7"
                                : "#9AA7BD",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {task.effective_status === "SUCCEEDED" ? (
                          <CheckCircle2 size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                        ) : task.effective_status === "FAILED" ? (
                          <AlertTriangle size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                        ) : task.source === "autopilot" ? (
                          <Bot size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                        ) : null}
                        {task.stage_detail}
                      </span>

                      {(task.logs.length > 0 || task.error) && (
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 20, fontSize: 10.5, padding: "0 6px" }}
                          onClick={() =>
                            setExpandedTaskIds((prev) => ({
                              ...prev,
                              [task.task_id]: !prev[task.task_id],
                            }))
                          }
                        >
                          {logsOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />} 详情
                        </button>
                      )}
                    </div>

                    {logsOpen && (task.error || task.logs.length > 0) && (
                      <pre
                        className="ot-studio-scroll"
                        style={{
                          margin: 0,
                          padding: 8,
                          borderRadius: 6,
                          background: "#070B12",
                          border: "1px solid #1C2536",
                          color: task.error ? "#FCA5A5" : "#9AA7BD",
                          fontSize: 10.5,
                          maxHeight: 150,
                          overflowY: "auto",
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                        }}
                      >
                        {task.error ? `[错误] ${task.error}\n` : ""}
                        {task.logs.join("\n")}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
