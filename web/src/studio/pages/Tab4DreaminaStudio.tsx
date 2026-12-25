import { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FolderOpen,
  Languages,
  Layers,
  MoreHorizontal,
  PackageCheck,
  Play,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { isAsyncTaskResult, mediaStreamUrl, studioApi } from "../api";
import { MediaLightboxModal, type MediaLightboxItem } from "../components/MediaLightboxModal";
import { StudioVideoCard } from "../components/StudioVideoCard";
import { useStudioStore } from "../store/useStudioStore";
import type {
  DreaminaVideoModelOption,
  GroupBinding,
  MatrixFissionVariant,
  MatrixPushResult,
  StudioDrawGroup,
  StudioVideoTake,
} from "../types";
import {
  DEFAULT_VIDEO_MODEL,
  DEFAULT_VIDEO_RESOLUTION,
  ensureModelList,
  formatResolutionLabel,
  getModelSupportedResolutions,
  normalizeResolutionKey,
  pickValidResolution,
  withSelectedModelOption,
} from "../utils/dreaminaModels";

function toAt(tag: string): string {
  const s = tag.trim();
  return s.startsWith("@") ? s : `@${s}`;
}

function bareTag(tag: string): string {
  return tag.trim().replace(/^@/, "");
}

function parseBindingsSafe(raw?: string | null): GroupBinding[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as GroupBinding[];
  } catch {
    return [];
  }
}

