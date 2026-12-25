import { useState, type ChangeEvent, type DragEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  FolderSearch,
  Link2,
  Lock,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { AssetRemixModal } from "../components/AssetRemixModal";
import { useStudioStore } from "../store/useStudioStore";
import type { AssetLayer, SplitPreviewItem, StudioAsset, StudioAssetCategory } from "../types";

const CREATIVE_CATEGORY_LABEL: Record<string, string> = {
  character: "人物/模特",
  product: "商品/主体",
  scene: "场景参考",
  prop: "道具参考",
  style_ref: "视觉风格",
  keyframe: "首尾帧",
  video_frame: "视频截帧",
  patch_anchor: "续接锚点",
  audio_bgm: "音乐音效",
};

const EDITABLE_CATEGORIES: Array<{ value: StudioAssetCategory; label: string }> = [
  { value: "character", label: "人物 / 模特" },
  { value: "product", label: "商品 / 核心主体" },
  { value: "scene", label: "场景参考" },
  { value: "prop", label: "道具参考" },
  { value: "style_ref", label: "视觉风格" },
  { value: "keyframe", label: "首尾帧" },
];

export function GlobalAssetsView({ initialTab }: { initialTab: "assets" | "split" }) {
  const {
    activeProject,
    projectEpisodes,
    activeEpisodeUid,
    globalAssets,
    openProject,
    openEpisode,
    refreshActiveEpisode,
    setMainMode,
    setActiveTab,
    setCreateCreativeModalOpen,
    setBusy,
    setError,
  } = useStudioStore();
  const [tab, setTab] = useState<"assets" | "split">(initialTab);
  const [showImportDeck, setShowImportDeck] = useState(false);
  const [rawScript, setRawScript] = useState("");
  const [customPattern, setCustomPattern] = useState("");
  const [splitPreview, setSplitPreview] = useState<SplitPreviewItem[]>([]);

  const [externalDir, setExternalDir] = useState("");
  const [linkCategoryMode, setLinkCategoryMode] = useState<StudioAssetCategory | "auto">("auto");
  const [linkSummary, setLinkSummary] = useState<string | null>(null);
  const [assetCategory, setAssetCategory] = useState<StudioAssetCategory>("character");
  const [assetAlias, setAssetAlias] = useState("");
  const [assetVoice, setAssetVoice] = useState("");
  const [dragOver, setDragOver] = useState(false);

  const [layerFilter, setLayerFilter] = useState<"all" | AssetLayer>("all");
  const [creativeCategoryFilter, setCreativeCategoryFilter] = useState<
    "all" | "character" | "product" | "scene" | "style_ref"
  >("all");
  const [selectedAssetUids, setSelectedAssetUids] = useState<string[]>([]);
  const [lightboxAsset, setLightboxAsset] = useState<StudioAsset | null>(null);

  const [remixOpen, setRemixOpen] = useState(false);
  const [remixParents, setRemixParents] = useState<string[]>([]);

  if (!activeProject) return null;
  const project = activeProject;
  const isCreativeProj = project.workspace_mode === "creative";
  const visibleAssets = globalAssets.filter((a) => {
    if (isCreativeProj) {
      if (creativeCategoryFilter === "all") return true;
      if (creativeCategoryFilter === "style_ref") {
        return a.category === "style_ref" || a.category === "keyframe" || a.category === "video_frame";
      }
      return a.category === creativeCategoryFilter;
    }
    return layerFilter === "all" ? true : (a.asset_layer || "master") === layerFilter;
  });

  async function handlePreviewSplit() {
    try {
      const res = await studioApi.splitScripts(project.project_code, {
        text: rawScript,
        pattern: customPattern || undefined,
        commit: false,
      });
      setSplitPreview(res.preview);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCommitSplit() {
    try {
      setBusy("正在切集落盘...");
      await studioApi.splitScripts(project.project_code, {
        text: rawScript,
        pattern: customPattern || undefined,
        commit: true,
      });
      await openProject(project.project_code, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function linkDirPath(dirPath: string) {
    const clean = dirPath.trim();
    if (!clean) return;
    try {
      setError(null);
      setLinkSummary(null);
      setBusy("正在扫描并零拷贝链接本地/NAS 资产目录...");
      const res = await studioApi.linkAssetsDir(project.project_code, clean, {
        default_category: linkCategoryMode,
        recursive: true,
      });
      await openProject(project.project_code, false);
      await refreshActiveEpisode();
      const breakdown = res.categoryCounts
        ? Object.entries(res.categoryCounts)
            .map(([cat, count]) => `${CREATIVE_CATEGORY_LABEL[cat] || cat} ${count}`)
            .join(" · ")
        : "";
      setLinkSummary(
        `已链接 ${res.externalDir}：入库 ${res.linkedGlobalCount} 项资产${breakdown ? `（${breakdown}）` : ""}` +
          (res.linkedEpisodeCount > 0 ? `，按集绑定 ${res.linkedEpisodeCount} 项` : ""),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleBrowseAndLinkFolder() {
    try {
      setError(null);
      let chosen: string | null = null;
      if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
        try {
          const dialog = await import("@tauri-apps/plugin-dialog");
          const picked = await dialog.open({
            directory: true,
            multiple: false,
            title: "选择包含图片资产的本地或 NAS 文件夹",
          });
          if (typeof picked === "string") chosen = picked;
        } catch {
          chosen = null;
        }
      }
      if (!chosen) {
        setBusy("正在打开系统文件夹选择窗口...");
        const res = await studioApi.pickLocalFolder();
        setBusy(null);
        if (!res.cancelled && res.path) chosen = res.path;
      }
      if (chosen) {
        setExternalDir(chosen);
        await linkDirPath(chosen);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function uploadMultipleFiles(files: FileList | File[]) {
    const imgs = Array.from(files).filter((f) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name) || f.type.startsWith("image/"));
    if (imgs.length === 0) {
      setError("请选择 PNG / JPG / WebP 图片文件");
      return;
    }
    try {
      setError(null);
      let affectedTotal = 0;
      for (let i = 0; i < imgs.length; i += 1) {
        const file = imgs[i];
        setBusy(`正在导入资产 (${i + 1}/${imgs.length})：${file.name}...`);
        const base64Data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(reader.error || new Error("读取图片失败"));
          reader.readAsDataURL(file);
        });
        const res = await studioApi.uploadAsset(project.project_code, {
          category: assetCategory,
          script_alias: imgs.length === 1 && assetAlias.trim() ? assetAlias.trim() : undefined,
          voice_profile: assetCategory === "character" && assetVoice.trim() ? assetVoice.trim() : undefined,
          filename: file.name,
          base64Data,
        });
        affectedTotal += res.affectedUnits || 0;
      }
      await openProject(project.project_code, false);
      if (imgs.length === 1) {
        setAssetAlias("");
        setAssetVoice("");
      }
      setLinkSummary(`成功导入 ${imgs.length} 张资产图片到【${CREATIVE_CATEGORY_LABEL[assetCategory] || assetCategory}】`);
      if (affectedTotal > 0) {
        setError(`已替换资产图，有 ${affectedTotal} 个单元标黄待重抽`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function handleAssetUpload(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files && files.length > 0) {
      void uploadMultipleFiles(files);
    }
    e.target.value = "";
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void uploadMultipleFiles(e.dataTransfer.files);
    }
  }

  async function handleLockAllProjectAssets() {
    try {
      setError(null);
      setBusy("正在批量校验并锁定全剧已就绪分集...");
      const res = await studioApi.lockAllProjectAssets(project.project_code);
      await openProject(project.project_code, false);
      await refreshActiveEpisode();
      setLinkSummary(
        `批量锁定完成：已锁定 ${res.locked.length}/${res.total} 集` +
          (res.skipped.length > 0 ? `，跳过 ${res.skipped.length} 集（仍存在缺失或空白）` : "，全剧已就绪！"),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function toggleSelectAsset(uid: string) {
    setSelectedAssetUids((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid],
    );
  }

  function toggleSelectAllVisible() {
    const visibleIds = visibleAssets.map((a) => a.asset_uid);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedAssetUids.includes(id));
    if (allSelected) {
      setSelectedAssetUids((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setSelectedAssetUids((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  }

  async function handleBatchDeleteSelected() {
    if (selectedAssetUids.length === 0) return;
    try {
      setError(null);
      setBusy(`正在移除选中的 ${selectedAssetUids.length} 项资产引用（不会删除原文件）...`);
      await studioApi.batchDeleteAssets(project.project_code, selectedAssetUids);
      setSelectedAssetUids([]);
      await openProject(project.project_code, false);
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function handleScriptFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setRawScript(String(reader.result || ""));
    reader.readAsText(file, "utf-8");
  }

  const allVisibleSelected =
    visibleAssets.length > 0 && visibleAssets.every((a) => selectedAssetUids.includes(a.asset_uid));

  const showExpandedImporter = globalAssets.length === 0 || showImportDeck;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      <div className="ot-page-header">
        <div>
          <div className="ot-page-title">
            {tab === "assets"
              ? isCreativeProj
                ? "1. 资产库与二创工坊"
                : "00_三层资产与二创工坊"
              : "全本剧本智能切集器"}
          </div>
          <div className="ot-page-sub">
            {isCreativeProj
              ? `${project.project_name} · 管理人物、商品、场景参考图，支持换装二创与多方案对比`
              : `${project.project_name} · 母体 (L1) / 风格配方 (L2) / 二创与定帧 (L3) 统一沉淀与血缘追踪`}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            onClick={() => {
              setRemixParents([]);
              setRemixOpen(true);
            }}
          >
            <Wand2 size={13} color="#C084FC" /> AI 二创 / 定帧
          </button>
          {tab === "assets" && (
            <button
              type="button"
              className="ot-btn ot-btn-sm"
              onClick={() => setShowImportDeck((v) => !v)}
            >
              <Upload size={12} /> {showExpandedImporter ? "收起导入区" : "导入素材"}
              {showExpandedImporter ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
          {!isCreativeProj && (
            <button type="button" className={`ot-btn ot-btn-sm${tab === "assets" ? " ot-btn-subtle" : ""}`} onClick={() => setTab("assets")}>
              资产库 ({globalAssets.length})
            </button>
          )}
          {isCreativeProj ? (
            <button
              type="button"
              className="ot-btn ot-btn-primary ot-btn-sm"
              onClick={() => {
                if (activeEpisodeUid) {
                  setMainMode("episode");
                  setActiveTab(2);
                } else if (projectEpisodes.length > 0) {
                  void openEpisode(projectEpisodes[0].ep_uid, 2);
                } else {
                  setCreateCreativeModalOpen(true);
                }
              }}
            >
              前往创意策划 <ArrowRight size={13} />
            </button>
          ) : (
            <button type="button" className="ot-btn ot-btn-sm" onClick={() => setMainMode("episode")}>
              <ArrowLeft size={12} /> 返回当前创意
            </button>
          )}
        </div>
      </div>

      {tab === "assets" ? (
        <div className="ot-page-body">
          {/* Sleek Single-Row Quick Import Strip (when collapsed) or Dual Import Deck */}
          {!showExpandedImporter ? (
            <div
              className="ot-panel"
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              style={{
                padding: "10px 14px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                borderStyle: dragOver ? "dashed" : "solid",
                borderColor: dragOver ? "#60A5FA" : undefined,
                background: dragOver ? "rgba(37,99,235,0.12)" : undefined,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ot-btn ot-btn-sm"
                  onClick={() => void handleBrowseAndLinkFolder()}
                >
                  <FolderSearch size={12} /> 链接文件夹
                </button>
                <label className="ot-btn ot-btn-subtle ot-btn-sm" style={{ cursor: "pointer" }}>
                  <Upload size={12} /> 多选图片入库
                  <input type="file" accept="image/*" multiple hidden onChange={handleAssetUpload} />
                </label>
                <span style={{ fontSize: 11.5, color: "#64748B" }}>
                  支持直接拖拽图片到此条入库（当前归类：{CREATIVE_CATEGORY_LABEL[assetCategory] || assetCategory}）
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {linkSummary && <span style={{ fontSize: 11.5, color: "#34D399" }}>{linkSummary}</span>}
                <button
                  type="button"
                  className="ot-btn ot-btn-ghost ot-btn-xs"
                  onClick={() => setShowImportDeck(true)}
                >
                  路径 / 别名设置 <ChevronDown size={11} />
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "minmax(340px, 1.35fr) minmax(300px, 1fr)", gap: 12 }}>
              {/* Card 1: Folder Browse & Smart Recursive Link */}
              <div className="ot-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: "#93C5FD", display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <FolderOpen size={13} /> 零拷贝链接本地 / NAS 资产目录
                  </span>
                  {!isCreativeProj && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-xs"
                      onClick={() => void handleLockAllProjectAssets()}
                      title="自动用全本库消红后，批量锁定所有无缺失分集"
                    >
                      <Lock size={11} /> 批量锁全剧资产
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary ot-btn-sm"
                    onClick={() => void handleBrowseAndLinkFolder()}
                  >
                    <FolderSearch size={12} /> 浏览文件夹
                  </button>
                  <select
                    className="ot-input"
                    style={{ height: 28, fontSize: 11.5 }}
                    value={linkCategoryMode}
                    onChange={(e) => setLinkCategoryMode(e.target.value as StudioAssetCategory | "auto")}
                    title="链接该文件夹时的资产归类方式"
                  >
                    <option value="auto">自动按目录归类</option>
                    {EDITABLE_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        全部归为：{c.label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="ot-input"
                    style={{ flex: 1, minWidth: 160, height: 28, fontSize: 11.5 }}
                    placeholder="或粘贴本地/NAS路径..."
                    value={externalDir}
                    onChange={(e) => setExternalDir(e.target.value)}
                  />
                  <button
                    type="button"
                    className="ot-btn ot-btn-sm"
                    disabled={!externalDir.trim()}
                    onClick={() => void linkDirPath(externalDir)}
                  >
                    <Link2 size={12} /> 链接
                  </button>
                </div>
                {linkSummary && (
                  <div style={{ fontSize: 11.5, color: "#34D399" }}>{linkSummary}</div>
                )}
              </div>

              {/* Card 2: Drag & Drop + Multi-File Upload */}
              <div
                className="ot-panel"
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={handleDrop}
                style={{
                  padding: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  borderStyle: dragOver ? "dashed" : "solid",
                  borderColor: dragOver ? "#60A5FA" : undefined,
                  background: dragOver ? "rgba(37,99,235,0.12)" : undefined,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
                    拖拽或批量上传参考图片
                  </span>
                  <label className="ot-btn ot-btn-primary ot-btn-sm" style={{ cursor: "pointer" }}>
                    <Upload size={11} /> 多选图片上传
                    <input type="file" accept="image/*" multiple hidden onChange={handleAssetUpload} />
                  </label>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <select
                    className="ot-input"
                    style={{ height: 28, fontSize: 11.5 }}
                    value={assetCategory}
                    onChange={(e) => setAssetCategory(e.target.value as StudioAssetCategory)}
                  >
                    {EDITABLE_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="ot-input"
                    style={{ flex: 1, minWidth: 110, height: 28, fontSize: 11.5 }}
                    placeholder="单张可填别名 (如 玛丽莎)"
                    value={assetAlias}
                    onChange={(e) => setAssetAlias(e.target.value)}
                  />
                  {assetCategory === "character" && (
                    <input
                      className="ot-input"
                      style={{ flex: 1, minWidth: 110, height: 28, fontSize: 11.5 }}
                      placeholder="可选声线描述"
                      value={assetVoice}
                      onChange={(e) => setAssetVoice(e.target.value)}
                    />
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Segmented Category Filter + Quiet Batch Selection Bar */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div className="ot-segmented">
              {isCreativeProj
                ? (
                    [
                      ["all", `全部 (${globalAssets.length})`],
                      ["character", `人物/模特 (${globalAssets.filter((a) => a.category === "character").length})`],
                      ["product", `商品/主体 (${globalAssets.filter((a) => a.category === "product").length})`],
                      ["scene", `场景 (${globalAssets.filter((a) => a.category === "scene").length})`],
                      [
                        "style_ref",
                        `风格/定帧 (${globalAssets.filter((a) => a.category === "style_ref" || a.category === "keyframe" || a.category === "video_frame").length})`,
                      ],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`ot-segmented-item${creativeCategoryFilter === key ? " is-active" : ""}`}
                      onClick={() => setCreativeCategoryFilter(key)}
                    >
                      {label}
                    </button>
                  ))
                : (
                    [
                      ["all", `全部 (${globalAssets.length})`],
                      ["master", "L1 母体"],
                      ["recipe", "L2 配方风格"],
                      ["derived", "L3 派生二创"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`ot-segmented-item${layerFilter === key ? " is-active" : ""}`}
                      onClick={() => setLayerFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
            </div>

            {visibleAssets.length > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  className="ot-btn ot-btn-ghost ot-btn-sm"
                  onClick={toggleSelectAllVisible}
                >
                  {allVisibleSelected ? <CheckSquare size={12} color="#60A5FA" /> : <Square size={12} />}
                  {allVisibleSelected ? "取消全选" : `全选 (${visibleAssets.length})`}
                </button>
                {selectedAssetUids.length > 0 && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-danger ot-btn-sm"
                    onClick={() => void handleBatchDeleteSelected()}
                    title="仅从当前项目移除引用，不删除本机或 NAS 原始图片文件"
                  >
                    <Trash2 size={11} /> 移除已选 ({selectedAssetUids.length})
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Assets Grid */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(276px, 1fr))",
              gap: 14,
              alignContent: "start",
            }}
          >
            {visibleAssets.map((a) => (
              <GlobalAssetItem
                key={a.asset_uid}
                asset={a}
                selected={selectedAssetUids.includes(a.asset_uid)}
                onToggleSelect={() => toggleSelectAsset(a.asset_uid)}
                onPreview={() => setLightboxAsset(a)}
                onRemix={() => {
                  setRemixParents([a.asset_uid]);
                  setRemixOpen(true);
                }}
                onSave={async (patch) => {
                  await studioApi.updateAsset(a.asset_uid, patch);
                  await openProject(project.project_code, false);
                }}
                onDelete={async () => {
                  await studioApi.deleteAsset(a.asset_uid);
                  setSelectedAssetUids((prev) => prev.filter((id) => id !== a.asset_uid));
                  await openProject(project.project_code, false);
                }}
              />
            ))}
          </div>
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, padding: "0 20px 20px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
          <div className="ot-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 13, fontWeight: 700 }}>粘贴或加载全本剧本 (.txt / .md)</span>
              <label className="ot-btn" style={{ cursor: "pointer" }}>
                导入文件
                <input type="file" accept=".txt,.md" hidden onChange={handleScriptFile} />
              </label>
            </div>
            <input
              className="ot-input"
              placeholder="可选：自定义切集正则（默认匹配 第1集 / EP01）"
              value={customPattern}
              onChange={(e) => setCustomPattern(e.target.value)}
            />
            <textarea
              className="ot-input ot-studio-scroll"
              style={{ flex: 1, resize: "none", fontFamily: "monospace", lineHeight: 1.55 }}
              placeholder={"示例：\n第1集\n场景：顶楼办公室_夜内\n顾沉：合同签好了吗？\n\n第2集\n..."}
              value={rawScript}
              onChange={(e) => setRawScript(e.target.value)}
            />
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ot-btn" onClick={() => void handlePreviewSplit()}>预览切集</button>
              <button type="button" className="ot-btn ot-btn-primary" disabled={splitPreview.length === 0} onClick={() => void handleCommitSplit()}>
                写入分集目录 ({splitPreview.length} 集)
              </button>
            </div>
          </div>

          <div className="ot-panel ot-studio-scroll" style={{ padding: 14, overflowY: "auto" }}>
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>切集预览 ({splitPreview.length} 集)</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {splitPreview.map((item) => (
                <div key={item.episode_id} className="ot-card" style={{ padding: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 700 }}>
                    <span>{item.episode_id} · {item.title}</span>
                    <span style={{ color: "#9AA7BD" }}>{item.word_count} 字</span>
                  </div>
                  <div style={{ fontSize: 11, color: "#647188", marginTop: 4, whiteSpace: "pre-wrap" }}>
                    {item.content.slice(0, 150)}...
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Lightbox Full-Res Preview Modal */}
      {lightboxAsset && (
        <div
          onClick={() => setLightboxAsset(null)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 90,
            background: "rgba(5, 8, 15, 0.86)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            gap: 12,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              width: "min(92vw, 900px)",
              color: "#F1F5F9",
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 700 }}>
              {lightboxAsset.tag_name} · {CREATIVE_CATEGORY_LABEL[lightboxAsset.category] || lightboxAsset.category}
            </div>
            <button type="button" className="ot-btn" onClick={() => setLightboxAsset(null)}>
              <X size={13} /> 关闭
            </button>
          </div>
          <img
            onClick={(e) => e.stopPropagation()}
            src={mediaStreamUrl(lightboxAsset.abs_path || lightboxAsset.rel_path) || ""}
            alt={lightboxAsset.tag_name}
            style={{
              maxWidth: "90vw",
              maxHeight: "80vh",
              objectFit: "contain",
              borderRadius: 8,
              border: "1px solid #334155",
              background: "#0B0E14",
            }}
          />
          <div style={{ fontSize: 11, color: "#94A3B8", maxWidth: "85vw", wordBreak: "break-all" }}>
            {lightboxAsset.abs_path || lightboxAsset.rel_path}
          </div>
        </div>
      )}

      <AssetRemixModal
        open={remixOpen}
        projectCode={project.project_code}
        defaultRatio={project.aspect_ratio}
        assets={globalAssets}
        initialMode={remixParents.length > 0 ? "variation" : "keyframe_staging"}
        initialParentUids={remixParents}
        onClose={() => setRemixOpen(false)}
        onSuccess={async () => {
          await openProject(project.project_code, false);
        }}
      />
    </div>
  );
}

function GlobalAssetItem({
  asset,
  selected,
  onToggleSelect,
  onPreview,
  onRemix,
  onSave,
  onDelete,
}: {
  asset: StudioAsset;
  selected: boolean;
  onToggleSelect: () => void;
  onPreview: () => void;
  onRemix: () => void;
  onSave: (patch: { voice_profile?: string; script_alias?: string; category?: StudioAssetCategory }) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [alias, setAlias] = useState(asset.script_alias || "");
  const [voice, setVoice] = useState(asset.voice_profile || "");
  const [imgFailed, setImgFailed] = useState(false);

  const filePath = asset.abs_path || asset.rel_path;
  const thumbUrl = mediaStreamUrl(filePath, { thumb: true });

  return (
    <div
      className="ot-card"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 9,
        padding: 13,
        borderColor: selected ? "rgba(59, 130, 246, 0.65)" : undefined,
        background: selected ? "rgba(37, 99, 235, 0.08)" : undefined,
      }}
    >
      <div style={{ display: "flex", gap: 10 }}>
        {/* Clickable Thumbnail + Selection Checkbox */}
        <div style={{ position: "relative", width: 70, height: 92, flexShrink: 0 }}>
          {thumbUrl && !imgFailed ? (
            <img
              src={thumbUrl}
              alt={asset.tag_name}
              loading="lazy"
              onClick={onPreview}
              onError={() => setImgFailed(true)}
              style={{
                width: 70,
                height: 92,
                objectFit: "cover",
                borderRadius: 7,
                background: "#0B0E15",
                cursor: "zoom-in",
              }}
              title="点击查看大图原图"
            />
          ) : (
            <div
              onClick={thumbUrl ? onPreview : undefined}
              style={{
                width: 70,
                height: 92,
                borderRadius: 7,
                background: "#0B0E15",
                border: "1px dashed rgba(148,163,184,0.22)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 10.5,
                color: "#64748B",
                textAlign: "center",
                padding: 4,
              }}
            >
              预览不可用
            </div>
          )}
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggleSelect}
            style={{
              position: "absolute",
              top: 4,
              left: 4,
              width: 15,
              height: 15,
              cursor: "pointer",
              accentColor: "#2563EB",
            }}
            title="选中用于批量移除"
          />
        </div>

        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
            <div
              style={{
                fontSize: 13,
                fontWeight: 700,
                color: "#F1F5F9",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={asset.tag_name}
            >
              {asset.tag_name}
            </div>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs ot-hover-reveal"
              style={{ padding: "0 4px", height: 22, color: "#94A3B8" }}
              onClick={() => void onDelete()}
              title="从资产库移除（不删除本机/NAS原文件）"
            >
              <Trash2 size={12} />
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <select
              className="ot-input"
              style={{ height: 24, fontSize: 11, padding: "0 6px" }}
              value={asset.category}
              onChange={(e) => void onSave({ category: e.target.value as StudioAssetCategory })}
              title="切换资产分类"
            >
              {EDITABLE_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
              {!EDITABLE_CATEGORIES.some((c) => c.value === asset.category) && (
                <option value={asset.category}>
                  {CREATIVE_CATEGORY_LABEL[asset.category] || asset.category}
                </option>
              )}
            </select>
            <span style={{ fontSize: 10.5, color: "#64748B", fontFamily: "monospace" }}>
              {asset.file_md5?.slice(0, 6) || "-"}
            </span>
          </div>

          <input
            className="ot-input"
            style={{ height: 26, fontSize: 11.5 }}
            placeholder="引用别名 (如 玛丽莎)"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
        </div>
      </div>

      {asset.category === "character" && (
        <input
          className="ot-input"
          style={{ height: 26, fontSize: 11.5 }}
          placeholder="固定声线描述"
          value={voice}
          onChange={(e) => setVoice(e.target.value)}
        />
      )}

      <div style={{ display: "flex", gap: 6 }}>
        <button
          type="button"
          className="ot-btn ot-btn-sm"
          style={{ flex: 1 }}
          onClick={() => void onSave({ voice_profile: voice, script_alias: alias })}
        >
          保存属性
        </button>
        <button
          type="button"
          className="ot-btn ot-btn-subtle ot-btn-sm"
          onClick={onRemix}
          title="以此资产为参考进行 AI 换装变体二创或镜头定帧"
        >
          <Wand2 size={11} /> AI 二创
        </button>
      </div>
    </div>
  );
}
