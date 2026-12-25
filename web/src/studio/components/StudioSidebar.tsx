import {
  AlertTriangle,
  BookTemplate,
  CheckCircle2,
  Cpu,
  FolderOpen,
  FolderOutput,
  Layers,
  Plus,
  Search,
  Settings,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { useEditorUiStore } from "../../store/uiStore";
import { useStudioStore } from "../store/useStudioStore";
import type { StudioEpisode } from "../types";

function episodeStatusMeta(ep: StudioEpisode, isCreative: boolean): { color: string; label: string } {
  if (isCreative || ep.source_type !== "DRAMA_EPISODE") {
    if (ep.current_gate === "STAGE_4_ROUGH_BUILT" || ep.current_gate === "STAGE_3_TAKES_READY") {
      return { color: "#34D399", label: "已出片 (4/4)" };
    }
    if (ep.current_gate === "STAGE_2_PROMPTS_LOCKED") return { color: "#34D399", label: "提示词就绪 (3/4)" };
    if ((ep.groups_count || 0) > 0) return { color: "#FBBF24", label: "分镜待审 (3/4)" };
    if (ep.blueprint_json || ep.has_storyboard) return { color: "#FBBF24", label: "策划中 (2/4)" };
    return { color: "#64748B", label: "待策划" };
  }
  if (ep.current_gate === "STAGE_4_ROUGH_BUILT") return { color: "#34D399", label: "已装轨 (4/4)" };
  if (ep.current_gate === "STAGE_3_TAKES_READY") return { color: "#60A5FA", label: "已抽卡 (3/4)" };
  if (ep.current_gate === "STAGE_2_PROMPTS_LOCKED") return { color: "#60A5FA", label: "已锁本 (2/4)" };
  if (ep.current_gate === "STAGE_1_ASSETS_LOCKED") return { color: "#34D399", label: "资产就绪 (1/4)" };
  if (ep.script_word_count > 0) return { color: "#FBBF24", label: "待配资产" };
  return { color: "#64748B", label: "未开始" };
}

export function StudioSidebar() {
  const openSettingsPane = useEditorUiStore((s) => s.openSettingsPane);
  const {
    activeProject,
    projectEpisodes,
    globalAssets,
    creativeCategories,
    creativeTemplates,
    activeEpisodeUid,
    mainMode,
    sidebarSearch,
    setMainMode,
    setStudioPage,
    setSidebarSearch,
    openTemplateModal,
    setCreateCreativeModalOpen,
    setAutopilotDrawerOpen,
    openEpisode,
    openIssuesModal,
  } = useStudioStore();

  const [onlyErrors, setOnlyErrors] = useState(false);
  const isCreativeProj = activeProject?.workspace_mode === "creative";

  const blockedEpisodes = projectEpisodes.filter((ep) => (ep.blocked_groups_count || 0) > 0);
  const totalBlockedGroups = blockedEpisodes.reduce(
    (sum, ep) => sum + (ep.blocked_groups_count || 0),
    0,
  );

  const q = sidebarSearch.trim().toLowerCase();
  const filteredEps = projectEpisodes.filter((ep) => {
    if (onlyErrors && (ep.blocked_groups_count || 0) <= 0) return false;
    const text = `${ep.episode_id} ${ep.title || ""}`.toLowerCase();
    return !q || text.includes(q);
  });

  return (
    <aside className="ot-sidebar">
      {/* Top: Search */}
      <div style={{ padding: "12px 12px 10px", borderBottom: "1px solid var(--st-border)" }}>
        <div style={{ position: "relative" }}>
          <Search
            size={12}
            color="#64748B"
            style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }}
          />
          <input
            className="ot-input"
            style={{ width: "100%", paddingLeft: 28, height: 30, fontSize: 12 }}
            placeholder="搜索创意单..."
            value={sidebarSearch}
            onChange={(e) => setSidebarSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Main Scroll: Creative List + Utility Resources */}
      <div className="ot-studio-scroll" style={{ flex: 1, overflowY: "auto", padding: "10px 0 8px" }}>
        {/* Creative Episodes Section Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "2px 14px 8px",
            fontSize: 11.5,
            fontWeight: 700,
            color: "#94A3B8",
            gap: 6,
          }}
        >
          <span>创意作品 ({projectEpisodes.length})</span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            {activeProject && projectEpisodes.length > 0 && (
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-xs"
                onClick={() => setAutopilotDrawerOpen(true)}
                title="批量执行多条创意单并汇总导出投放包"
              >
                <Layers size={11} /> 批量
              </button>
            )}
            <button
              type="button"
              className="ot-btn ot-btn-primary ot-btn-xs"
              onClick={() => setCreateCreativeModalOpen(true)}
              title="选择创作大类与创意来源新建创意视频"
            >
              <Plus size={11} /> 新建
            </button>
          </div>
        </div>

        {activeProject && blockedEpisodes.length > 0 && (
          <div style={{ padding: "0 12px 8px" }}>
            <div className="ot-segmented" style={{ width: "100%", display: "grid", gridTemplateColumns: "1fr 1fr" }}>
              <button
                type="button"
                className={`ot-segmented-item${!onlyErrors ? " is-active" : ""}`}
                style={{ justifyContent: "center", height: 24, fontSize: 11 }}
                onClick={() => setOnlyErrors(false)}
              >
                全部 ({projectEpisodes.length})
              </button>
              <button
                type="button"
                className={`ot-segmented-item${onlyErrors ? " is-active" : ""}`}
                style={{ justifyContent: "center", height: 24, fontSize: 11, color: onlyErrors ? "#FCA5A5" : undefined }}
                onClick={() => setOnlyErrors(true)}
              >
                仅报错 ({blockedEpisodes.length})
              </button>
            </div>
          </div>
        )}

        {!activeProject ? (
          <div style={{ padding: "10px 14px", fontSize: 11.5, color: "#64748B" }}>
            请先在项目大厅选择或新建项目
          </div>
        ) : filteredEps.length === 0 ? (
          <div style={{ padding: "10px 14px", fontSize: 11.5, color: "#64748B" }}>
            {onlyErrors ? "暂无报错阻断条目" : "暂无创意单，点右上角「+ 新建」开始"}
          </div>
        ) : (
          filteredEps.map((ep) => {
            const meta = episodeStatusMeta(ep, isCreativeProj);
            const active = mainMode === "episode" && activeEpisodeUid === ep.ep_uid;
            const blockedCount = ep.blocked_groups_count || 0;
            const groupsCount = ep.groups_count || 0;
            const cat = creativeCategories.find((c) => c.id === ep.category_id);
            return (
              <button
                key={ep.ep_uid}
                type="button"
                className={`ot-ep-item${active ? " is-active" : ""}${blockedCount > 0 ? " has-error" : ""}`}
                onClick={() =>
                  void openEpisode(
                    ep.ep_uid,
                    isCreativeProj ? ((groupsCount > 0 ? 3 : 2) as 2 | 3) : undefined,
                  )
                }
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span
                    style={{
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: active ? "#FFFFFF" : "#E2E8F0",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {ep.title ? `${ep.episode_id} · ${ep.title}` : ep.episode_id}
                  </span>
                  {blockedCount > 0 ? (
                    <span className="ot-badge-err" title={`含 ${blockedCount} 个阻塞报错单元`}>
                      <AlertTriangle size={9} /> {blockedCount}
                    </span>
                  ) : groupsCount > 0 ? (
                    <span style={{ fontSize: 10.5, color: "#64748B", fontFamily: "monospace", flexShrink: 0 }}>
                      {groupsCount}卡
                    </span>
                  ) : null}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "#94A3B8" }}>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: blockedCount > 0 ? "#EF4444" : meta.color,
                      flexShrink: 0,
                    }}
                  />
                  <span>{meta.label}</span>
                  {cat && ep.source_type !== "DRAMA_EPISODE" && (
                    <span style={{ color: "#64748B", marginLeft: "auto", fontSize: 10.5 }}>
                      {cat.short_name}
                    </span>
                  )}
                </div>
              </button>
            );
          })
        )}

        {/* Hairline Divider */}
        <div style={{ height: 1, background: "var(--st-border)", margin: "12px 12px 10px" }} />

        <div style={{ padding: "0 14px 4px", fontSize: 11, fontWeight: 700, color: "#64748B" }}>
          工具与资源
        </div>

        {!isCreativeProj && (
          <button
            type="button"
            className={`ot-ep-item ot-nav-item${mainMode === "global_assets" ? " is-active" : ""}`}
            onClick={() => setMainMode("global_assets")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 500 }}>
              <FolderOpen size={13} color="#60A5FA" />
              <span>00_三层资产与二创库</span>
            </span>
            <span style={{ fontSize: 11, color: "#64748B" }}>{globalAssets.length}</span>
          </button>
        )}

        {activeProject && (
          <button
            type="button"
            className={`ot-ep-item ot-nav-item${mainMode === "outputs" ? " is-active" : ""}`}
            onClick={() => setMainMode("outputs")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 500 }}>
              <FolderOutput size={13} color="#34D399" />
              <span>产出文件</span>
            </span>
            <span style={{ fontSize: 10.5, color: "#64748B" }}>剧本 / 成片</span>
          </button>
        )}

        <button
          type="button"
          className={`ot-ep-item ot-nav-item${mainMode === "templates" ? " is-active" : ""}`}
          onClick={() => openTemplateModal(activeEpisodeUid)}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 500 }}>
            <BookTemplate size={13} color="#C084FC" />
            <span>爆款模板库</span>
          </span>
          <span style={{ fontSize: 10.5, color: "#64748B" }}>
            {creativeTemplates.length > 0 ? `${creativeTemplates.length} 套` : "二创骨架"}
          </span>
        </button>

        {activeProject && (!isCreativeProj || blockedEpisodes.length > 0) && (
          <button
            type="button"
            className={`ot-ep-item ot-nav-item${blockedEpisodes.length > 0 ? " has-error" : ""}`}
            onClick={() =>
              openIssuesModal({
                tab: blockedEpisodes.length > 0 ? "missing_assets" : "find_replace",
              })
            }
            title={
              blockedEpisodes.length > 0
                ? `当前 ${blockedEpisodes.length} 集共 ${totalBlockedGroups} 个阻塞单元，点击打开全剧质检与批量修复`
                : "打开全剧质检、批量查找替换与重新体检"
            }
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 500 }}>
              <Wrench size={13} color={blockedEpisodes.length > 0 ? "#F87171" : "#34D399"} />
              <span>问题排查</span>
            </span>
            {blockedEpisodes.length > 0 ? (
              <span className="ot-badge-err">
                <AlertTriangle size={9} /> {totalBlockedGroups}
              </span>
            ) : (
              <CheckCircle2 size={12} color="#34D399" />
            )}
          </button>
        )}
      </div>

      {/* Clean Footer: AI Engine Center + Settings */}
      <div
        style={{
          padding: "8px 10px",
          borderTop: "1px solid var(--st-border)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 6,
        }}
      >
        <button
          type="button"
          className="ot-btn ot-btn-ghost ot-btn-sm"
          style={{ flex: 1, justifyContent: "flex-start" }}
          title="AI 引擎中心（本地 CLI / Ollama / 云端 API）"
          onClick={() => setStudioPage("engines")}
        >
          <Cpu size={13} color="#60A5FA" /> AI 引擎
        </button>
        <button
          type="button"
          className="ot-btn ot-btn-ghost ot-btn-sm"
          title="魔光全局设置"
          onClick={() => openSettingsPane("studio")}
        >
          <Settings size={13} /> 设置
        </button>
      </div>
    </aside>
  );
}
