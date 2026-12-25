import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  BookTemplate,
  CheckCircle2,
  Clock,
  FileText,
  Layers,
  RefreshCw,
  Repeat,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { isAsyncTaskResult, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type {
  CreativeBlueprint,
  CreativeTemplateItem,
  ProjectScriptEpisode,
  RemixFromTemplateResult,
  StudioAsset,
} from "../types";
import { DialogueLanguageSelect } from "./DialogueLanguageSelect";

export interface TemplateLibraryModalProps {
  open: boolean;
  embedded?: boolean;
  epUid?: string | null;
  defaultCategoryId?: string;
  onClose: () => void;
  onApplied?: (result?: RemixFromTemplateResult) => Promise<void> | void;
}

function stripAt(tag: string): string {
  return (tag || "").replace(/^@+/, "").trim();
}

function toAt(tag: string): string {
  const clean = stripAt(tag);
  return clean ? `@${clean}` : "";
}

export function TemplateLibraryModal({
  open,
  embedded = false,
  epUid,
  defaultCategoryId: _defaultCategoryId,
  onClose,
  onApplied,
}: TemplateLibraryModalProps) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    creativeCategories,
    creativeTemplates,
    projects,
    activeProject,
    globalAssets,
    scriptEpisodes,
    llmSnapshot,
    refreshCreativeTemplates,
    refreshProjectEpisodes,
    refreshActiveEpisode,
    refreshTaskCenter,
    openEpisode,
    setActiveTab,
    setBusy,
    setError,
  } = useStudioStore();

  const [filterCategory, setFilterCategory] = useState<string>("");
  const [searchText, setSearchText] = useState("");
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [confirmDeleteUid, setConfirmDeleteUid] = useState<string | null>(null);

  // Target & remix config
  const [targetProjectCode, setTargetProjectCode] = useState<string>("");
  const [applyTarget, setApplyTarget] = useState<"new_episode" | "overwrite_episode">("new_episode");
  const [remixMode, setRemixMode] = useState<"ai_remix" | "slot_swap">("ai_remix");
  const [slotMapping, setSlotMapping] = useState<Record<string, string>>({});
  const [selectedEpNums, setSelectedEpNums] = useState<number[]>([]);
  const [selectedAssetUids, setSelectedAssetUids] = useState<string[]>([]);
  const [customTitle, setCustomTitle] = useState("");
  const [customBrief, setCustomBrief] = useState("");
  const [scriptTextOverride, setScriptTextOverride] = useState("");
  const [dialogueLanguage, setDialogueLanguage] = useState("中文");
  const [applying, setApplying] = useState(false);

  const [refreshingList, setRefreshingList] = useState(false);

  // Project-scoped assets & scripts when targetProjectCode differs from activeProject
  const [externalAssets, setExternalAssets] = useState<StudioAsset[]>([]);
  const [externalScripts, setExternalScripts] = useState<ProjectScriptEpisode[]>([]);

  useEffect(() => {
    if (!open) return;
    void refreshCreativeTemplates();
    setFilterCategory("");
    const fallbackCode = activeProject?.project_code || projects[0]?.project_code || "";
    setTargetProjectCode(fallbackCode);
    setApplyTarget(epUid ? "overwrite_episode" : "new_episode");
    setConfirmDeleteUid(null);
  }, [open, epUid, activeProject?.project_code, projects.length]);

  useEffect(() => {
    if (!open || !targetProjectCode) return;
    if (activeProject?.project_code === targetProjectCode) {
      setExternalAssets(globalAssets);
      setExternalScripts(scriptEpisodes);
      return;
    }
    let alive = true;
    void Promise.all([
      studioApi.listGlobalAssets(targetProjectCode).catch(() => []),
      studioApi.listProjectScriptLibrary(targetProjectCode).catch(() => []),
    ]).then(([assetsRes, scriptsRes]) => {
      if (!alive) return;
      setExternalAssets(assetsRes);
      setExternalScripts(scriptsRes);
    });
    return () => {
      alive = false;
    };
  }, [open, targetProjectCode, activeProject?.project_code, globalAssets, scriptEpisodes]);

  const effectiveAssets =
    activeProject?.project_code === targetProjectCode ? globalAssets : externalAssets;
  const effectiveScripts =
    activeProject?.project_code === targetProjectCode ? scriptEpisodes : externalScripts;
  const readyAssets = useMemo(
    () => effectiveAssets.filter((a) => a.status === "READY"),
    [effectiveAssets],
  );

  const visibleTemplates = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return creativeTemplates.filter((t) => {
      if (filterCategory && t.category_id !== filterCategory) return false;
      if (!q) return true;
      const hay = `${t.name} ${t.description} ${t.tags_json}`.toLowerCase();
      return hay.includes(q);
    });
  }, [creativeTemplates, filterCategory, searchText]);

  useEffect(() => {
    if (!open) return;
    if (visibleTemplates.length === 0) {
      setSelectedUid(null);
      return;
    }
    if (!selectedUid || !visibleTemplates.some((t) => t.template_uid === selectedUid)) {
      setSelectedUid(visibleTemplates[0].template_uid);
    }
  }, [open, visibleTemplates, selectedUid]);

  const selectedTemplate: CreativeTemplateItem | null = useMemo(
    () => visibleTemplates.find((t) => t.template_uid === selectedUid) || null,
    [visibleTemplates, selectedUid],
  );

  const selectedBp: CreativeBlueprint | null = useMemo(() => {
    if (!selectedTemplate) return null;
    try {
      return JSON.parse(selectedTemplate.blueprint_json) as CreativeBlueprint;
    } catch {
      return null;
    }
  }, [selectedTemplate]);

  // Pre-fill default slot mappings when changing template
  useEffect(() => {
    if (!selectedTemplate || !selectedBp) {
      setSlotMapping({});
      return;
    }
    const nextMap: Record<string, string> = {};
    for (const s of selectedBp.replaceable_slots || []) {
      const defTag = stripAt(s.default_tag || "");
      const matched = readyAssets.find((a) => stripAt(a.tag_name) === defTag);
      if (matched) {
        nextMap[s.slot] = stripAt(matched.tag_name);
      } else if (defTag) {
        nextMap[s.slot] = defTag;
      }
    }
    setSlotMapping(nextMap);
    if (selectedBp.dialogue_language) {
      setDialogueLanguage(selectedBp.dialogue_language);
    }
    setCustomTitle("");
    setCustomBrief("");
  }, [selectedTemplate?.template_uid]);

  if (!open) return null;

  function toggleScriptEpNum(num: number) {
    setSelectedEpNums((prev) =>
      prev.includes(num) ? prev.filter((n) => n !== num) : [...prev, num].sort((a, b) => a - b),
    );
  }

  function toggleAssetUid(uid: string) {
    setSelectedAssetUids((prev) =>
      prev.includes(uid) ? prev.filter((u) => u !== uid) : [...prev, uid],
    );
  }

  async function handleRemixSubmit() {
    if (!selectedTemplate) return;
    if (applyTarget === "new_episode" && !targetProjectCode) {
      setError("请先在左侧选择目标创作项目，或前往项目大厅新建项目");
      return;
    }
    if (applyTarget === "overwrite_episode" && !epUid) {
      setError("未指定待覆写的创意单，请切换到「新建创意单二创」");
      return;
    }

    setApplying(true);
    try {
      setError(null);
      setBusy(
        remixMode === "ai_remix"
          ? `正在融合模板《${selectedTemplate.name}》与剧本/资产进行 AI 深度二创...`
          : `正在基于《${selectedTemplate.name}》替换资产槽位生成分镜...`,
      );

      const cleanSlotMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(slotMapping)) {
        if (v && v.trim()) cleanSlotMap[k] = v.trim();
      }

      const payload = {
        templateUid: selectedTemplate.template_uid,
        mode: remixMode,
        slotMapping: cleanSlotMap,
        scriptEpisodeNums: selectedEpNums,
        scriptText: scriptTextOverride.trim() || undefined,
        selectedAssetUids,
        customBrief: customBrief.trim() || undefined,
        title: customTitle.trim() || undefined,
        dialogueLanguage,
        storyboardOnly: true,
        providerId: llmSnapshot?.selectedId || undefined,
        ...(remixMode === "ai_remix" ? { async: true } : {}),
      };

      const res =
        applyTarget === "overwrite_episode" && epUid
          ? await studioApi.remixEpisodeFromTemplate(epUid, payload)
          : await studioApi.remixProjectFromTemplate(targetProjectCode, payload);

      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}（右上角可查看进度）`);
        void refreshTaskCenter(false);
        await onApplied?.();
        onClose();
        return;
      }

      await refreshProjectEpisodes();
      if (applyTarget === "overwrite_episode" && epUid) {
        await refreshActiveEpisode();
      } else if (res.episode?.ep_uid) {
        await openEpisode(res.episode.ep_uid, 3);
      }
      await onApplied?.(res);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setApplying(false);
    }
  }

  async function handleDelete(templateUid: string) {
    try {
      setError(null);
      await studioApi.deleteCreativeTemplate(templateUid);
      setConfirmDeleteUid(null);
      await refreshCreativeTemplates();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleRefreshTemplates() {
    setRefreshingList(true);
    try {
      await refreshCreativeTemplates();
    } finally {
      setRefreshingList(false);
    }
  }

  const beats = selectedBp?.beats || [];
  const totalSec = beats.reduce((s, b) => s + (Number(b.seconds) || 0), 0);
  const slots = selectedBp?.replaceable_slots || [];

  const bodySurface = (
    <div
      className={embedded ? undefined : "ot-card"}
      style={
        embedded
          ? { display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }
          : {
              width: 1120,
              maxWidth: "96vw",
              height: "88vh",
              maxHeight: 860,
              padding: 0,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
            }
      }
      onClick={(e) => {
        if (!embedded) e.stopPropagation();
      }}
    >
      {/* Unified Header (Matches ProjectOutputsView) */}
      <div
        className={embedded ? "ot-page-header" : undefined}
        style={
          embedded
            ? undefined
            : {
                padding: "14px 20px",
                borderBottom: "1px solid var(--st-border)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                background: "#0B0F17",
              }
        }
      >
        <div>
          <div className="ot-page-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <BookTemplate size={17} color="#C084FC" /> 爆款创意模板库
          </div>
          <div className="ot-page-sub">
            复用沉淀的爆款钩子与运镜骨架，结合当前项目剧本与资产直接生成二创分镜
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            disabled={refreshingList}
            onClick={() => void handleRefreshTemplates()}
          >
            <RefreshCw size={12} /> {refreshingList ? "刷新中..." : "刷新"}
          </button>
          {embedded ? (
            <button type="button" className="ot-btn ot-btn-sm" onClick={onClose}>
              <ArrowLeft size={12} /> 返回当前创意
            </button>
          ) : (
            <button type="button" className="ot-btn ot-btn-sm" onClick={onClose} aria-label="关闭模板工作台">
              <X size={13} /> 关闭
            </button>
          )}
        </div>
      </div>

      {/* Summary & Filters Strip (Mirrors ProjectOutputsView) */}
      <div
        style={{
          padding: embedded ? "14px 24px 12px" : "12px 20px 10px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${Math.min(5, 1 + creativeCategories.length)}, minmax(0, 1fr))`,
            gap: 10,
          }}
        >
          <button
            type="button"
            className="ot-panel"
            onClick={() => setFilterCategory("")}
            style={{
              textAlign: "left",
              padding: "10px 12px",
              cursor: "pointer",
              borderColor: filterCategory === "" ? "rgba(59,130,246,0.55)" : undefined,
              background: filterCategory === "" ? "rgba(37,99,235,0.08)" : undefined,
            }}
          >
            <div style={{ fontSize: 11, color: "#94A3B8" }}>全部爆款模板</div>
            <div style={{ fontSize: 17, fontWeight: 700, color: "#60A5FA", marginTop: 2 }}>{creativeTemplates.length}</div>
            <div style={{ fontSize: 10.5, color: "#64748B", marginTop: 1 }}>跨项目共用骨架</div>
          </button>
          {creativeCategories.map((c) => {
            const cnt = creativeTemplates.filter((t) => t.category_id === c.id).length;
            const active = filterCategory === c.id;
            return (
              <button
                key={c.id}
                type="button"
                className="ot-panel"
                onClick={() => setFilterCategory(active ? "" : c.id)}
                style={{
                  textAlign: "left",
                  padding: "10px 12px",
                  cursor: "pointer",
                  borderColor: active ? "rgba(59,130,246,0.55)" : undefined,
                  background: active ? "rgba(37,99,235,0.08)" : undefined,
                }}
              >
                <div style={{ fontSize: 11, color: "#94A3B8" }}>{c.short_name}</div>
                <div style={{ fontSize: 17, fontWeight: 700, color: c.badge_color || "#E2E8F0", marginTop: 2 }}>{cnt}</div>
                <div style={{ fontSize: 10.5, color: "#64748B", marginTop: 1 }}>{c.name}</div>
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <div className="ot-segmented">
            <button
              type="button"
              className={`ot-segmented-item${filterCategory === "" ? " is-active" : ""}`}
              style={{ height: 26, fontSize: 11.5 }}
              onClick={() => setFilterCategory("")}
            >
              全部 ({creativeTemplates.length})
            </button>
            {creativeCategories.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`ot-segmented-item${filterCategory === c.id ? " is-active" : ""}`}
                style={{ height: 26, fontSize: 11.5 }}
                onClick={() => setFilterCategory(c.id)}
              >
                {c.short_name}
              </button>
            ))}
          </div>
          <div style={{ position: "relative", flex: 1, minWidth: 200 }}>
            <Search size={12} color="#64748B" style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }} />
            <input
              type="text"
              className="ot-input"
              style={{ width: "100%", height: 30, paddingLeft: 28, fontSize: 12 }}
              placeholder="搜索模板名称、标签或 Hook..."
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
            />
          </div>
        </div>
      </div>

      {/* Main Split View: Template List + DNA Remix Builder (Mirrors ProjectOutputsView) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: embedded ? "0 24px 20px" : "0 20px 18px",
          display: "grid",
          gridTemplateColumns: "minmax(290px, 0.38fr) minmax(0, 0.62fr)",
          gap: 14,
        }}
      >
        {/* Left Pane: Template List */}
        <div className="ot-panel ot-studio-scroll" style={{ overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
          {visibleTemplates.length === 0 ? (
            <div style={{ padding: "36px 16px", textAlign: "center", color: "#94A3B8", fontSize: 12, lineHeight: 1.7, display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
              <BookTemplate size={26} color="#64748B" />
              <div>
                {creativeTemplates.length === 0
                  ? "当前还没有已沉淀的爆款模板"
                  : "当前筛选条件下没有匹配的模板"}
              </div>
              <div style={{ fontSize: 11.5, color: "#64748B", maxWidth: 260 }}>
                可在第 2 步「视频反推」或第 3 步「分镜与提示词」顶部点击「存为模板」沉淀爆款节奏骨架。
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
                {(filterCategory || searchText) && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-sm"
                    onClick={() => {
                      setFilterCategory("");
                      setSearchText("");
                    }}
                  >
                    查看全部模板
                  </button>
                )}
                {embedded && creativeTemplates.length === 0 && (
                  <>
                    <button
                      type="button"
                      className="ot-btn ot-btn-subtle ot-btn-xs"
                      onClick={() => setActiveTab(2)}
                    >
                      去第 2 步视频反推
                    </button>
                    <button
                      type="button"
                      className="ot-btn ot-btn-ghost ot-btn-xs"
                      onClick={() => setActiveTab(3)}
                    >
                      去第 3 步存为模板
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            visibleTemplates.map((tpl) => {
              let tplBp: CreativeBlueprint | null = null;
              try {
                tplBp = JSON.parse(tpl.blueprint_json) as CreativeBlueprint;
              } catch {
                tplBp = null;
              }
              const cat = creativeCategories.find((c) => c.id === tpl.category_id);
              const bCount = tplBp?.beats?.length || 0;
              const bSecs = tplBp?.beats?.reduce((s, b) => s + (Number(b.seconds) || 0), 0) || 0;
              const slotCount = tplBp?.replaceable_slots?.length || 0;
              const active = selectedTemplate?.template_uid === tpl.template_uid;

              return (
                <div
                  key={tpl.template_uid}
                  className="ot-card"
                  onClick={() => setSelectedUid(tpl.template_uid)}
                  style={{
                    padding: "12px 13px",
                    borderColor: active ? "rgba(59, 130, 246, 0.58)" : undefined,
                    background: active ? "rgba(37, 99, 235, 0.1)" : undefined,
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 6 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, color: "#F8FAFC" }}>{tpl.name}</div>
                    <span style={{ fontSize: 10.5, padding: "1px 6px", borderRadius: 4, background: "rgba(148,163,184,0.1)", color: cat?.badge_color || "#CBD5E1", flexShrink: 0 }}>
                      {cat?.short_name || tpl.category_id}
                    </span>
                  </div>
                  {tplBp?.hook && (
                    <div style={{ fontSize: 11.5, color: "#FCD34D", lineHeight: 1.45 }}>
                      Hook: {tplBp.hook.slice(0, 72)}
                    </div>
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11, color: "#94A3B8" }}>
                    <span>
                      <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                      {bCount} 镜 · {bSecs}s · {slotCount} 槽位
                    </span>

                    {confirmDeleteUid === tpl.template_uid ? (
                      <div style={{ display: "flex", gap: 4 }} onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="ot-btn ot-btn-danger ot-btn-xs"
                          style={{ height: 22 }}
                          onClick={() => void handleDelete(tpl.template_uid)}
                        >
                          确认删
                        </button>
                        <button
                          type="button"
                          className="ot-btn ot-btn-ghost ot-btn-xs"
                          style={{ height: 22 }}
                          onClick={() => setConfirmDeleteUid(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="ot-btn ot-btn-ghost ot-btn-xs ot-hover-reveal"
                        style={{ height: 22, padding: "0 5px", color: "#94A3B8" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteUid(tpl.template_uid);
                        }}
                        title="删除该模板"
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Right Pane: DNA Preview & Remix Builder */}
        <div className="ot-panel ot-studio-scroll" style={{ overflowY: "auto", padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          {!selectedTemplate || !selectedBp ? (
            <div style={{ padding: 48, textAlign: "center", color: "#64748B", fontSize: 13 }}>
              {visibleTemplates.length === 0
                ? "保存任意爆款模板后，可在此右侧实时查看镜头骨架、替换角色/商品槽位并融入剧本二创"
                : "请在左侧选择一个爆款创意模板以查看结构 DNA 并开始二创"}
            </div>
          ) : (
              <>
                {/* Template Skeleton Card */}
                <div className="ot-card" style={{ background: "#0F1522", display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: "#EEF2F8" }}>
                      {selectedTemplate.name}
                    </div>
                    <div style={{ fontSize: 11.5, color: "#CBD5E1" }}>
                      {beats.length} 组镜头 · 总计 {totalSec}s · {slots.length} 个可替换槽位
                    </div>
                  </div>
                  {selectedTemplate.description && (
                    <div style={{ fontSize: 12, color: "#9AA7BD" }}>{selectedTemplate.description}</div>
                  )}
                  {selectedBp.style_dna && (
                    <div style={{ fontSize: 11.5, color: "#93C5FD" }}>
                      风格基因：{selectedBp.style_dna}
                    </div>
                  )}
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
                    {beats.map((b, i) => (
                      <span
                        key={b.gid || i}
                        style={{
                          padding: "3px 8px",
                          borderRadius: 6,
                          border: "1px solid #263145",
                          background: "#131B2A",
                          fontSize: 11,
                          color: "#CBD5E1",
                        }}
                      >
                        {b.gid || `G${i + 1}`} · {b.seconds}s · {b.title}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Target Project & Apply Mode */}
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                    目标项目
                    <select
                      className="ot-input"
                      style={{ width: "100%", marginTop: 4 }}
                      value={targetProjectCode}
                      disabled={applyTarget === "overwrite_episode"}
                      onChange={(e) => setTargetProjectCode(e.target.value)}
                    >
                      {projects.length === 0 && <option value="">（暂无可用项目，请先新建项目）</option>}
                      {projects.map((p) => (
                        <option key={p.project_code} value={p.project_code}>
                          {p.project_name} ({p.project_code})
                        </option>
                      ))}
                    </select>
                  </label>

                  <div>
                    <div style={{ fontSize: 12, color: "#CBD5E1", marginBottom: 4 }}>输出目标</div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className={`ot-btn${applyTarget === "new_episode" ? " ot-btn-primary" : ""}`}
                        style={{ flex: 1, height: 32, justifyContent: "center" }}
                        onClick={() => setApplyTarget("new_episode")}
                      >
                        <Layers size={12} /> 新建创意单二创
                      </button>
                      {epUid && (
                        <button
                          type="button"
                          className={`ot-btn${applyTarget === "overwrite_episode" ? " ot-btn-primary" : ""}`}
                          style={{ flex: 1, height: 32, justifyContent: "center" }}
                          onClick={() => setApplyTarget("overwrite_episode")}
                        >
                          <Repeat size={12} /> 覆写当前创意单
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Remix Strategy Switch */}
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0", marginBottom: 6 }}>
                    ① 选择模板二创模式
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    <button
                      type="button"
                      onClick={() => setRemixMode("ai_remix")}
                      style={{
                        textAlign: "left",
                        padding: "10px 12px",
                        borderRadius: 8,
                        border: `1px solid ${remixMode === "ai_remix" ? "#A855F7" : "#242F42"}`,
                        background: remixMode === "ai_remix" ? "rgba(168, 85, 247, 0.16)" : "#0E141E",
                        color: "#EEF2F8",
                        cursor: "pointer",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 700 }}>
                        <Sparkles size={14} color="#C084FC" /> AI 融合剧本与资产深度二创（推荐）
                      </div>
                      <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 4, lineHeight: 1.45 }}>
                        保留爆款前 3 秒钩子与分镜节奏骨架，由大模型改写为选中剧本剧情与资产 @标签，输出待校分镜。
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setRemixMode("slot_swap")}
                      style={{
                        textAlign: "left",
                        padding: "10px 12px",
                        borderRadius: 8,
                        border: `1px solid ${remixMode === "slot_swap" ? "#3B82F6" : "#242F42"}`,
                        background: remixMode === "slot_swap" ? "rgba(59, 130, 246, 0.16)" : "#0E141E",
                        color: "#EEF2F8",
                        cursor: "pointer",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 700 }}>
                        <Repeat size={14} color="#60A5FA" /> 仅换资产槽位极速复刻（0 耗时）
                      </div>
                      <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 4, lineHeight: 1.45 }}>
                        直接将模板内的人物/场景/商品替换为本项目资产，一键直出分镜脚本与提示词骨架。
                      </div>
                    </button>
                  </div>
                </div>

                {/* Slot Mapping Table */}
                <div className="ot-card" style={{ background: "#0E141E", display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
                    ② 替换角色 / 场景 / 商品槽位（共 {slots.length} 个检测槽位）
                  </div>
                  {slots.length === 0 ? (
                    <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                      该模板未标记固定槽位；可在下方直接点选本次要强绑定的本项目资产标签。
                    </div>
                  ) : (
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      {slots.map((s) => (
                        <div
                          key={s.slot}
                          style={{
                            padding: "8px 10px",
                            borderRadius: 7,
                            border: "1px solid #222B3B",
                            background: "#111927",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5 }}>
                            <span style={{ fontWeight: 700, color: "#E2E8F0" }}>{s.slot}</span>
                            {s.default_tag && (
                              <span style={{ color: "#9AA7BD" }}>原 @{s.default_tag}</span>
                            )}
                          </div>
                          <div style={{ fontSize: 10.5, color: "#8C9AB0" }}>{s.role}</div>
                          <select
                            className="ot-input"
                            style={{ width: "100%", height: 28, fontSize: 11.5, marginTop: 2 }}
                            value={slotMapping[s.slot] || ""}
                            onChange={(e) =>
                              setSlotMapping((prev) => ({ ...prev, [s.slot]: e.target.value }))
                            }
                          >
                            <option value={s.default_tag || ""}>
                              {s.default_tag ? `保持原标签 @${s.default_tag}` : "-- 自动按剧情匹配资产 --"}
                            </option>
                            {readyAssets.map((a) => (
                              <option key={a.asset_uid} value={stripAt(a.tag_name)}>
                                {toAt(a.tag_name)} ({a.category})
                              </option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  )}

                  {readyAssets.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 11.5, color: "#9AA7BD", marginBottom: 4 }}>
                        额外强绑定资产（{selectedAssetUids.length} 项已选）：
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, maxHeight: 84, overflowY: "auto" }}>
                        {readyAssets.map((a) => {
                          const picked = selectedAssetUids.includes(a.asset_uid);
                          return (
                            <button
                              key={a.asset_uid}
                              type="button"
                              onClick={() => toggleAssetUid(a.asset_uid)}
                              style={{
                                height: 24,
                                padding: "0 8px",
                                borderRadius: 5,
                                fontSize: 11,
                                cursor: "pointer",
                                border: `1px solid ${picked ? "#A855F7" : "#263145"}`,
                                background: picked ? "rgba(168,85,247,0.18)" : "#131B2A",
                                color: picked ? "#E9D5FF" : "#CBD5E1",
                              }}
                            >
                              {toAt(a.tag_name)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Script Binding (For AI Remix) */}
                {remixMode === "ai_remix" && (
                  <div className="ot-card" style={{ background: "#0E141E", display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0", display: "inline-flex", alignItems: "center", gap: 5 }}>
                        <FileText size={13} color="#34D399" /> ③ 结合项目剧本剧情（可选，已分集 {effectiveScripts.length} 集）
                      </span>
                      {selectedEpNums.length > 0 && (
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 22, fontSize: 10.5, padding: "0 7px" }}
                          onClick={() => setSelectedEpNums([])}
                        >
                          已选 {selectedEpNums.length} 集 · 清空
                        </button>
                      )}
                    </div>

                    {effectiveScripts.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, maxHeight: 90, overflowY: "auto" }}>
                        {effectiveScripts.map((se) => {
                          const picked = selectedEpNums.includes(se.episode_num);
                          return (
                            <button
                              key={se.script_ep_uid}
                              type="button"
                              onClick={() => toggleScriptEpNum(se.episode_num)}
                              style={{
                                height: 24,
                                padding: "0 8px",
                                borderRadius: 5,
                                fontSize: 11,
                                cursor: "pointer",
                                border: `1px solid ${picked ? "#34D399" : "#263145"}`,
                                background: picked ? "rgba(16,185,129,0.18)" : "#131B2A",
                                color: picked ? "#6EE7B7" : "#CBD5E1",
                              }}
                            >
                              {se.episode_label} ({se.hook_score}分)
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <textarea
                        className="ot-input"
                        rows={2}
                        style={{ width: "100%", fontSize: 12, padding: "6px 8px" }}
                        placeholder="当前项目尚未拆入全集剧本，可直接在此粘贴一段剧情梗概或核心冲突让 AI 融合进爆款骨架..."
                        value={scriptTextOverride}
                        onChange={(e) => setScriptTextOverride(e.target.value)}
                      />
                    )}
                  </div>
                )}

                {/* Title, Brief, Language */}
                <div style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 10 }}>
                  <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                    二创创意单标题（留空自动生成）
                    <input
                      type="text"
                      className="ot-input"
                      style={{ width: "100%", marginTop: 4 }}
                      placeholder={`${selectedTemplate.name} · 二创版`}
                      value={customTitle}
                      onChange={(e) => setCustomTitle(e.target.value)}
                    />
                  </label>
                  <div>
                    <div style={{ fontSize: 12, color: "#CBD5E1", marginBottom: 4 }}>对白语言</div>
                    <DialogueLanguageSelect
                      label=""
                      value={dialogueLanguage}
                      onChange={setDialogueLanguage}
                    />
                  </div>
                </div>

                <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                  补充导演二创指令（可选）
                  <input
                    type="text"
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    placeholder="例如：把原片高潮翻转改成雨夜雨伞摔碎时刻，重点突出商品特写..."
                    value={customBrief}
                    onChange={(e) => setCustomBrief(e.target.value)}
                  />
                </label>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, paddingTop: 4 }}>
                  <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                    {remixMode === "ai_remix"
                      ? `当前使用大模型：${llmSnapshot?.selectedId || "自动选择"} · 生成后将直达「3. 分镜与提示词」审核定妆`
                      : "极速换角复刻：生成后直接跳转到「3. 分镜与提示词」审核并一键编译提示词"}
                  </div>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    disabled={applying}
                    onClick={() => void handleRemixSubmit()}
                  >
                    <CheckCircle2 size={14} />{" "}
                    {applying
                      ? "正在生成二创分镜..."
                      : remixMode === "ai_remix"
                        ? "基于此模板 AI 二创并进入第 3 步"
                        : "套用并换资产复刻 →"}
                  </button>
                </div>
              </>
            )}
        </div>
      </div>
    </div>
  );

  if (embedded) return bodySurface;

  return (
    <div
      className="ot-modal-backdrop"
      style={{ zIndex: 82, padding: 18 }}
      onClick={onClose}
    >
      {bodySurface}
    </div>
  );
}