export function Tab4DreaminaStudio() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    activeProject,
    activeEpisodeUid,
    episodeDetail,
    projectEpisodes,
    globalAssets,
    dreaminaModels,
    llmSnapshot,
    telemetryLogs,
    refreshDreamina,
    refreshActiveEpisode,
    refreshProjectEpisodes,
    refreshTaskCenter,
    openProject,
    setBusy,
    setError,
  } = useStudioStore();

  const ep = episodeDetail?.episode;
  const groups = episodeDetail?.groups || [];
  const takes = episodeDetail?.takes || [];

  const allAssets = useMemo(
    () => [
      ...globalAssets,
      ...(episodeDetail?.assets || []).filter(
        (ea) => !globalAssets.some((ga) => ga.asset_uid === ea.asset_uid),
      ),
    ],
    [globalAssets, episodeDetail?.assets],
  );

  // Real image assets only (excludes MISSING placeholders, video frames & audio)
  const readyAssets = useMemo(
    () =>
      allAssets.filter(
        (a) =>
          a.status === "READY" &&
          Boolean(a.abs_path || a.rel_path) &&
          a.category !== "video_frame" &&
          a.category !== "audio_bgm",
      ),
    [allAssets],
  );

  const readyAssetByTag = useMemo(() => {
    const map = new Map<string, (typeof readyAssets)[number]>();
    for (const a of readyAssets) {
      const t = toAt(a.tag_name);
      if (!map.has(t)) map.set(t, a);
    }
    return map;
  }, [readyAssets]);

  // Single-version Dreamina controls
  const [models, setModels] = useState<DreaminaVideoModelOption[]>(dreaminaModels);
  const [canvases, setCanvases] = useState<
    Array<{ projectId: string; name: string; webUrl: string; updatedAt?: number }>
  >([]);
  const effectiveModels = useMemo(
    () => ensureModelList(models.length > 0 ? models : dreaminaModels),
    [models, dreaminaModels],
  );
  const initialModel = groups[0]?.model || activeProject?.default_model || DEFAULT_VIDEO_MODEL;
  const [selectedModel, setSelectedModel] = useState<string>(initialModel);
  const [selectedResolution, setSelectedResolution] = useState<string>(
    pickValidResolution(
      effectiveModels,
      initialModel,
      groups[0]?.resolution || activeProject?.resolution || DEFAULT_VIDEO_RESOLUTION,
    ),
  );
  const [selectedCanvasId, setSelectedCanvasId] = useState<string>(ep?.dreamina_canvas_id || "");
  const [canvasWebUrl, setCanvasWebUrl] = useState<string>("");
  const [canvasStatusMsg, setCanvasStatusMsg] = useState<string>("");
  const [lightboxItem, setLightboxItem] = useState<MediaLightboxItem | null>(null);

  async function handleRevealLocation(absPath: string) {
    try {
      await studioApi.revealInExplorer(absPath);
    } catch (e) {
      pushToast(`打开位置失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Matrix Fission state (match ONLY genuine bound or known READY asset tags; never greedily match CJK prose)
  const detectedSourceTags = useMemo(() => {
    const tagSet = new Set<string>();
    const readyByLongestTag = [...readyAssets].sort(
      (a, b) => toAt(b.tag_name).length - toAt(a.tag_name).length,
    );

    for (const g of groups) {
      for (const b of parseBindingsSafe(g.bindings_json)) {
        const bare = (b.tag || b.name || "").trim().replace(/^@+/, "");
        if (!bare || bare === "无参考" || bare === "无") continue;
        const normTag = toAt(bare);
        const assetHit = readyAssetByTag.get(normTag) || readyAssets.find((a) => a.asset_uid === b.asset_uid);
        if (assetHit || (!b.missing && bare.length <= 24)) {
          tagSet.add(assetHit ? toAt(assetHit.tag_name) : normTag);
        }
      }
      const pText = g.prompt_text || "";
      if (pText) {
        for (const a of readyByLongestTag) {
          const atTag = toAt(a.tag_name);
          if (pText.includes(atTag)) {
            tagSet.add(atTag);
          }
        }
      }
    }
    return Array.from(tagSet);
  }, [groups, readyAssets, readyAssetByTag]);

  const [fissionExpanded, setFissionExpanded] = useState(false);
  const [variants, setVariants] = useState<
    Array<{
      id: string;
      name: string;
      map: Record<string, string>;
      targetLanguage: string;
      styleOverride: string;
      hookOverride: string;
      takesCount: number;
    }>
  >([]);
  const [slotCandidates, setSlotCandidates] = useState<Record<string, string[]>>({});
  const [harmonizeOutfit, setHarmonizeOutfit] = useState(true);
  const [fissionLanguages, setFissionLanguages] = useState<string[]>([]);
  const [fissionStyles, setFissionStyles] = useState<string[]>([]);
  const [customStyleNote, setCustomStyleNote] = useState("");
  const [customHookNote, setCustomHookNote] = useState("");
  const [fissionTakesCount, setFissionTakesCount] = useState<number>(1);
  const [creditBudgetTotal, setCreditBudgetTotal] = useState<string>("");
  const [takeFilter, setTakeFilter] = useState<string>("ALL");
  const [batchPanelOpen, setBatchPanelOpen] = useState(false);
  const [batchEpUids, setBatchEpUids] = useState<string[]>([]);
  const [batchLanguages, setBatchLanguages] = useState<string[]>([]);
  const [batchTakesCount, setBatchTakesCount] = useState<number>(1);
  const [batchCreditBudget, setBatchCreditBudget] = useState<string>("");
  const [matrixResult, setMatrixResult] = useState<MatrixPushResult | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [canvasMenuOpen, setCanvasMenuOpen] = useState(false);

  // Load Dreamina models & canvases on mount
  useEffect(() => {
    void studioApi
      .getDreaminaModels(false)
      .then((res) => {
        const items = res.data?.items || [];
        if (items.length > 0) setModels(items);
      })
      .catch(() => {});
    void studioApi
      .listDreaminaCanvases()
      .then((res) => {
        setCanvases(res.items || []);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!ep) return;
    setSelectedCanvasId(ep.dreamina_canvas_id || "");
    const nextModel = groups[0]?.model || activeProject?.default_model || DEFAULT_VIDEO_MODEL;
    setSelectedModel(nextModel);
    setSelectedResolution(
      pickValidResolution(
        effectiveModels,
        nextModel,
        groups[0]?.resolution || activeProject?.resolution || DEFAULT_VIDEO_RESOLUTION,
      ),
    );
  }, [ep?.ep_uid, ep?.dreamina_canvas_id, groups[0]?.model, groups[0]?.resolution, activeProject?.default_model, activeProject?.resolution, effectiveModels]);

  useEffect(() => {
    setFissionExpanded(false);
    setVariants([]);
    setSlotCandidates({});
    setMatrixResult(null);
    setTakeFilter("ALL");
  }, [ep?.ep_uid]);

  if (!activeProject || !ep || !activeEpisodeUid) {
    return (
      <div style={{ padding: 28, color: "#9AA7BD", fontSize: 13 }}>
        请先选择或新建一个创意作品。
      </div>
    );
  }

  const currentEp = ep;
  const currentProject = activeProject;

  async function handleSaveDrawSettings(nextModel = selectedModel, nextRes = selectedResolution) {
    try {
      setError(null);
      await studioApi.updateEpisodeDrawSettings(currentEp.ep_uid, {
        model: nextModel,
        resolution: nextRes,
      });
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleBindCanvas() {
    if (!selectedCanvasId.trim()) return;
    try {
      setError(null);
      setBusy("正在绑定并校验即梦画布...");
      const res = await studioApi.bindEpisodeCanvas(currentEp.ep_uid, selectedCanvasId.trim());
      setCanvasWebUrl(res.webUrl || "");
      setCanvasStatusMsg(
        `已绑定画布 ${res.canvasName || res.canvasId}（远端节点 ${res.remoteNodes.length} 个，已就绪 ${res.readyGroupUids.length}/${groups.length} 镜）`,
      );
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleVerifyCanvas() {
    try {
      setError(null);
      setBusy("正在同步校验即梦画布远端状态...");
      const res = await studioApi.verifyCanvas(currentEp.ep_uid);
      if (res.webUrl) setCanvasWebUrl(res.webUrl);
      setCanvasStatusMsg(
        res.canvasId
          ? `画布 ${res.canvasName || res.canvasId}：资产节点 ${res.assetNodeCount} · 视频节点 ${res.videoNodeCount} · 已就绪 ${res.readyGroupUids.length}/${groups.length}`
          : "当前尚未绑定画布（推送草稿或一键生成时将自动新建画布）",
      );
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleSingleRunDraw(stageOnly: boolean) {
    try {
      setError(null);
      const res = await studioApi.startDraw(currentEp.ep_uid, { stageOnly, async: true });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes(), refreshDreamina()]);
      const failed = res.results.filter((r) => !r.ok);
      if (failed.length > 0) {
        setError(
          `部分镜头推送失败：${failed.map((f) => `${f.group_uid}: ${f.error || "未知错误"}`).join(" | ")}`,
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSyncCanvasTakes() {
    try {
      setError(null);
      const res = await studioApi.syncCanvasTakes(currentEp.ep_uid, { async: true });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes(), refreshDreamina()]);
      if (res.downloadedCount > 0) {
        setCanvasStatusMsg(
          `已从即梦画布下载 ${res.downloadedCount} 条新成片到本地并设为主用 V1，可双击卡片放大预览或点击「打开位置」定位源文件。`,
        );
      } else if (res.runningCount > 0) {
        setCanvasStatusMsg(
          `画布同步完成：${res.alreadySyncedCount} 条已就绪，另有 ${res.runningCount} 条视频云端生成中，稍后再点同步即可。`,
        );
      } else if (res.alreadySyncedCount > 0) {
        setCanvasStatusMsg(`画布同步完成：本地已有 ${res.alreadySyncedCount} 条完整成片就绪。`);
      } else {
        setCanvasStatusMsg("画布同步完成：远端画布暂无已生成的视频成片（请先在即梦网页端或点击「一键生成视频」触发生成）。");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // ===== Matrix Variant Helpers =====
  function handleAddVariantRow() {
    setFissionExpanded(true);
    const idx = variants.length + 1;
    const initMap: Record<string, string> = {};
    for (const tag of detectedSourceTags) initMap[tag] = "";
    setVariants((prev) => [
      ...prev,
      {
        id: `v_${Date.now()}_${idx}`,
        name: `变体${idx}`,
        map: initMap,
        targetLanguage: fissionLanguages[0] || "",
        styleOverride: customStyleNote.trim(),
        hookOverride: customHookNote.trim(),
        takesCount: fissionTakesCount,
      },
    ]);
  }

  function addSlotCandidate(tag: string, assetUid: string) {
    if (!assetUid) return;
    setSlotCandidates((prev) => {
      const cur = prev[tag] || [];
      if (cur.includes(assetUid)) return prev;
      return { ...prev, [tag]: [...cur, assetUid] };
    });
  }

  function removeSlotCandidate(tag: string, assetUid: string) {
    setSlotCandidates((prev) => {
      const cur = prev[tag] || [];
      return { ...prev, [tag]: cur.filter((id) => id !== assetUid) };
    });
  }

  function handleAutoCrossVariants() {
    setFissionExpanded(true);
    const activeSlots = detectedSourceTags
      .map((tag) => ({ tag, uids: slotCandidates[tag] || [] }))
      .filter((s) => s.uids.length > 0);
    const styleList = [
      ...fissionStyles,
      ...(customStyleNote.trim() ? [customStyleNote.trim()] : []),
    ];
    const langList = fissionLanguages.length > 0 ? fissionLanguages : [""];
    const effStyleList = styleList.length > 0 ? styleList : [""];
    const hookVal = customHookNote.trim();

    let assetCombos: Array<Record<string, string>> = [{}];
    if (activeSlots.length > 0) {
      for (const slot of activeSlots) {
        const nextCombos: Array<Record<string, string>> = [];
        for (const base of assetCombos) {
          for (const uid of slot.uids) {
            nextCombos.push({ ...base, [slot.tag]: uid });
            if (nextCombos.length >= 12) break;
          }
          if (nextCombos.length >= 12) break;
        }
        assetCombos = nextCombos;
      }
    } else if (fissionLanguages.length === 0 && styleList.length === 0 && !hookVal) {
      // No languages/styles chosen -> auto pair from asset library
      if (detectedSourceTags.length === 0) {
        setError("当前分镜没有检测到 @资产，可直接在上方勾选【多语种】或【风格微调】，或点「手动加一版变体」做同版多抽。");
        return;
      }
      const autoMaps: Array<Record<string, string>> = [];
      for (const tag of detectedSourceTags) {
        const srcAsset = readyAssetByTag.get(tag);
        const candidates = readyAssets
          .filter((a) => toAt(a.tag_name) !== tag)
          .sort((a, b) => {
            const aSame = srcAsset && a.category === srcAsset.category ? 0 : 1;
            const bSame = srcAsset && b.category === srcAsset.category ? 0 : 1;
            return aSame - bSame;
          })
          .slice(0, 3);
        for (const cand of candidates) {
          autoMaps.push({ [tag]: cand.asset_uid });
          if (autoMaps.length >= 6) break;
        }
        if (autoMaps.length >= 6) break;
      }
      if (autoMaps.length === 0) {
        setError("资产库暂无其他替代参考图，请上传新资产或直接勾选上方多语种 / 画风变体进行交叉。");
        return;
      }
      assetCombos = autoMaps;
    }

    const built: Array<{
      id: string;
      name: string;
      map: Record<string, string>;
      targetLanguage: string;
      styleOverride: string;
      hookOverride: string;
      takesCount: number;
    }> = [];

    for (const aMap of assetCombos) {
      for (const lang of langList) {
        for (const st of effStyleList) {
          if (built.length >= 24) break;
          const nameParts: string[] = [];
          for (const [, uid] of Object.entries(aMap)) {
            const a = readyAssets.find((x) => x.asset_uid === uid);
            if (a) nameParts.push(bareTag(a.tag_name));
          }
          if (lang) nameParts.push(lang === "Bahasa Indonesia" ? "印尼语" : lang);
          if (st) nameParts.push(st.slice(0, 8));
          if (hookVal && !st) nameParts.push("新Hook");
          const label = nameParts.length > 0 ? nameParts.join("_") : `变体${built.length + 1}`;
          built.push({
            id: `v_cross_${Date.now()}_${built.length}`,
            name: label,
            map: { ...aMap },
            targetLanguage: lang,
            styleOverride: st,
            hookOverride: hookVal,
            takesCount: fissionTakesCount,
          });
        }
      }
    }
    setVariants(built);
  }

  async function handlePushMatrix(mode: "stage_only" | "run") {
    if (variants.length === 0) {
      setError("请至少添加 1 组批量变体行");
      return;
    }
    const payloadVariants: MatrixFissionVariant[] = variants.map((v) => ({
      name: v.name.trim() || "变体",
      replacements: Object.entries(v.map)
        .filter(([, toAssetUid]) => Boolean(toAssetUid))
        .map(([fromTag, toAssetUid]) => ({ fromTag, toAssetUid })),
      targetLanguage: v.targetLanguage?.trim() || undefined,
      styleOverride: v.styleOverride?.trim() || undefined,
      hookOverride: v.hookOverride?.trim() || undefined,
      takesCount: v.takesCount || 1,
      harmonizeOutfit,
    }));
    const budgetNum = Number(creditBudgetTotal);
    try {
      setError(null);
      const res = await studioApi.pushDreaminaMatrix(currentEp.ep_uid, {
        mode,
        canvasId: selectedCanvasId.trim() || undefined,
        model: selectedModel,
        resolution: selectedResolution,
        providerId: llmSnapshot?.selectedId,
        creditBudgetTotal: Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : undefined,
        variants: payloadVariants,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      setMatrixResult(res);
      if (res.webUrl) setCanvasWebUrl(res.webUrl);
      if (res.canvasId) setSelectedCanvasId(res.canvasId);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes(), refreshDreamina()]);
      if (!res.ok) {
        setError(`矩阵推送完成，有 ${res.failedNodes} 个节点失败，请查看下方状态明细`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleExportEpisodeDelivery(onlyMain = false) {
    try {
      setError(null);
      const res = await studioApi.exportEpisodeDelivery(currentEp.ep_uid, { onlyMain });
      if (res.exportedCount === 0) {
        pushToast("当前创意单暂无已落盘成片可导出，请先拉取远端成片");
        return;
      }
      pushToast(`已导出 ${res.exportedCount} 条规范命名成片至投放包目录`);
      await handleRevealLocation(res.files[0]?.absPath || res.exportDir);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleBatchPushProjectEpisodes(mode: "stage_only" | "run") {
    if (batchEpUids.length === 0) {
      setError("请先勾选至少 1 条有分镜提示词的创意单");
      return;
    }
    const budgetNum = Number(batchCreditBudget);
    try {
      setError(null);
      const res = await studioApi.batchDrawProjectEpisodes(currentProject.project_code, {
        epUids: batchEpUids,
        mode,
        model: selectedModel,
        resolution: selectedResolution,
        takesCount: batchTakesCount,
        targetLanguages: batchLanguages.length > 0 ? batchLanguages : undefined,
        creditBudgetTotal: Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : undefined,
        providerId: llmSnapshot?.selectedId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已批量推单入队任务中心（${batchEpUids.length} 条创意单）`);
        void refreshTaskCenter(false);
        return;
      }
      pushToast(`跨单批量完成：成功 ${res.succeededNodes}/${res.totalNodes} 节点`);
      await Promise.all([refreshProjectEpisodes(), refreshActiveEpisode()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleExportProjectDelivery() {
    try {
      setError(null);
      const res = await studioApi.exportProjectDelivery(currentProject.project_code, {
        epUids: batchEpUids.length > 0 ? batchEpUids : undefined,
      });
      if (res.exportedCount === 0) {
        pushToast("所选范围内暂无已落盘成片可汇总");
        return;
      }
      pushToast(`已汇总导出 ${res.exportedCount} 条全项目投放成片`);
      await handleRevealLocation(res.files[0]?.absPath || res.exportDir);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDrawExtra(groupUid: string) {
    try {
      setError(null);
      setBusy("正在通过即梦 CLI 补抽 1 条新候选取样...");
      await studioApi.drawExtraTake(groupUid);
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleApproveTake(takeUid: string) {
    try {
      setError(null);
      setBusy("正在确认高积分任务 (--approve)...");
      await studioApi.approveTake(takeUid, currentProject.credit_ceiling_per_take);
      await Promise.all([refreshActiveEpisode(), refreshDreamina()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleSetMainTake(take: StudioVideoTake) {
    try {
      setError(null);
      await studioApi.updateTake(take.take_uid, { timeline_role: "MAIN_V1", is_recommended: 1 });
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleHarvestFrame(take: StudioVideoTake) {
    try {
      setError(null);
      setBusy("正在截取高清关键帧并沉淀入全库资产...");
      const res = await studioApi.harvestFrameFromTake(take.take_uid, {
        scope: "global",
        category: "character",
      });
      await Promise.all([openProject(currentProject.project_code, false), refreshActiveEpisode()]);
      setCanvasStatusMsg(`已截取帧并沉淀为资产：${toAt(res.asset.tag_name)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Top Bar */}
      <div className="ot-page-header">
        <div>
          <div className="ot-page-title">
            4. 即梦生成与变体裂变：{ep.title || ep.episode_id}
          </div>
          <div className="ot-page-sub">
            推送即梦画布草稿或直接提交生成，支持换资产 / 多语种 / Hook 批量变体对比与交付
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className={`ot-btn ot-btn-sm${batchPanelOpen ? " ot-btn-subtle" : ""}`}
            onClick={() => {
              const nextOpen = !batchPanelOpen;
              setBatchPanelOpen(nextOpen);
              if (nextOpen && batchEpUids.length === 0) {
                setBatchEpUids(
                  projectEpisodes.filter((e) => (e.groups_count || 0) > 0).map((e) => e.ep_uid),
                );
              }
            }}
          >
            <PackageCheck size={13} /> 跨创意单批量与交付 ({projectEpisodes.length})
          </button>
        </div>
      </div>

      {batchPanelOpen && (
        <div
          style={{
            padding: "12px 24px",
            background: "var(--st-inset)",
            borderBottom: "1px solid var(--st-border)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: "#E2E8F0" }}>
              跨单批量推单 & 99_delivery 汇总交付（已勾选 {batchEpUids.length} 条）
            </span>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="ot-btn ot-btn-sm"
                onClick={() => void handleBatchPushProjectEpisodes("stage_only")}
              >
                <Send size={12} /> 批量推草稿
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                onClick={() => void handleBatchPushProjectEpisodes("run")}
              >
                <Play size={12} /> 批量提交生成 (--run)
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-subtle ot-btn-sm"
                onClick={() => void handleExportProjectDelivery()}
              >
                <FolderOpen size={12} /> 汇总全项目投放包
              </button>
            </div>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {projectEpisodes.map((pe) => {
              const hasGroups = (pe.groups_count || 0) > 0;
              const checked = batchEpUids.includes(pe.ep_uid);
              return (
                <label
                  key={pe.ep_uid}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "3px 8px",
                    borderRadius: 6,
                    fontSize: 11.5,
                    cursor: hasGroups ? "pointer" : "not-allowed",
                    opacity: hasGroups ? 1 : 0.45,
                    border: `1px solid ${checked ? "#3B82F6" : "#222D40"}`,
                    background: checked ? "rgba(37,99,235,0.16)" : "#0F1523",
                    color: "#E2E8F0",
                  }}
                  title={hasGroups ? pe.title || pe.episode_id : "该创意单尚未生成分镜提示词"}
                >
                  <input
                    type="checkbox"
                    disabled={!hasGroups}
                    checked={checked}
                    onChange={(e) =>
                      setBatchEpUids((prev) =>
                        e.target.checked ? [...prev, pe.ep_uid] : prev.filter((id) => id !== pe.ep_uid),
                      )
                    }
                  />
                  <span>
                    {pe.episode_id} · {(pe.title || "").slice(0, 14) || "未命名"} ({pe.groups_count || 0}镜)
                  </span>
                </label>
              );
            })}
          </div>

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", fontSize: 11.5, color: "#CBD5E1" }}>
            <span style={{ color: "#94A3B8" }}>批量附带多语种：</span>
            {["English", "Bahasa Indonesia", "Español", "中文"].map((lang) => {
              const on = batchLanguages.includes(lang);
              return (
                <button
                  key={lang}
                  type="button"
                  className={`ot-btn${on ? " ot-btn-primary" : ""}`}
                  style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                  onClick={() =>
                    setBatchLanguages((prev) => (on ? prev.filter((x) => x !== lang) : [...prev, lang]))
                  }
                >
                  {lang}
                </button>
              );
            })}
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              每镜抽卡：
              <select
                className="ot-input"
                style={{ height: 23, fontSize: 11 }}
                value={batchTakesCount}
                onChange={(e) => setBatchTakesCount(Number(e.target.value))}
              >
                {[1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {n} 条
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              总积分上限：
              <input
                className="ot-input"
                style={{ width: 78, height: 23, fontSize: 11 }}
                placeholder="不限"
                value={batchCreditBudget}
                onChange={(e) => setBatchCreditBudget(e.target.value)}
              />
            </label>
          </div>
        </div>
      )}

      <MediaLightboxModal item={lightboxItem} onClose={() => setLightboxItem(null)} />

      {/* Scrollable Body */}
      <div className="ot-page-body ot-studio-scroll">
        {/* SECTION 1: Sleek Single-Row Studio Generation Control Bar */}
        <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
              ① 单版推送与即梦抽卡（{groups.length} 镜）
            </div>
            {canvasStatusMsg && (
              <div style={{ fontSize: 12, color: "#34D399" }}>{canvasStatusMsg}</div>
            )}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", position: "relative" }}>
            <select
              className="ot-input"
              style={{ width: 170 }}
              value={selectedModel}
              onChange={(e) => {
                const nextModel = e.target.value;
                const nextRes = pickValidResolution(effectiveModels, nextModel, selectedResolution);
                setSelectedModel(nextModel);
                setSelectedResolution(nextRes);
                void handleSaveDrawSettings(nextModel, nextRes);
              }}
              title="生成模型"
            >
              {withSelectedModelOption(effectiveModels, selectedModel).map((m) => (
                <option key={m.model} value={m.model}>
                  {m.displayName || m.model}
                </option>
              ))}
            </select>

            <select
              className="ot-input"
              style={{ width: 124 }}
              value={normalizeResolutionKey(selectedResolution)}
              onChange={(e) => {
                setSelectedResolution(e.target.value);
                void handleSaveDrawSettings(selectedModel, e.target.value);
              }}
            >
              {getModelSupportedResolutions(effectiveModels, selectedModel).map((res) => (
                <option key={res} value={res}>
                  {formatResolutionLabel(res)}
                </option>
              ))}
            </select>

            <select
              className="ot-input"
              style={{ flex: 1, minWidth: 180 }}
              value={selectedCanvasId}
              onChange={(e) => setSelectedCanvasId(e.target.value)}
            >
              <option value="">自动新建或使用当前绑定画布...</option>
              {canvases.map((c) => (
                <option key={c.projectId} value={c.projectId}>
                  {c.name || c.projectId} ({c.projectId.slice(0, 8)})
                </option>
              ))}
            </select>

            <button
              type="button"
              className="ot-btn ot-btn-sm"
              disabled={groups.length === 0}
              onClick={() => void handleSingleRunDraw(true)}
              title="免费推送分镜草稿节点到即梦画布，不扣积分"
            >
              <Send size={12} /> 推画布草稿
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-primary ot-btn-sm"
              disabled={groups.length === 0}
              onClick={() => void handleSingleRunDraw(false)}
            >
              <Play size={12} /> 一键生成视频
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-sm"
              onClick={() => void handleSyncCanvasTakes()}
              title="将即梦画布已完成的云端成片同步下载回本地并设为主用 V1"
            >
              <RefreshCw size={12} /> 同步成片
            </button>

            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-sm"
              onClick={() => setCanvasMenuOpen((v) => !v)}
              title="画布绑定、远端校验与网页打开"
            >
              <MoreHorizontal size={14} />
            </button>

            {canvasMenuOpen && (
              <div className="ot-menu-popover">
                <button
                  type="button"
                  className="ot-menu-popover-item"
                  disabled={!selectedCanvasId}
                  onClick={() => {
                    setCanvasMenuOpen(false);
                    void handleBindCanvas();
                  }}
                >
                  绑定选中画布
                </button>
                <button
                  type="button"
                  className="ot-menu-popover-item"
                  onClick={() => {
                    setCanvasMenuOpen(false);
                    void handleVerifyCanvas();
                  }}
                >
                  校验远端节点
                </button>
                {canvasWebUrl && (
                  <a
                    href={canvasWebUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="ot-menu-popover-item"
                    style={{ textDecoration: "none", color: "#60A5FA" }}
                    onClick={() => setCanvasMenuOpen(false)}
                  >
                    <ExternalLink size={12} /> 在即梦网页端打开画布
                  </a>
                )}
              </div>
            )}
          </div>
        </div>

        {/* SECTION 2: Calm Collapsible Multi-Variant Asset Fission Matrix */}
        <div
          className="ot-panel"
          style={{
            padding: 16,
            display: "flex",
            flexDirection: "column",
            gap: 12,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              onClick={() => setFissionExpanded((v) => !v)}
              style={{
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                textAlign: "left",
                color: "inherit",
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 700, color: "#E2E8F0", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Layers size={14} color="#C084FC" /> ② 批量变体裂变工厂（换资产 / 多语种 / Hook风格 / 多抽）
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 600,
                    background: "rgba(148,163,184,0.1)",
                    color: "#CBD5E1",
                  }}
                >
                  {detectedSourceTags.length} 个可替换资产
                  {variants.length > 0 ? ` · ${variants.length} 组变体` : ""}
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 12, color: "#93C5FD" }}>
                  {fissionExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {fissionExpanded ? "收起" : "展开配置"}
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "#94A3B8", marginTop: 3 }}>
                换角色/服装自动防穿帮 · 多语种台词译配 · 前3秒Hook与影调A/B测试 · 同版多抽自动命名
              </div>
            </button>
            {fissionExpanded && (
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="ot-btn ot-btn-sm" onClick={handleAddVariantRow}>
                  <Plus size={12} /> 手动加一版
                </button>
                <button
                  type="button"
                  className="ot-btn ot-btn-subtle ot-btn-sm"
                  onClick={handleAutoCrossVariants}
                >
                  <Sparkles size={12} /> 自动交叉组合
                </button>
              </div>
            )}
          </div>

          {fissionExpanded && (
            <>
              {/* Compact Slot Candidate Picker (grouped select + picked chips) */}
              {detectedSourceTags.length > 0 ? (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 7,
                    background: "#0D1119",
                    border: "1px solid #1E283A",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 11.5, color: "#CBD5E1", fontWeight: 600 }}>
                    当前分镜真实绑定的原资产（为每个原资产添加想替换测流的候选图，再点右上角「自动交叉组合」）：
                  </div>
                  {detectedSourceTags.map((tag) => {
                    const srcAsset = readyAssetByTag.get(tag);
                    const srcThumb = srcAsset
                      ? mediaStreamUrl(srcAsset.abs_path || srcAsset.rel_path, { thumb: true })
                      : null;
                    const pickedUids = slotCandidates[tag] || [];
                    const pickedAssets = pickedUids
                      .map((uid) => readyAssets.find((a) => a.asset_uid === uid))
                      .filter((a): a is (typeof readyAssets)[number] => Boolean(a));
                    const remaining = readyAssets.filter(
                      (a) => toAt(a.tag_name) !== tag && !pickedUids.includes(a.asset_uid),
                    );
                    const sameCategoryItems = srcAsset
                      ? remaining.filter((a) => a.category === srcAsset.category)
                      : remaining.filter((a) => a.category === "character");
                    const otherCategoryItems = srcAsset
                      ? remaining.filter((a) => a.category !== srcAsset.category)
                      : remaining.filter((a) => a.category !== "character");

                    return (
                      <div
                        key={tag}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          flexWrap: "wrap",
                          padding: "6px 8px",
                          borderRadius: 6,
                          background: "#121824",
                          border: "1px solid #1E293B",
                        }}
                      >
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 185 }}>
                          {srcThumb && (
                            <img
                              src={srcThumb}
                              alt={tag}
                              loading="lazy"
                              style={{ width: 26, height: 26, objectFit: "cover", borderRadius: 4, flexShrink: 0 }}
                            />
                          )}
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: 4,
                              background: "rgba(59,130,246,0.18)",
                              color: "#93C5FD",
                              fontSize: 11.5,
                              fontWeight: 700,
                            }}
                          >
                            替换 {tag} →
                          </span>
                        </div>

                        {/* Already selected candidate chips */}
                        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", flex: 1 }}>
                          {pickedAssets.map((cand) => (
                            <span
                              key={cand.asset_uid}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 5,
                                padding: "2px 6px 2px 3px",
                                borderRadius: 5,
                                fontSize: 11,
                                border: "1px solid #A855F7",
                                background: "rgba(168,85,247,0.2)",
                                color: "#E9D5FF",
                              }}
                            >
                              <img
                                src={mediaStreamUrl(cand.abs_path || cand.rel_path, { thumb: true }) || ""}
                                alt={cand.tag_name}
                                loading="lazy"
                                style={{ width: 20, height: 20, objectFit: "cover", borderRadius: 3 }}
                              />
                              <span>{toAt(cand.tag_name)}</span>
                              <button
                                type="button"
                                onClick={() => removeSlotCandidate(tag, cand.asset_uid)}
                                style={{
                                  background: "transparent",
                                  border: "none",
                                  padding: 1,
                                  cursor: "pointer",
                                  color: "#DDD6FE",
                                  display: "inline-flex",
                                }}
                                title="移除该候选替换"
                              >
                                <X size={11} />
                              </button>
                            </span>
                          ))}

                          <select
                            className="ot-input"
                            style={{ height: 26, fontSize: 11.5, minWidth: 210, maxWidth: 290 }}
                            value=""
                            disabled={remaining.length === 0}
                            onChange={(e) => addSlotCandidate(tag, e.target.value)}
                          >
                            <option value="">
                              {remaining.length === 0
                                ? "已无可追加的候选资产"
                                : pickedAssets.length === 0
                                  ? "+ 选择要裂变替换的新资产..."
                                  : `+ 继续添加替换资产（${remaining.length} 项可选）...`}
                            </option>
                            {sameCategoryItems.length > 0 && (
                              <optgroup label="同类别优先">
                                {sameCategoryItems.map((a) => (
                                  <option key={a.asset_uid} value={a.asset_uid}>
                                    {toAt(a.tag_name)}
                                    {a.script_alias && a.script_alias !== bareTag(a.tag_name)
                                      ? ` (${a.script_alias})`
                                      : ""}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                            {otherCategoryItems.length > 0 && (
                              <optgroup label="其他类别可用图">
                                {otherCategoryItems.map((a) => (
                                  <option key={a.asset_uid} value={a.asset_uid}>
                                    {toAt(a.tag_name)} ({a.category})
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 11.5, color: "#64748B" }}>
                  当前分镜尚未绑定有效 `@资产` 标签；仍可直接配置下方多语种 / Hook风格 / 多种子批量变体。
                </div>
              )}

              {/* Dimension 2 / 3 / 4: Multi-Language + Hook/Style + Multi-Draw + Budget */}
              <div
                style={{
                  padding: 10,
                  borderRadius: 7,
                  background: "#0D1119",
                  border: "1px solid #1E283A",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", fontSize: 11.5 }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#CBD5E1", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={harmonizeOutfit}
                      onChange={(e) => setHarmonizeOutfit(e.target.checked)}
                    />
                    换装防穿帮同步（自动替换旧服装/外观词并加参考图一致性护栏）
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#CBD5E1" }}>
                    每组变体抽卡数：
                    <select
                      className="ot-input"
                      style={{ height: 24, fontSize: 11 }}
                      value={fissionTakesCount}
                      onChange={(e) => setFissionTakesCount(Number(e.target.value))}
                    >
                      {[1, 2, 3, 4].map((n) => (
                        <option key={n} value={n}>
                          Seed × {n} 条
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#CBD5E1" }}>
                    本批积分上限保护：
                    <input
                      className="ot-input"
                      style={{ width: 82, height: 24, fontSize: 11 }}
                      placeholder="不限"
                      value={creditBudgetTotal}
                      onChange={(e) => setCreditBudgetTotal(e.target.value)}
                    />
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
                  <span style={{ color: "#93C5FD", display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <Languages size={12} /> 多语种裂变（不改动画面，仅译配引号内台词）：
                  </span>
                  {["English", "Bahasa Indonesia", "Español", "ภาษาไทย", "日本語", "中文", "无对白"].map((lang) => {
                    const active = fissionLanguages.includes(lang);
                    return (
                      <button
                        key={lang}
                        type="button"
                        className={`ot-btn${active ? " ot-btn-primary" : ""}`}
                        style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                        onClick={() =>
                          setFissionLanguages((prev) =>
                            active ? prev.filter((x) => x !== lang) : [...prev, lang],
                          )
                        }
                      >
                        {lang}
                      </button>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
                  <span style={{ color: "#DDD6FE" }}>风格 A/B 微调：</span>
                  {["暗黑冷调悬疑质感", "暖金电影强情绪光线", "高饱和快节奏投流风"].map((st) => {
                    const active = fissionStyles.includes(st);
                    return (
                      <button
                        key={st}
                        type="button"
                        className={`ot-btn${active ? " ot-btn-primary" : ""}`}
                        style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                        onClick={() =>
                          setFissionStyles((prev) => (active ? prev.filter((x) => x !== st) : [...prev, st]))
                        }
                      >
                        {st}
                      </button>
                    );
                  })}
                  <input
                    className="ot-input"
                    style={{ width: 170, height: 24, fontSize: 11 }}
                    placeholder="自定义画风补充..."
                    value={customStyleNote}
                    onChange={(e) => setCustomStyleNote(e.target.value)}
                  />
                  <input
                    className="ot-input"
                    style={{ flex: 1, minWidth: 190, height: 24, fontSize: 11 }}
                    placeholder="可选：统一覆写前3秒 Hook 动作/开场词..."
                    value={customHookNote}
                    onChange={(e) => setCustomHookNote(e.target.value)}
                  />
                </div>
              </div>

              {/* Variants Matrix Table */}
              {variants.length > 0 && (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                    <thead>
                      <tr style={{ borderBottom: "1px solid #243045", color: "#94A3B8", textAlign: "left" }}>
                        <th style={{ padding: "6px 8px", width: 155 }}>变体行名称</th>
                        {detectedSourceTags.map((tag) => (
                          <th key={tag} style={{ padding: "6px 8px" }}>
                            原 {tag} 替换为
                          </th>
                        ))}
                        <th style={{ padding: "6px 8px", width: 115 }}>目标语种</th>
                        <th style={{ padding: "6px 8px", width: 155 }}>画风 / Hook 微调</th>
                        <th style={{ padding: "6px 8px", width: 72 }}>抽卡数</th>
                        <th style={{ padding: "6px 8px", width: 48 }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {variants.map((v, idx) => (
                        <tr key={v.id} style={{ borderBottom: "1px solid #1A2233" }}>
                          <td style={{ padding: "6px 8px" }}>
                            <input
                              className="ot-input"
                              style={{ width: "100%", height: 26, fontSize: 11.5 }}
                              value={v.name}
                              onChange={(e) => {
                                const val = e.target.value;
                                setVariants((prev) =>
                                  prev.map((row, i) => (i === idx ? { ...row, name: val } : row)),
                                );
                              }}
                            />
                          </td>
                          {detectedSourceTags.map((tag) => (
                            <td key={tag} style={{ padding: "6px 8px" }}>
                              <select
                                className="ot-input"
                                style={{ width: "100%", height: 26, fontSize: 11.5 }}
                                value={v.map[tag] || ""}
                                onChange={(e) => {
                                  const toUid = e.target.value;
                                  setVariants((prev) =>
                                    prev.map((row, i) =>
                                      i === idx ? { ...row, map: { ...row.map, [tag]: toUid } } : row,
                                    ),
                                  );
                                }}
                              >
                                <option value="">保持原 {tag}</option>
                                {readyAssets.map((a) => (
                                  <option key={a.asset_uid} value={a.asset_uid}>
                                    换成 {toAt(a.tag_name)} ({a.category})
                                  </option>
                                ))}
                              </select>
                            </td>
                          ))}
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              className="ot-input"
                              style={{ width: "100%", height: 26, fontSize: 11 }}
                              value={v.targetLanguage}
                              onChange={(e) => {
                                const val = e.target.value;
                                setVariants((prev) =>
                                  prev.map((row, i) => (i === idx ? { ...row, targetLanguage: val } : row)),
                                );
                              }}
                            >
                              <option value="">保持原语言</option>
                              <option value="English">English</option>
                              <option value="Bahasa Indonesia">Bahasa Indonesia</option>
                              <option value="Español">Español</option>
                              <option value="ภาษาไทย">ภาษาไทย</option>
                              <option value="日本語">日本語</option>
                              <option value="中文">中文</option>
                              <option value="无对白">无对白</option>
                            </select>
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <input
                              className="ot-input"
                              style={{ width: "100%", height: 26, fontSize: 11 }}
                              placeholder="可选画风微调..."
                              value={v.styleOverride}
                              onChange={(e) => {
                                const val = e.target.value;
                                setVariants((prev) =>
                                  prev.map((row, i) => (i === idx ? { ...row, styleOverride: val } : row)),
                                );
                              }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              className="ot-input"
                              style={{ width: "100%", height: 26, fontSize: 11 }}
                              value={v.takesCount}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setVariants((prev) =>
                                  prev.map((row, i) => (i === idx ? { ...row, takesCount: val } : row)),
                                );
                              }}
                            >
                              {[1, 2, 3, 4].map((n) => (
                                <option key={n} value={n}>
                                  {n} 条
                                </option>
                              ))}
                            </select>
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 24, padding: "0 6px", color: "#F87171" }}
                              onClick={() => setVariants((prev) => prev.filter((_, i) => i !== idx))}
                            >
                              <Trash2 size={11} />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Matrix Dual Action Buttons */}
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", paddingTop: 2 }}>
                {(() => {
                  const totalNodesEst =
                    variants.reduce((sum, v) => sum + (v.takesCount || 1), 0) * groups.length;
                  return (
                    <>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ borderColor: "#8B5CF6", color: "#DDD6FE", background: "rgba(139,92,246,0.14)" }}
                        disabled={variants.length === 0 || groups.length === 0}
                        onClick={() => void handlePushMatrix("stage_only")}
                      >
                        <Send size={13} /> 全部推入同一即梦画布（草稿不扣费 · 共 {totalNodesEst} 节点）
                      </button>
                      <button
                        type="button"
                        className="ot-btn ot-btn-primary"
                        disabled={variants.length === 0 || groups.length === 0}
                        onClick={() => void handlePushMatrix("run")}
                      >
                        <Play size={13} /> 全部直接批量生成（--run · {totalNodesEst} 节点）
                      </button>
                    </>
                  );
                })()}
              </div>
            </>
          )}

          {matrixResult && (
            <div
              style={{
                padding: 10,
                borderRadius: 7,
                background: "#0B0E14",
                border: "1px solid #243045",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                fontSize: 11.5,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <span style={{ color: matrixResult.ok ? "#34D399" : "#FBBF24", fontWeight: 700 }}>
                  矩阵推送结果：成功 {matrixResult.succeededNodes}/{matrixResult.totalNodes} 节点 · 共享上传资产 {matrixResult.uploadedAssetsCount} 项
                </span>
                {matrixResult.webUrl && (
                  <a
                    href={matrixResult.webUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "#60A5FA", display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    打开画布查看 {variants.length} 排版列 <ExternalLink size={11} />
                  </a>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {matrixResult.results.map((cell, i) => (
                  <span
                    key={`${cell.variantName}-${cell.gid}-${i}`}
                    style={{
                      padding: "2px 8px",
                      borderRadius: 5,
                      fontSize: 11,
                      background:
                        cell.status === "FAILED"
                          ? "rgba(239,68,68,0.16)"
                          : cell.status === "SUBMITTED"
                            ? "rgba(59,130,246,0.18)"
                            : "rgba(16,185,129,0.16)",
                      color:
                        cell.status === "FAILED"
                          ? "#FCA5A5"
                          : cell.status === "SUBMITTED"
                            ? "#93C5FD"
                            : "#6EE7B7",
                    }}
                    title={cell.error || cell.promptText}
                  >
                    {cell.variantName} / {cell.gid}: {cell.status}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* SECTION 3: Hero Video Gallery & Pick MAIN_V1 */}
        <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
                ③ 成片画廊与选片
              </div>
              <span style={{ fontSize: 11.5, color: "#64748B" }}>
                单击播放 · 双击全屏预览
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {ep.dreamina_canvas_id && takes.some((t) => t.status !== "COMPLETED" && t.status !== "FAILED") && (
                <span
                  style={{
                    padding: "2px 9px",
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 600,
                    background: "rgba(59,130,246,0.14)",
                    color: "#93C5FD",
                  }}
                >
                  画布自动监测中
                </span>
              )}
              {takes.some((t) => t.status === "COMPLETED" && Boolean(t.abs_path)) && (
                <span
                  style={{
                    padding: "2px 9px",
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 600,
                    background: "rgba(16,185,129,0.14)",
                    color: "#34D399",
                  }}
                >
                  {takes.filter((t) => t.status === "COMPLETED" && Boolean(t.abs_path)).length} 条成片就绪
                </span>
              )}
              {takes.some((t) => t.status === "COMPLETED" && Boolean(t.abs_path)) && (
                <>
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-sm"
                    onClick={() => {
                      const firstPath = takes.find((t) => t.status === "COMPLETED" && Boolean(t.abs_path))?.abs_path;
                      if (firstPath) void handleRevealLocation(firstPath);
                    }}
                    title="在系统文件管理器中定位成片所在目录"
                  >
                    <FolderOpen size={12} /> 打开成片目录
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-subtle ot-btn-sm"
                    onClick={() => void handleExportEpisodeDelivery(false)}
                    title="将本创意单已生成成片（含所有变体标签规范命名）一键汇总拷贝到 99_delivery 投放包目录"
                  >
                    <PackageCheck size={12} /> 汇总导出投放包
                  </button>
                </>
              )}
            </div>
          </div>

          {(() => {
            const variantLabels = Array.from(
              new Set(takes.map((t) => (t.variant_label || "").trim()).filter(Boolean)),
            );
            if (takes.length === 0) return null;
            return (
              <div className="ot-segmented" style={{ alignSelf: "flex-start" }}>
                <button
                  type="button"
                  className={`ot-segmented-item${takeFilter === "ALL" ? " is-active" : ""}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setTakeFilter("ALL")}
                >
                  全部 ({takes.length})
                </button>
                <button
                  type="button"
                  className={`ot-segmented-item${takeFilter === "MAIN_ONLY" ? " is-active" : ""}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setTakeFilter("MAIN_ONLY")}
                >
                  仅主用 V1 ({takes.filter((t) => t.timeline_role === "MAIN_V1").length})
                </button>
                {variantLabels.map((vl) => (
                  <button
                    key={vl}
                    type="button"
                    className={`ot-segmented-item${takeFilter === vl ? " is-active" : ""}`}
                    style={{ height: 24, fontSize: 11.5 }}
                    onClick={() => setTakeFilter(vl)}
                  >
                    {vl} ({takes.filter((t) => (t.variant_label || "").trim() === vl).length})
                  </button>
                ))}
              </div>
            );
          })()}

          {groups.length === 0 ? (
            <div style={{ fontSize: 12, color: "#64748B" }}>暂无分镜卡，请先到第 2~3 步生成或编辑分镜。</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {groups.map((g: StudioDrawGroup) => {
                const gTakes = takes.filter((t) => {
                  if (t.group_uid !== g.group_uid) return false;
                  if (takeFilter === "MAIN_ONLY") return t.timeline_role === "MAIN_V1";
                  if (takeFilter !== "ALL") return (t.variant_label || "").trim() === takeFilter;
                  return true;
                });
                return (
                  <div
                    key={g.group_uid}
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      background: "var(--st-inset)",
                      border: "1px solid var(--st-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 12,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontWeight: 700, color: "#93C5FD", fontFamily: "monospace" }}>
                          {g.gid}
                        </span>
                        <span style={{ fontSize: 12, color: "#34D399", fontWeight: 600 }}>{g.seconds}s</span>
                        <span style={{ fontSize: 12, color: "#94A3B8", maxWidth: 520, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {g.prompt_text}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="ot-btn ot-btn-ghost ot-btn-xs"
                        onClick={() => void handleDrawExtra(g.group_uid)}
                      >
                        <Plus size={11} /> 补抽 1 条
                      </button>
                    </div>

                    {gTakes.length === 0 ? (
                      <div style={{ fontSize: 12, color: "#64748B" }}>
                        {takeFilter === "ALL"
                          ? "尚未生成视频取样（点击上方「推画布草稿」或「一键生成视频」）"
                          : "当前筛选条件下暂无匹配成片"}
                      </div>
                    ) : (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: /^16[:/]9|^4[:/]3/.test(
                            (g.aspect || activeProject?.aspect_ratio || "").trim(),
                          )
                            ? "repeat(auto-fill, minmax(280px, 340px))"
                            : "repeat(auto-fill, minmax(205px, 240px))",
                          gap: 16,
                        }}
                      >
                        {gTakes.map((t) => (
                          <StudioVideoCard
                            key={t.take_uid}
                            take={t}
                            aspectHint={g.aspect || activeProject?.aspect_ratio}
                            isMain={t.timeline_role === "MAIN_V1"}
                            onPreviewLightbox={(takeItem, url) =>
                              setLightboxItem({
                                kind: "video",
                                url,
                                title: `${g.gid} · Take #${takeItem.take_num}${takeItem.variant_label ? ` [${takeItem.variant_label}]` : ""}`,
                                subtitle:
                                  takeItem.timeline_role === "MAIN_V1"
                                    ? "主用 V1 · 创意视频成片预览"
                                    : `创意视频成片预览 · ${takeItem.status}`,
                                revealPath: takeItem.abs_path || undefined,
                              })
                            }
                            onRevealLocation={(p) => void handleRevealLocation(p)}
                            onSetMain={(takeItem) => void handleSetMainTake(takeItem)}
                            onHarvestFrame={(takeItem) => void handleHarvestFrame(takeItem)}
                            onSyncRemote={() => void handleSyncCanvasTakes()}
                            onApprove={(takeUid) => void handleApproveTake(takeUid)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* SECTION 4: Collapsible CLI Logs */}
        <div className="ot-panel" style={{ padding: 10 }}>
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            style={{
              width: "100%",
              background: "transparent",
              border: "none",
              color: "#94A3B8",
              fontSize: 12,
              fontWeight: 600,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              cursor: "pointer",
            }}
          >
            <span>Dreamina CLI 实时遥测日志（{telemetryLogs.length} 条）</span>
            {showLogs ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {showLogs && (
            <div
              className="ot-studio-scroll"
              style={{
                marginTop: 8,
                maxHeight: 180,
                overflowY: "auto",
                padding: 8,
                borderRadius: 6,
                background: "#090C12",
                fontFamily: "monospace",
                fontSize: 11,
                color: "#CBD5E1",
                lineHeight: 1.5,
              }}
            >
              {telemetryLogs.length === 0 ? "暂无 CLI 日志" : telemetryLogs.join("\n")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
