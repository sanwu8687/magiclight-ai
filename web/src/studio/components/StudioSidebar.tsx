import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  FolderKanban,
  FolderOpen,
  FolderOutput,
  Plus,
  Search,
  Settings,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { useEditorUiStore } from "../../store/uiStore";
import { useStudioStore } from "../store/useStudioStore";
import type { StudioEpisode } from "../types";

function episodeStatusMeta(ep: StudioEpisode): { color: string; label: string } {
  if (ep.current_gate === "STAGE_4_ROUGH_BUILT") return { color: "#34D399", label: "已装轨 (4/4)" };
  if (ep.current_gate === "STAGE_3_TAKES_READY") return { color: "#60A5FA", label: "已抽卡 (3/4)" };
  if (ep.current_gate === "STAGE_2_PROMPTS_LOCKED") return { color: "#60A5FA", label: "已锁本 (2/4)" };
  if (ep.current_gate === "STAGE_1_ASSETS_LOCKED") return { color: "#34D399", label: "资产就绪 (1/4)" };
  if (ep.script_word_count > 0) return { color: "#FBBF24", label: "待配资产" };
  return { color: "#647188", label: "未开始" };
}

export function StudioSidebar() {
  const openSettingsPane = useEditorUiStore((s) => s.openSettingsPane);
  const {
    activeProject,
    projectEpisodes,
    globalAssets,
    activeEpisodeUid,
    mainMode,
    sidebarSearch,
    setMainMode,
    setStudioPage,
    setSidebarSearch,
    openEpisode,
    openIssuesModal,
  } = useStudioStore();

  const [onlyErrors, setOnlyErrors] = useState(false);

  const blockedEpisodes = projectEpisodes.filter((ep) => (ep.blocked_groups_count || 0) > 0);
  const totalBlockedGroups = blockedEpisodes.reduce(
    (sum, ep) => sum + (ep.blocked_groups_count || 0),
    0,
  );

  const q = sidebarSearch.trim().toLowerCase();
  const filteredEps = projectEpisodes.filter((ep) => {
    if (onlyErrors && (ep.blocked_groups_count || 0) <= 0) return false;
    return !q || ep.episode_id.toLowerCase().includes(q);
  });

  return (
    <aside className="ot-sidebar">
      {/* Header + Search */}
      <div style={{ padding: "12px 12px 10px", borderBottom: "1px solid #1C2331" }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: "#CBD5E1", marginBottom: 8 }}>
          剧目资源管理
        </div>
        <div style={{ position: "relative" }}>
          <Search
            size={12}
            color="#647188"
            style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)" }}
          />
          <input
            className="ot-input"
            style={{ width: "100%", paddingLeft: 26, height: 28, fontSize: 11.5 }}
            placeholder="搜索剧集/资产..."
            value={sidebarSearch}
            onChange={(e) => setSidebarSearch(e.target.value)}
          />
        </div>
      </div>

      {/* Global Assets + Episode List */}
      <div className="ot-studio-scroll" style={{ flex: 1, overflowY: "auto", padding: "8px 0" }}>
        <button
          type="button"
          className={`ot-ep-item${mainMode === "global_assets" ? " is-active" : ""}`}
          onClick={() => setMainMode("global_assets")}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
            <FolderOpen size={13} color="#60A5FA" />
            <span>00_全本资产库</span>
          </div>
          <div style={{ fontSize: 11, color: "#647188", paddingLeft: 19 }}>
            {globalAssets.length} 张定妆/场景图
          </div>
        </button>

        {activeProject && (
          <button
            type="button"
            className={`ot-ep-item${mainMode === "outputs" ? " is-active" : ""}`}
            onClick={() => setMainMode("outputs")}
            style={{ marginTop: 2 }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
              <FolderOutput size={13} color="#34D399" />
              <span>产出文件</span>
            </div>
            <div style={{ fontSize: 11, color: "#647188", paddingLeft: 19 }}>
              剧本 / 分镜 / 成片 / 时间线
            </div>
          </button>
        )}

        {activeProject && (
          <button
            type="button"
            className="ot-ep-item"
            onClick={() =>
              openIssuesModal({
                tab: blockedEpisodes.length > 0 ? "missing_assets" : "find_replace",
              })
            }
            style={{
              marginTop: 2,
              borderLeftColor: blockedEpisodes.length > 0 ? "#EF4444" : "transparent",
              background:
                blockedEpisodes.length > 0 ? "rgba(239, 68, 68, 0.08)" : "transparent",
            }}
            title={
              blockedEpisodes.length > 0
                ? `当前 ${blockedEpisodes.length} 集共 ${totalBlockedGroups} 个阻塞单元，点击打开全剧质检与批量修复`
                : "打开全剧质检、批量查找替换与重新体检"
            }
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                <Wrench size={13} color={blockedEpisodes.length > 0 ? "#F87171" : "#34D399"} />
                <span>问题排查与批改</span>
              </span>
              {blockedEpisodes.length > 0 ? (
                <span className="ot-badge-err">
                  <AlertTriangle size={9} /> {blockedEpisodes.length}集报错
                </span>
              ) : (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    fontSize: 10,
                    color: "#34D399",
                  }}
                >
                  <CheckCircle2 size={10} /> 0报错
                </span>
              )}
            </div>
            <div style={{ fontSize: 10.5, color: blockedEpisodes.length > 0 ? "#FCA5A5" : "#647188", paddingLeft: 19 }}>
              {blockedEpisodes.length > 0
                ? `${totalBlockedGroups} 个阻塞单元待修复`
                : "查找替换 / 全剧重检"}
            </div>
          </button>
        )}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 12px 6px",
            fontSize: 11,
            fontWeight: 600,
            color: "#8F9BB0",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <ChevronDown size={12} /> 分集列表 (EP)
          </span>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
            onClick={() => setMainMode("script_split")}
            title="导入/切分全本剧本"
          >
            <Plus size={11} /> 切集
          </button>
        </div>

        {activeProject && (
          <div style={{ display: "flex", gap: 4, padding: "0 12px 6px" }}>
            <button
              type="button"
              className={`ot-btn${!onlyErrors ? " ot-btn-primary" : ""}`}
              style={{ flex: 1, height: 22, padding: "0 6px", fontSize: 10.5 }}
              onClick={() => setOnlyErrors(false)}
            >
              全部 ({projectEpisodes.length})
            </button>
            <button
              type="button"
              className={`ot-btn${onlyErrors ? " ot-btn-danger" : ""}`}
              style={{ flex: 1, height: 22, padding: "0 6px", fontSize: 10.5 }}
              onClick={() => setOnlyErrors(true)}
            >
              仅报错 ({blockedEpisodes.length})
            </button>
          </div>
        )}

        {!activeProject ? (
          <div style={{ padding: "8px 12px", fontSize: 11, color: "#647188" }}>
            请先选择或新建项目
          </div>
        ) : filteredEps.length === 0 ? (
          <div style={{ padding: "8px 12px", fontSize: 11, color: "#647188" }}>
            暂无匹配分集
          </div>
        ) : (
          filteredEps.map((ep) => {
            const meta = episodeStatusMeta(ep);
            const active = mainMode === "episode" && activeEpisodeUid === ep.ep_uid;
            const blockedCount = ep.blocked_groups_count || 0;
            const groupsCount = ep.groups_count || 0;
            return (
              <button
                key={ep.ep_uid}
                type="button"
                className={`ot-ep-item${active ? " is-active" : ""}${blockedCount > 0 ? " has-error" : ""}`}
                onClick={() => void openEpisode(ep.ep_uid)}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: active ? "#FFFFFF" : "#D4DCE8" }}>
                    {ep.episode_id}
                  </span>
                  {blockedCount > 0 ? (
                    <span
                      className="ot-badge-err"
                      title={`含 ${blockedCount} 个阻塞报错单元`}
                    >
                      ⚠ {blockedCount}阻断
                    </span>
                  ) : groupsCount > 0 ? (
                    <span style={{ fontSize: 10, color: "#647188", fontFamily: "monospace" }}>
                      词{groupsCount}
                    </span>
                  ) : null}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "#8F9BB0" }}>
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: "50%",
                      background: blockedCount > 0 ? "#EF4444" : meta.color,
                    }}
                  />
                  <span>{meta.label}</span>
                  {ep.script_word_count > 0 && (
                    <span style={{ color: "#647188" }}>· {ep.script_word_count}字</span>
                  )}
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* Footer: Project Hub + Settings (No legacy Home screen escape) */}
      <div
        style={{
          padding: "8px 10px",
          borderTop: "1px solid #1C2331",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 6,
        }}
      >
        <button
          type="button"
          className="ot-btn"
          style={{ flex: 1, height: 26, fontSize: 11 }}
          onClick={() => setStudioPage("hub")}
        >
          <FolderKanban size={12} /> 项目大厅
        </button>
        <button
          type="button"
          className="ot-btn"
          style={{ height: 26, padding: "0 8px", fontSize: 11 }}
          title="魔光全局设置"
          onClick={() => openSettingsPane("studio")}
        >
          <Settings size={12} />
        </button>
      </div>
    </aside>
  );
}
