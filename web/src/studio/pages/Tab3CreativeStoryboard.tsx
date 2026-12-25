import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookTemplate,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  FileText,
  Film,
  ImagePlus,
  Layers,
  Plus,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { isAsyncTaskResult, mediaStreamUrl, studioApi } from "../api";
import { AssetRemixModal, type AssetRemixAutoDraftRequest } from "../components/AssetRemixModal";
import { MediaLightboxModal, type MediaLightboxItem } from "../components/MediaLightboxModal";
import {
  countPromptDialogueGlosses,
  DialogueLanguageSelect,
  stripPromptDialogueGlosses,
} from "../components/DialogueLanguageSelect";
import { useStudioStore } from "../store/useStudioStore";
import type {
  CreativeBeat,
  CreativeBlueprint,
  GroupBinding,
  ParsedShot,
  RemixMode,
  RoleCastingEntry,
  StudioAsset,
  StudioAssetCategory,
  StudioDrawGroup,
} from "../types";

function isValidBinding(b: GroupBinding): boolean {
  const bare = (b.tag || b.name || "").trim().replace(/^@+/, "");
  return Boolean(bare) && bare !== "无参考" && bare !== "无";
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toAt(tag: string): string {
  const s = tag.trim();
  return s.startsWith("@") ? s : `@${s}`;
}

function bareTag(tag: string): string {
  return tag.trim().replace(/^@/, "");
}

function parseGroupSourceClip(raw?: string | null): {
  storyboard_strip_path?: string;
  start_frame_path?: string;
  start_sec?: number;
  end_sec?: number;
  transcript?: string;
} | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as {
      storyboard_strip_path?: string;
      start_frame_path?: string;
      start_sec?: number;
      end_sec?: number;
      transcript?: string;
    };
  } catch {
    return null;
  }
}

function roleTypeToAssetCategory(rt: RoleCastingEntry["role_type"]): StudioAssetCategory {
  if (rt === "scene") return "scene";
  if (rt === "product") return "product";
  if (rt === "prop" || rt === "creature") return "prop";
  return "character";
}

function isCastingEntryReady(rc: RoleCastingEntry): boolean {
  return Boolean(rc.asset_uid) || rc.match_source === "text_only";
}

type Stage3SubStep = "storyboard" | "assets" | "prompts";

interface Tab3RemixModalState {
  open: boolean;
  submitMode?: "casting_role" | "shot_staging" | "direct_remix";
  targetRoleName?: string;
  targetGid?: string;
  groupUid?: string;
  bindSlot?: "first" | "last";
  mode?: RemixMode;
  tagName?: string;
  category?: StudioAssetCategory;
  initialPrompt?: string;
  initialParentUids?: string[];
  castingRoleIdx?: number;
  castingRoleName?: string;
  autoDraftRequest?: AssetRemixAutoDraftRequest | null;
}

export function Tab3CreativeStoryboard() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    activeProject,
    activeEpisodeUid,
    episodeDetail,
    globalAssets,
    llmSnapshot,
    focusGroupGid,
    clearFocusGroupGid,
    refreshActiveEpisode,
    refreshProjectEpisodes,
    refreshCreativeTemplates,
    refreshTaskCenter,
    setActiveTab,
    setBusy,
    setError,
  } = useStudioStore();

  const ep = episodeDetail?.episode;
  const groups = episodeDetail?.groups || [];
  const blueprint = parseJsonSafe<CreativeBlueprint | null>(ep?.blueprint_json, null);

  const hasAnyPrompt = groups.some((g) => Boolean(g.prompt_text?.trim()));
  const allPromptsReady = groups.length > 0 && groups.every((g) => Boolean(g.prompt_text?.trim()));
  const defaultSubStep: Stage3SubStep =
    blueprint?.stage === "PROMPTS_READY" && allPromptsReady ? "prompts" : "storyboard";

  const [subStep, setSubStep] = useState<Stage3SubStep>(defaultSubStep);
  const [extraPromptStyle, setExtraPromptStyle] = useState("");
  const [lastCheck, setLastCheck] = useState<{ errors: string[]; warnings: string[] } | null>(null);
  const [hookDraft, setHookDraft] = useState(blueprint?.hook || "");
  const [styleDnaDraft, setStyleDnaDraft] = useState(blueprint?.style_dna || "");
  const [dialogueLanguage, setDialogueLanguage] = useState(blueprint?.dialogue_language || "中文");
  const [metaDirty, setMetaDirty] = useState(false);

  const [castingList, setCastingList] = useState<RoleCastingEntry[]>(() => blueprint?.role_casting || []);
  const [allowCrossDramaFallback, setAllowCrossDramaFallback] = useState(true);
  const [assetSearchFilter, setAssetSearchFilter] = useState("");
  const [noRefWarning, setNoRefWarning] = useState<{
    open: boolean;
    unboundRoles: string[];
    reason: string;
  } | null>(null);

  const [saveTplOpen, setSaveTplOpen] = useState(false);
  const [tplName, setTplName] = useState("");
  const [tplDesc, setTplDesc] = useState("");
  const flusherRef = useRef<Map<string, () => Promise<void>>>(new Map());

  const [remixModalState, setRemixModalState] = useState<Tab3RemixModalState>({ open: false });
  const [lightboxItem, setLightboxItem] = useState<MediaLightboxItem | null>(null);

  useEffect(() => {
    if (!ep) return;
    const bp = parseJsonSafe<CreativeBlueprint | null>(ep.blueprint_json, null);
    setHookDraft(bp?.hook || "");
    setStyleDnaDraft(bp?.style_dna || "");
    setDialogueLanguage(bp?.dialogue_language?.trim() || "中文");
    setMetaDirty(false);
    setLastCheck(null);
    setNoRefWarning(null);
    const ready =
      groups.length > 0 && groups.every((g) => Boolean(g.prompt_text?.trim())) && bp?.stage !== "STORYBOARD_DRAFT";
    setSubStep(ready ? "prompts" : "storyboard");
  }, [ep?.ep_uid]);

  useEffect(() => {
    const bp = parseJsonSafe<CreativeBlueprint | null>(ep?.blueprint_json, null);
    setCastingList(bp?.role_casting || []);
  }, [ep?.ep_uid, ep?.blueprint_json]);

  const allAssets = [
    ...globalAssets,
    ...(episodeDetail?.assets || []).filter(
      (ea) => !globalAssets.some((ga) => ga.asset_uid === ea.asset_uid),
    ),
  ];

  const totalSec = groups.reduce((acc, g) => acc + (g.seconds || 0), 0);

  if (!activeProject || !ep || !activeEpisodeUid) {
    return (
      <div style={{ padding: 28, color: "#9AA7BD", fontSize: 13 }}>
        请先选择或新建一个创意作品。
      </div>
    );
  }

  const currentEp = ep;
  const currentProject = activeProject;
  const selectedProviderId = llmSnapshot?.selectedId;

  // Compute unmatched legacy bindings still lingering on shots
  const ghostMissingBindings: Array<{ gid: string; tag: string }> = [];
  for (const g of groups) {
    const bList = parseJsonSafe<GroupBinding[]>(g.bindings_json, []).filter(isValidBinding);
    for (const b of bList) {
      const matched =
        allAssets.find((a) => a.asset_uid === b.asset_uid) ||
        allAssets.find((a) => Boolean(b.tag) && toAt(a.tag_name) === toAt(b.tag));
      if (!matched) {
        ghostMissingBindings.push({ gid: g.gid, tag: toAt(b.tag || b.name || "未知") });
      }
    }
  }

  const pendingCastingCount = castingList.filter((c) => !isCastingEntryReady(c)).length;
  const readyCastingCount = castingList.length - pendingCastingCount;
  const totalAssetIssues = pendingCastingCount + ghostMissingBindings.length;

  async function flushPendingEdits() {
    if (metaDirty && blueprint) {
      await handleSaveGlobalMeta();
    }
    const pendingFlushers = [...flusherRef.current.values()];
    for (const flush of pendingFlushers) {
      await flush();
    }
  }

  async function handleSaveGlobalMeta() {
    if (!blueprint) return;
    try {
      setError(null);
      const nextBp: CreativeBlueprint = {
        ...blueprint,
        hook: hookDraft.trim(),
        style_dna: styleDnaDraft.trim(),
        dialogue_language: dialogueLanguage.trim() || "中文",
      };
      await studioApi.updateCreativeMeta(currentEp.ep_uid, {
        blueprint_json: JSON.stringify(nextBp),
      });
      setMetaDirty(false);
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDialogueLanguageChange(nextLang: string) {
    setDialogueLanguage(nextLang);
    if (!blueprint || !currentEp?.ep_uid) return;
    try {
      const nextBp: CreativeBlueprint = {
        ...blueprint,
        dialogue_language: nextLang.trim() || "中文",
      };
      await studioApi.updateCreativeMeta(currentEp.ep_uid, {
        blueprint_json: JSON.stringify(nextBp),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleStripAllGlosses(gids?: string[]) {
    if (groups.length === 0) return;
    try {
      setError(null);
      await flushPendingEdits();
      setBusy("正在确认定稿并去除中文译注（转为即梦纯净版）...");
      await studioApi.stripCreativePromptGlosses(currentEp.ep_uid, gids ? { gids } : {});
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveCasting(nextCasting: RoleCastingEntry[]) {
    setCastingList(nextCasting);
    try {
      setError(null);
      await studioApi.saveCreativeCasting(currentEp.ep_uid, { casting: nextCasting });
      setNoRefWarning(null);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleAutoCastRoles() {
    if (groups.length === 0) return;
    try {
      setError(null);
      await flushPendingEdits();
      const res = await studioApi.autoCastCreativeRoles(currentEp.ep_uid, {
        providerId: selectedProviderId,
        allowCrossDramaFallback,
        applyToGroups: true,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      setCastingList(res.casting || []);
      setNoRefWarning(null);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleProceedToAssets() {
    try {
      setError(null);
      await flushPendingEdits();
      setSubStep("assets");
      if (castingList.length === 0 || ghostMissingBindings.length > 0) {
        await handleAutoCastRoles();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleGenerateMissingAssets(roleNames?: string[]) {
    if (groups.length === 0) return;
    try {
      setError(null);
      await flushPendingEdits();
      const res = await studioApi.generateMissingCastingAssets(currentEp.ep_uid, {
        roleNames,
        model: "seedream_5.5",
        resolution: "1.5K",
        providerId: selectedProviderId,
        engine: "auto",
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      setCastingList(res.casting || []);
      setNoRefWarning(null);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
      if (res.failedCount > 0) {
        const failedDesc = res.results
          .filter((r) => !r.ok)
          .map((r) => `${r.role_name}: ${r.error || "生图失败"}`)
          .join("；");
        setError(`部分缺失素材生成失败（成功 ${res.generatedCount} 项，失败 ${res.failedCount} 项）：${failedDesc}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDeleteDerivedAsset(idx: number, asset: StudioAsset) {
    try {
      setError(null);
      const nextCasting = castingList.map((item, i) =>
        i === idx
          ? {
              ...item,
              asset_uid: null,
              asset_tag: null,
              match_source: "unmatched" as const,
              match_reason: "已移除并删除旧派生废图，请重新选图或 AI 提词生图",
              confidence: 0,
            }
          : item,
      );
      setCastingList(nextCasting);
      await studioApi.saveCreativeCasting(currentEp.ep_uid, { casting: nextCasting });
      await studioApi.deleteAsset(asset.asset_uid);
      pushToast(`已从素材库彻底删除废图 ${toAt(asset.tag_name)}`);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCompileAllPrompts(opts?: { skipNoRefGuard?: boolean }) {
    if (groups.length === 0) return;
    const selectableAssets = allAssets.filter(
      (a) => a.category !== "video_frame" && a.category !== "audio_bgm",
    );
    const hasConfirmedTextOnly = castingList.some((c) => c.match_source === "text_only");
    if (!opts?.skipNoRefGuard && selectableAssets.length > 0 && !hasConfirmedTextOnly) {
      const totalBindings = groups.reduce(
        (acc, g) => acc + parseJsonSafe<GroupBinding[]>(g.bindings_json, []).filter(isValidBinding).length,
        0,
      );
      if (totalBindings === 0) {
        const unboundChars = castingList
          .filter((r) => !isCastingEntryReady(r))
          .map((r) => r.role_name);
        setNoRefWarning({
          open: true,
          unboundRoles: unboundChars,
          reason:
            "当前所有镜头均未绑定任何参考资产，直接生成会导致【参考绑定】输出「无参考」（全片纯文生视频，人物可能漂移）。",
        });
        return;
      }
    }
    setNoRefWarning(null);
    try {
      setError(null);
      await flushPendingEdits();
      const res = await studioApi.compileCreativePrompts(currentEp.ep_uid, {
        providerId: selectedProviderId,
        dialogueLanguage,
        extraInstruction: extraPromptStyle.trim() || undefined,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        setSubStep("prompts");
        return;
      }
      setLastCheck(res.check || null);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
      setSubStep("prompts");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleOneClickPrepareAndCompile() {
    if (groups.length === 0) return;
    try {
      setError(null);
      await flushPendingEdits();
      setBusy("⚡ 一键托管：第 1/3 步 AI 识别出镜素材并智能预选...");
      const castRes = await studioApi.autoCastCreativeRoles(currentEp.ep_uid, {
        providerId: selectedProviderId,
        allowCrossDramaFallback,
        applyToGroups: true,
      });
      const nextCasting = castRes.casting || [];
      setCastingList(nextCasting);

      if (nextCasting.some((r) => !r.asset_uid && r.match_source !== "text_only")) {
        setBusy("⚡ 一键托管：第 2/3 步 AI 提炼单图提示词并补生缺失参考图...");
        const genRes = await studioApi.generateMissingCastingAssets(currentEp.ep_uid, {
          providerId: selectedProviderId,
          engine: "auto",
        });
        setCastingList(genRes.casting || []);
      }

      setBusy("⚡ 一键托管：第 3/3 步编写《cn.34》Seedance 提示词...");
      const promptRes = await studioApi.compileCreativePrompts(currentEp.ep_uid, {
        providerId: selectedProviderId,
        dialogueLanguage,
        extraInstruction: extraPromptStyle.trim() || undefined,
      });
      setLastCheck(promptRes.check || null);
      setNoRefWarning(null);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
      setSubStep("prompts");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveTemplate() {
    if (!tplName.trim()) {
      setError("请填写爆款模板名称");
      return;
    }
    try {
      setError(null);
      setBusy(`正在保存爆款模板「${tplName.trim()}」...`);
      await studioApi.saveCreativeTemplate(currentEp.ep_uid, {
        name: tplName.trim(),
        description: tplDesc.trim() || undefined,
      });
      await refreshCreativeTemplates();
      setSaveTplOpen(false);
      setTplName("");
      setTplDesc("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleAddShot() {
    try {
      setError(null);
      setBusy("正在新增 25s 分镜卡...");
      await studioApi.addGroup(currentEp.ep_uid, {
        seconds: 25,
        video_mode: "multimodal_ref",
        prompt_text: "",
      });
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleNormalizeShotDurations(targetSec: 25 | 30) {
    const shortGroups = groups.filter((g) => (g.seconds || 0) < 25);
    if (shortGroups.length === 0) return;
    try {
      setError(null);
      setBusy(`正在将 ${shortGroups.length} 个不足 25s 的视频组统一拉长至 ${targetSec}s...`);
      for (const g of shortGroups) {
        await studioApi.updateCreativeBeat(currentEp.ep_uid, g.gid, {
          seconds: targetSec,
        });
      }
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
      if (hasAnyPrompt) {
        setSubStep("storyboard");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteShot(groupUid: string, gid: string) {
    try {
      setError(null);
      setBusy(`正在移除镜头 ${gid}...`);
      await studioApi.deleteGroup(groupUid);
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  function openGenerateCastingModal(idx: number, entry: RoleCastingEntry) {
    setRemixModalState({
      open: true,
      submitMode: "casting_role",
      targetRoleName: entry.role_name,
      mode: "t2i",
      tagName: entry.role_name,
      category: roleTypeToAssetCategory(entry.role_type),
      initialPrompt: "",
      initialParentUids: [],
      castingRoleIdx: idx,
      castingRoleName: entry.role_name,
      autoDraftRequest: {
        epUid: currentEp.ep_uid,
        targetType: "casting_role",
        roleName: entry.role_name,
        roleType: entry.role_type,
        roleDesc: entry.role_desc,
        providerId: selectedProviderId,
      },
    });
  }

  function openShotStagingModal(group: StudioDrawGroup) {
    const existingBindings = parseJsonSafe<GroupBinding[]>(group.bindings_json, []).filter(isValidBinding);
    const parentUids = existingBindings.map((b) => b.asset_uid).filter((u): u is string => Boolean(u));
    setRemixModalState({
      open: true,
      submitMode: "shot_staging",
      targetGid: group.gid,
      groupUid: group.group_uid,
      mode: parentUids.length > 0 ? "keyframe_staging" : "t2i",
      tagName: `${currentEp.episode_id}_${group.gid}_首帧站位`,
      category: "scene",
      initialPrompt: "",
      initialParentUids: parentUids,
      autoDraftRequest: {
        epUid: currentEp.ep_uid,
        targetType: "shot_staging",
        gid: group.gid,
        providerId: selectedProviderId,
      },
    });
  }

  const subStepGuideText =
    subStep === "storyboard"
      ? "第 ① 步（审剧情）：只核对/修改每镜剧情、台词语言与时长，确认后点右侧蓝色按钮去配素材"
      : subStep === "assets"
        ? "第 ② 步（定素材）：在本片唯一出镜素材清单逐项配图、AI 提词生图或确认纯文字，全部就绪后即可出词"
        : "第 ③ 步（审提示词）：核对右侧 Seedance 2.5 提示词与双语译注，确认无误后前往第 4 步生成视频";

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Top Header */}
      <div className="ot-page-header">
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span className="ot-page-title">
              3. 分镜与提示词：{ep.title || ep.episode_id}
            </span>
            <span
              style={{
                padding: "2px 9px",
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 600,
                background: allPromptsReady ? "rgba(16,185,129,0.14)" : "rgba(245,158,11,0.14)",
                color: allPromptsReady ? "#34D399" : "#FBBF24",
              }}
            >
              {groups.length} 镜 · {totalSec}s · {allPromptsReady ? "提示词就绪" : "待制备"}
            </span>
            {groups.some((g) => (g.seconds || 0) < 25) && (
              <button
                type="button"
                className="ot-btn ot-btn-amber ot-btn-xs"
                onClick={() => void handleNormalizeShotDurations(25)}
                title="将本片所有不足 25 秒的生成组一键调至 25 秒"
              >
                不足 25s → 调为 25s
              </button>
            )}
          </div>
          <div className="ot-page-sub">{subStepGuideText}</div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            onClick={() => {
              setTplName(ep.title || blueprint?.title || "");
              setSaveTplOpen((v) => !v);
            }}
          >
            <BookTemplate size={12} color="#C084FC" /> 存为模板
          </button>
          <button type="button" className="ot-btn ot-btn-ghost ot-btn-sm" onClick={() => void handleAddShot()}>
            <Plus size={12} /> 新增镜头
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary ot-btn-sm"
            disabled={!hasAnyPrompt}
            onClick={() => setActiveTab(4)}
            title={!hasAnyPrompt ? "请先完成第 ①~③ 步并生成 Seedance 提示词" : ""}
          >
            前往即梦生成 <ArrowRight size={12} />
          </button>
        </div>
      </div>

      {/* Integrated Sub-Stepper Bar */}
      <div
        style={{
          padding: "10px 24px",
          background: "rgba(12, 15, 22, 0.45)",
          borderBottom: "1px solid var(--st-border)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 12,
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div className="ot-segmented">
          <button
            type="button"
            className={`ot-segmented-item${subStep === "storyboard" ? " is-active" : ""}`}
            onClick={() => setSubStep("storyboard")}
          >
            <ClipboardCheck size={13} /> ① 审分镜剧本
          </button>
          <button
            type="button"
            className={`ot-segmented-item${subStep === "assets" ? " is-active" : ""}`}
            onClick={() => setSubStep("assets")}
          >
            <Layers size={13} /> ② 定素材与补图
            {castingList.length > 0 && (
              <span
                style={{
                  padding: "1px 6px",
                  borderRadius: 999,
                  fontSize: 10.5,
                  fontWeight: 700,
                  background: totalAssetIssues === 0 ? "rgba(16,185,129,0.18)" : "rgba(245,158,11,0.18)",
                  color: totalAssetIssues === 0 ? "#34D399" : "#FCD34D",
                }}
              >
                {totalAssetIssues === 0 ? `${readyCastingCount}/${castingList.length}` : `${totalAssetIssues}待配`}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`ot-segmented-item${subStep === "prompts" ? " is-active" : ""}`}
            onClick={() => setSubStep("prompts")}
          >
            <Sparkles size={13} /> ③ 审提示词与定稿
            {allPromptsReady && <CheckCircle2 size={12} color="#34D399" />}
          </button>
        </div>

        {/* Step-Scoped Actions */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, justifyContent: "flex-end", minWidth: 260, flexWrap: "wrap" }}>
          {subStep === "storyboard" && (
            <>
              <DialogueLanguageSelect
                compact
                label="对白语言："
                value={dialogueLanguage}
                onChange={(nextLang) => void handleDialogueLanguageChange(nextLang)}
              />
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-sm"
                disabled={groups.length === 0}
                onClick={() => void handleOneClickPrepareAndCompile()}
                title="一键托管全自动：AI 识别出镜素材 → AI 提词补齐缺失参考图 → 生成全套 Seedance 提示词"
              >
                <Zap size={12} /> 一键托管（配图+出词）
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                disabled={groups.length === 0}
                onClick={() => void handleProceedToAssets()}
              >
                下一步：配素材与补图 <ArrowRight size={12} />
              </button>
            </>
          )}

          {subStep === "assets" && (
            <>
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-sm"
                onClick={() => setSubStep("storyboard")}
              >
                <ArrowLeft size={12} /> 返回改剧本
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                disabled={groups.length === 0}
                onClick={() => void handleCompileAllPrompts()}
              >
                <Wand2 size={12} /> 生成 Seedance 提示词 <ArrowRight size={12} />
              </button>
            </>
          )}

          {subStep === "prompts" && (
            <>
              <DialogueLanguageSelect
                compact
                label="语言："
                value={dialogueLanguage}
                onChange={(nextLang) => void handleDialogueLanguageChange(nextLang)}
              />
              <input
                className="ot-input"
                style={{ height: 28, fontSize: 12, maxWidth: 240, flex: 1, minWidth: 140 }}
                placeholder="可选提示词补充风格..."
                value={extraPromptStyle}
                onChange={(e) => setExtraPromptStyle(e.target.value)}
              />
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                disabled={groups.length === 0}
                onClick={() => void handleCompileAllPrompts()}
              >
                <RefreshCw size={12} /> 重编提示词
              </button>
            </>
          )}
        </div>
      </div>

      {/* Bilingual Dialogue Review & One-Click Gloss Strip Banner */}
      {subStep === "prompts" && (() => {
        const totalGlossCount = groups.reduce(
          (acc, g) => acc + countPromptDialogueGlosses(g.prompt_text || ""),
          0,
        );
        if (totalGlossCount <= 0) return null;
        return (
          <div
            style={{
              padding: "9px 18px",
              background: "rgba(16,185,129,0.12)",
              borderBottom: "1px solid rgba(16,185,129,0.35)",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              flexShrink: 0,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#A7F3D0" }}>
              <CheckCircle2 size={15} color="#34D399" style={{ flexShrink: 0 }} />
              <span>
                当前提示词为「中文导演描述 + 双语对白审阅版」（含 <strong>{totalGlossCount}</strong> 处
                <code style={{ margin: "0 3px", color: "#E2E8F0" }}>〔译：...〕</code>
                注释，方便修改台词；送往第 4 步即梦生成时也会自动剥离译注，只留纯净目标语台词）。
              </span>
            </div>
            <button
              type="button"
              className="ot-btn"
              style={{
                height: 27,
                fontSize: 11.5,
                borderColor: "rgba(16,185,129,0.65)",
                background: "rgba(16,185,129,0.22)",
                color: "#ECFDF5",
                fontWeight: 700,
              }}
              onClick={() => void handleStripAllGlosses()}
            >
              <CheckCircle2 size={12} /> 确认定稿：一键去除译注（转为即梦纯净版）
            </button>
          </div>
        );
      })()}

      {/* No-Reference Prevention Guard Banner */}
      {noRefWarning?.open && (
        <div
          style={{
            padding: "10px 18px",
            background: "rgba(245,158,11,0.14)",
            borderBottom: "1px solid rgba(245,158,11,0.45)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#FDE68A" }}>
            <AlertTriangle size={15} color="#FBBF24" style={{ flexShrink: 0 }} />
            <span>{noRefWarning.reason}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              style={{ height: 26, fontSize: 11.5 }}
              onClick={() => {
                setNoRefWarning(null);
                setSubStep("assets");
                if (castingList.length === 0) void handleAutoCastRoles();
              }}
            >
              <Layers size={12} /> 去第 ② 步配图/生图
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11.5, borderColor: "#F59E0B", color: "#FCD34D" }}
              onClick={() => void handleCompileAllPrompts({ skipNoRefGuard: true })}
            >
              按纯文字描述继续生成提示词
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11 }}
              onClick={() => setNoRefWarning(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* cn.34 submit_check Status Banner */}
      {subStep === "prompts" && lastCheck && (
        <div
          style={{
            padding: "7px 18px",
            background:
              lastCheck.errors.length > 0
                ? "rgba(239,68,68,0.12)"
                : lastCheck.warnings.length > 0
                  ? "rgba(245,158,11,0.1)"
                  : "rgba(16,185,129,0.1)",
            borderBottom: "1px solid #1E293B",
            fontSize: 11.5,
            color:
              lastCheck.errors.length > 0
                ? "#FCA5A5"
                : lastCheck.warnings.length > 0
                  ? "#FCD34D"
                  : "#6EE7B7",
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <CheckCircle2 size={13} />
          {lastCheck.errors.length === 0 ? (
            <span>
              Seedance cn.34 规范校验通过（零客观技术错误）
              {lastCheck.warnings.length > 0 ? ` · ${lastCheck.warnings.length} 条提示` : ""}
            </span>
          ) : (
            <span>
              Seedance 规范校验提示（{lastCheck.errors.length} 项）：{lastCheck.errors.slice(0, 2).join("；")}
            </span>
          )}
        </div>
      )}

      {/* Inline Save Template Bar */}
      {saveTplOpen && (
        <div
          style={{
            padding: "10px 18px",
            background: "rgba(139,92,246,0.12)",
            borderBottom: "1px solid rgba(139,92,246,0.35)",
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 700, color: "#DDD6FE" }}>
            沉淀为可复用爆款模板：
          </span>
          <input
            className="ot-input"
            style={{ width: 220 }}
            placeholder="模板名称（如 3秒反转豪门爽点模版）"
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
          />
          <input
            className="ot-input"
            style={{ flex: 1, minWidth: 200 }}
            placeholder="可选适用说明（如 适用于 9:16 投流起量片头）"
            value={tplDesc}
            onChange={(e) => setTplDesc(e.target.value)}
          />
          <button type="button" className="ot-btn ot-btn-primary" onClick={() => void handleSaveTemplate()}>
            <Check size={12} /> 确认保存模板
          </button>
          <button type="button" className="ot-btn" onClick={() => setSaveTplOpen(false)}>
            取消
          </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="ot-page-body ot-studio-scroll">
        {/* Step ①: Global Hook / Style DNA Bar + Focused Storyboard Cards */}
        {subStep === "storyboard" && blueprint && (
          <div
            className="ot-panel"
            style={{
              padding: "10px 12px",
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "#FBBF24" }}>前3秒Hook：</span>
            <input
              className="ot-input"
              style={{ flex: 1, minWidth: 200, height: 26, fontSize: 11.5 }}
              placeholder="前3秒抓人开场钩子设计"
              value={hookDraft}
              onChange={(e) => {
                setHookDraft(e.target.value);
                setMetaDirty(true);
              }}
            />
            <span style={{ fontSize: 11.5, fontWeight: 700, color: "#93C5FD" }}>视觉画风：</span>
            <input
              className="ot-input"
              style={{ flex: 1, minWidth: 200, height: 26, fontSize: 11.5 }}
              placeholder="整体影调、质感、镜头风格"
              value={styleDnaDraft}
              onChange={(e) => {
                setStyleDnaDraft(e.target.value);
                setMetaDirty(true);
              }}
            />
            {metaDirty && (
              <button
                type="button"
                className="ot-btn ot-btn-primary"
                style={{ height: 26, fontSize: 11 }}
                onClick={() => void handleSaveGlobalMeta()}
              >
                保存全局基调
              </button>
            )}
          </div>
        )}

        {/* Step ②: Single Source of Truth Episode Assets & Missing Generation */}
        {subStep === "assets" && (
          <>
            {ghostMissingBindings.length > 0 && (
              <div
                className="ot-panel"
                style={{
                  padding: "10px 14px",
                  background: "rgba(239,68,68,0.1)",
                  borderColor: "rgba(239,68,68,0.45)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#FCA5A5" }}>
                  <AlertTriangle size={15} color="#F87171" style={{ flexShrink: 0 }} />
                  <span>
                    检测到旧分镜卡上遗留了 <strong>{ghostMissingBindings.length}</strong> 个未匹配占位（
                    {ghostMissingBindings.map((g) => `${g.gid}: ${g.tag}`).slice(0, 3).join("、")}），导致左侧提示阻塞。点右侧按钮可自动收编到下方素材清单并解锁：
                  </span>
                </div>
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => void handleAutoCastRoles()}
                >
                  <Sparkles size={12} /> AI 清洗收编并解锁阻塞
                </button>
              </div>
            )}

            <EpisodeAssetsPanel
              casting={castingList}
              groups={groups}
              allAssets={allAssets}
              allowCrossDramaFallback={allowCrossDramaFallback}
              assetSearchFilter={assetSearchFilter}
              onToggleCrossDramaFallback={setAllowCrossDramaFallback}
              onSearchFilterChange={setAssetSearchFilter}
              onAutoCast={() => void handleAutoCastRoles()}
              onGenerateMissing={(roleNames) => void handleGenerateMissingAssets(roleNames)}
              onSaveCasting={(next) => void handleSaveCasting(next)}
              onLocalCastingChange={setCastingList}
              onOpenAiDraftModal={(idx, entry) => openGenerateCastingModal(idx, entry)}
              onDeleteDerivedAsset={(idx, asset) => void handleDeleteDerivedAsset(idx, asset)}
              onPreviewImage={(item) => setLightboxItem(item)}
            />

            {groups.length > 0 && (
              <div
                className="ot-panel"
                style={{
                  padding: "11px 14px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#E2E8F0" }}>
                    各镜头实装预览（由上方清单自动同步，无需重复配图）
                  </div>
                  <span style={{ fontSize: 11, color: "#94A3B8" }}>
                    如需强化开场空间关系，可点右侧「高级：首帧站位图」（AI 将只抽取第 0 秒瞬间构图，严禁多格分镜）
                  </span>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {groups.map((g, idx) => {
                    const beat = blueprint?.beats?.find((b) => b.gid === g.gid) || blueprint?.beats?.[idx];
                    const shotTitle = beat?.title || g.gid;
                    const gBindings = parseJsonSafe<GroupBinding[]>(g.bindings_json, []).filter(isValidBinding);
                    return (
                      <div
                        key={g.group_uid}
                        style={{
                          padding: "8px 10px",
                          borderRadius: 7,
                          background: "#0D1119",
                          border: "1px solid #1E283A",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 10,
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: 5,
                              fontSize: 11.5,
                              fontWeight: 700,
                              fontFamily: "monospace",
                              background: "rgba(37,99,235,0.2)",
                              color: "#93C5FD",
                            }}
                          >
                            {g.gid}
                          </span>
                          <span style={{ fontSize: 12, fontWeight: 600, color: "#E2E8F0" }}>
                            {shotTitle} ({g.seconds}s)
                          </span>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            {gBindings.length === 0 ? (
                              <span style={{ fontSize: 11, color: "#64748B" }}>
                                暂无参考图（纯文字或未在上方绑定）
                              </span>
                            ) : (
                              gBindings.map((b, bIdx) => {
                                const matched =
                                  allAssets.find((a) => a.asset_uid === b.asset_uid) ||
                                  allAssets.find((a) => Boolean(b.tag) && toAt(a.tag_name) === toAt(b.tag));
                                const thumb = mediaStreamUrl(matched?.abs_path || matched?.rel_path || b.file, {
                                  thumb: true,
                                });
                                const fullUrl = mediaStreamUrl(matched?.abs_path || matched?.rel_path || b.file);
                                return (
                                  <span
                                    key={`${b.tag}-${bIdx}`}
                                    onDoubleClick={() => {
                                      if (!fullUrl) return;
                                      setLightboxItem({
                                        kind: "image",
                                        url: fullUrl,
                                        title: matched ? toAt(matched.tag_name) : toAt(b.tag || "参考图"),
                                        subtitle: matched?.script_alias || b.duty || undefined,
                                      });
                                    }}
                                    title={fullUrl ? "双击查看大图" : undefined}
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: 5,
                                      padding: "2px 7px 2px 3px",
                                      borderRadius: 999,
                                      fontSize: 11,
                                      cursor: fullUrl ? "zoom-in" : undefined,
                                      background: matched ? "#151D2C" : "rgba(239,68,68,0.16)",
                                      border: `1px solid ${matched ? "#2A3852" : "rgba(239,68,68,0.45)"}`,
                                      color: matched ? "#CBD5E1" : "#FCA5A5",
                                    }}
                                  >
                                    {thumb ? (
                                      <img
                                        src={thumb}
                                        alt={b.tag}
                                        style={{ width: 20, height: 20, borderRadius: "50%", objectFit: "cover" }}
                                      />
                                    ) : (
                                      <span style={{ fontSize: 9.5, color: "#F87171", paddingLeft: 4 }}>缺图</span>
                                    )}
                                    {matched ? toAt(matched.tag_name) : toAt(b.tag || "未知")}
                                  </span>
                                );
                              })
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 25, fontSize: 11, borderColor: "#3B82F6", color: "#93C5FD" }}
                          onClick={() => openShotStagingModal(g)}
                          title="基于第 0 秒起始瞬间与已绑主体，先由 AI 提炼提示词再生成本镜首帧空间站位定妆图"
                        >
                          <Wand2 size={11} /> 首帧站位图（高级）
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        {/* Step ③: Compact Confirmed Assets Read-Only Strip */}
        {subStep === "prompts" && castingList.length > 0 && (
          <div
            className="ot-panel"
            style={{
              padding: "8px 12px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
              borderColor: "#26344D",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5, color: "#CBD5E1" }}>
              <Layers size={13} color="#A78BFA" />
              <span style={{ fontWeight: 700, color: "#DDD6FE" }}>本片已定稿出镜素材：</span>
              {castingList.map((rc) => (
                <span
                  key={rc.role_name}
                  style={{
                    padding: "2px 8px",
                    borderRadius: 999,
                    fontSize: 11,
                    background: rc.asset_tag
                      ? "rgba(16,185,129,0.14)"
                      : rc.match_source === "text_only"
                        ? "rgba(56,189,248,0.14)"
                        : "rgba(245,158,11,0.14)",
                    color: rc.asset_tag ? "#6EE7B7" : rc.match_source === "text_only" ? "#7DD3FC" : "#FCD34D",
                    border: `1px solid ${
                      rc.asset_tag
                        ? "rgba(16,185,129,0.3)"
                        : rc.match_source === "text_only"
                          ? "rgba(56,189,248,0.3)"
                          : "rgba(245,158,11,0.35)"
                    }`,
                  }}
                >
                  {rc.role_name} → {rc.asset_tag ? toAt(rc.asset_tag) : rc.match_source === "text_only" ? "纯文字描述" : "待定"}
                </span>
              ))}
            </div>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 24, fontSize: 11 }}
              onClick={() => setSubStep("assets")}
            >
              去 ② 调整素材/补图
            </button>
          </div>
        )}

        {/* Empty State or Step ① / ③ Cards */}
        {groups.length === 0 ? (
          <div
            className="ot-panel"
            style={{
              padding: 36,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 10,
              color: "#9AA7BD",
            }}
          >
            <Sparkles size={26} color="#60A5FA" />
            <div style={{ fontSize: 14, fontWeight: 700, color: "#E2E8F0" }}>
              当前还没有分镜镜头
            </div>
            <div style={{ fontSize: 12 }}>
              你可以回到第 2 步让 AI 生成分镜脚本，或点击下方直接手动添加空白镜头卡。
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button type="button" className="ot-btn ot-btn-primary" onClick={() => setActiveTab(2)}>
                去第 2 步 AI 生成分镜脚本
              </button>
              <button type="button" className="ot-btn" onClick={() => void handleAddShot()}>
                + 手动空白镜头
              </button>
            </div>
          </div>
        ) : (
          (subStep === "storyboard" || subStep === "prompts") &&
          groups.map((g, idx) => {
            const beat = blueprint?.beats?.find((b) => b.gid === g.gid) || blueprint?.beats?.[idx];
            return (
              <StoryboardShotCard
                key={g.group_uid}
                epUid={currentEp.ep_uid}
                subStep={subStep}
                providerId={selectedProviderId}
                dialogueLanguage={dialogueLanguage}
                extraPromptStyle={extraPromptStyle}
                index={idx}
                group={g}
                beat={beat}
                allAssets={allAssets}
                isFocused={focusGroupGid === g.gid}
                onClearFocus={clearFocusGroupGid}
                onRegisterFlusher={(gid, fn) => {
                  if (fn) flusherRef.current.set(gid, fn);
                  else flusherRef.current.delete(gid);
                }}
                onCompiledCheck={(chk) => setLastCheck(chk)}
                onDelete={() => void handleDeleteShot(g.group_uid, g.gid)}
                onOpenStagingModal={() => openShotStagingModal(g)}
                onPreviewImage={(item) => setLightboxItem(item)}
                onSaved={async () => {
                  await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
                }}
              />
            );
          })
        )}
      </div>

      <AssetRemixModal
        open={remixModalState.open}
        projectCode={currentProject.project_code}
        episodeId={remixModalState.castingRoleName !== undefined ? null : currentEp.episode_id}
        defaultRatio={currentProject.aspect_ratio}
        assets={allAssets}
        initialMode={remixModalState.mode || "t2i"}
        initialTagName={remixModalState.tagName || ""}
        initialParentUids={remixModalState.initialParentUids}
        initialPrompt={remixModalState.initialPrompt}
        initialCategory={remixModalState.category || "character"}
        initialEngine="auto"
        bindGroupUid={remixModalState.groupUid}
        bindSlot={remixModalState.bindSlot}
        autoDraftRequest={remixModalState.autoDraftRequest}
        onSubmitViaTaskCenter={
          remixModalState.submitMode === "casting_role" && remixModalState.targetRoleName
            ? async ({ prompt, ratio, resolution, engine }) => {
                const roleName = remixModalState.targetRoleName!;
                const res = await studioApi.generateMissingCastingAssets(currentEp.ep_uid, {
                  roleNames: [roleName],
                  customPrompts: { [roleName]: prompt },
                  engine,
                  ratio,
                  resolution,
                  providerId: selectedProviderId,
                  async: true,
                });
                if (isAsyncTaskResult(res)) {
                  pushToast(`已加入任务中心：${res.task.title}`);
                  void refreshTaskCenter(false);
                } else {
                  setCastingList(res.casting || []);
                  await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
                }
              }
            : remixModalState.submitMode === "shot_staging" && remixModalState.targetGid
              ? async ({ prompt, engine }) => {
                  const res = await studioApi.generateShotMissingAsset(currentEp.ep_uid, {
                    gid: remixModalState.targetGid!,
                    kind: "staging",
                    customPrompt: prompt,
                    engine,
                    providerId: selectedProviderId,
                    async: true,
                  });
                  if (isAsyncTaskResult(res)) {
                    pushToast(`已加入任务中心：${res.task.title}`);
                    void refreshTaskCenter(false);
                  } else {
                    await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
                  }
                }
              : undefined
        }
        onClose={() => setRemixModalState({ open: false })}
        onSuccess={async (res) => {
          if (remixModalState.castingRoleName !== undefined) {
            const targetIdx = remixModalState.castingRoleIdx;
            const roleName = remixModalState.castingRoleName;
            const nextCasting = castingList.map((rc, i) =>
              (targetIdx !== undefined ? i === targetIdx : rc.role_name === roleName)
                ? {
                    ...rc,
                    asset_uid: res.asset.asset_uid,
                    asset_tag: toAt(res.asset.tag_name),
                    match_source: "manual" as const,
                    match_reason: "AI 提词新生成",
                    confidence: 100,
                  }
                : rc,
            );
            setCastingList(nextCasting);
            await studioApi.saveCreativeCasting(currentEp.ep_uid, { casting: nextCasting });
          }
          await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
        }}
      />

      <MediaLightboxModal item={lightboxItem} onClose={() => setLightboxItem(null)} />
    </div>
  );
}

function EpisodeAssetsPanel({
  casting,
  groups,
  allAssets,
  allowCrossDramaFallback,
  assetSearchFilter,
  onToggleCrossDramaFallback,
  onSearchFilterChange,
  onAutoCast,
  onGenerateMissing,
  onSaveCasting,
  onLocalCastingChange,
  onOpenAiDraftModal,
  onDeleteDerivedAsset,
  onPreviewImage,
}: {
  casting: RoleCastingEntry[];
  groups: StudioDrawGroup[];
  allAssets: StudioAsset[];
  allowCrossDramaFallback: boolean;
  assetSearchFilter: string;
  onToggleCrossDramaFallback: (v: boolean) => void;
  onSearchFilterChange: (q: string) => void;
  onAutoCast: () => void;
  onGenerateMissing: (roleNames?: string[]) => void;
  onSaveCasting: (next: RoleCastingEntry[]) => void;
  onLocalCastingChange: (next: RoleCastingEntry[]) => void;
  onOpenAiDraftModal: (idx: number, entry: RoleCastingEntry) => void;
  onDeleteDerivedAsset: (idx: number, asset: StudioAsset) => void;
  onPreviewImage: (item: MediaLightboxItem) => void;
}) {
  const selectableAssets = allAssets.filter(
    (a) => a.category !== "video_frame" && a.category !== "audio_bgm",
  );
  const readyCount = casting.filter((c) => isCastingEntryReady(c)).length;
  const needGenCount = casting.filter((c) => !c.asset_uid && c.match_source !== "text_only").length;
  const allGids = groups.map((g) => g.gid);

  const searchQ = assetSearchFilter.trim().toLowerCase();
  const groupAssetsForSelect = (currentUid: string | null) => {
    const filtered = selectableAssets.filter((a) => {
      if (a.asset_uid === currentUid) return true;
      if (!searchQ) return true;
      return (
        a.tag_name.toLowerCase().includes(searchQ) ||
        (a.script_alias || "").toLowerCase().includes(searchQ) ||
        (a.voice_profile || "").toLowerCase().includes(searchQ) ||
        a.category.toLowerCase().includes(searchQ)
      );
    });
    return [
      { label: "人物 / 模特", items: filtered.filter((a) => a.category === "character") },
      { label: "场景", items: filtered.filter((a) => a.category === "scene") },
      { label: "生物 / 动物 / 道具", items: filtered.filter((a) => a.category === "prop") },
      { label: "商品 / 核心主体", items: filtered.filter((a) => a.category === "product") },
      {
        label: "风格 / 定帧 / 其他",
        items: filtered.filter(
          (a) => a.category !== "character" && a.category !== "scene" && a.category !== "product" && a.category !== "prop",
        ),
      },
    ].filter((g) => g.items.length > 0);
  };

  function handleAddManualRole() {
    const baseName = `素材项${casting.length + 1}`;
    const existingNames = new Set(casting.map((c) => c.role_name));
    let roleName = baseName;
    let suffix = 1;
    while (existingNames.has(roleName)) {
      suffix += 1;
      roleName = `素材项${casting.length + suffix}`;
    }
    const next: RoleCastingEntry[] = [
      ...casting,
      {
        role_name: roleName,
        role_type: "character",
        gids: allGids,
        asset_uid: null,
        asset_tag: null,
        match_source: "unmatched",
        match_reason: "手动添加：请选择资产库已有图、AI 提词生图或改为纯文字描述",
      },
    ];
    onSaveCasting(next);
  }

  return (
    <div
      className="ot-panel"
      style={{
        padding: 16,
        borderColor: needGenCount > 0 ? "rgba(245,158,11,0.4)" : undefined,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Layers size={15} color="#A78BFA" />
          <span style={{ fontSize: 13.5, fontWeight: 700, color: "#F1F5F9" }}>
            本片出镜素材清单（全片唯一配图与补图中枢）
          </span>
          {casting.length > 0 ? (
            <span
              style={{
                padding: "1px 8px",
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 700,
                background: needGenCount === 0 ? "rgba(16,185,129,0.16)" : "rgba(245,158,11,0.16)",
                color: needGenCount === 0 ? "#34D399" : "#FBBF24",
              }}
            >
              已就绪 {readyCount} / {casting.length} 项
            </span>
          ) : (
            <span
              style={{
                padding: "1px 8px",
                borderRadius: 999,
                fontSize: 11,
                background: "rgba(139,92,246,0.16)",
                color: "#DDD6FE",
              }}
            >
              资产库共 {selectableAssets.length} 项可选
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 11.5,
              color: "#CBD5E1",
              cursor: "pointer",
            }}
            title="当资产库中没有与剧本角色同名的图片时，允许 AI 按性别、年龄与气质挑选现有资产代演"
          >
            <input
              type="checkbox"
              checked={allowCrossDramaFallback}
              onChange={(e) => onToggleCrossDramaFallback(e.target.checked)}
            />
            允许 AI 跨剧按气质代演
          </label>

          {selectableAssets.length > 12 && (
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <Search size={12} color="#64748B" style={{ position: "absolute", left: 7, pointerEvents: "none" }} />
              <input
                className="ot-input"
                style={{ height: 26, fontSize: 11, width: 135, paddingLeft: 23 }}
                placeholder="筛选资产下拉..."
                value={assetSearchFilter}
                onChange={(e) => onSearchFilterChange(e.target.value)}
              />
            </div>
          )}

          <button
            type="button"
            className="ot-btn"
            style={{ height: 26, fontSize: 11.5, borderColor: "#6366F1", color: "#C7D2FE" }}
            disabled={groups.length === 0}
            onClick={onAutoCast}
            title="重新阅读第 ① 步分镜识别人物/动物/场景/道具，并匹配资产库"
          >
            <Sparkles size={12} /> AI 重新识别素材
          </button>

          {needGenCount > 0 && (
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              style={{ height: 26, fontSize: 11.5 }}
              disabled={groups.length === 0}
              onClick={() => onGenerateMissing()}
              title="对当前所有「待定」未选图项目，逐项由 AI 提炼纯净单图提示词并提交任务中心生图（严禁九宫格）"
            >
              <ImagePlus size={12} /> 批量 AI 提词生图 ({needGenCount} 项)
            </button>
          )}

          <button
            type="button"
            className="ot-btn"
            style={{ height: 26, fontSize: 11.5 }}
            disabled={groups.length === 0}
            onClick={handleAddManualRole}
          >
            <Plus size={12} /> 添加素材项
          </button>
        </div>
      </div>

      {/* Empty or Populated Rows */}
      {casting.length === 0 ? (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 7,
            background: "#0D1119",
            border: "1px dashed #25324B",
            fontSize: 12,
            color: "#94A3B8",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <span>
            正在识别或尚未识别出镜主体：点击「✨ AI 重新识别素材」，系统会自动提取本片人物、动物、场景与核心道具。
          </span>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {casting.map((rc, idx) => {
            const matchedAsset =
              selectableAssets.find((a) => a.asset_uid === rc.asset_uid) ||
              (rc.asset_tag ? selectableAssets.find((a) => toAt(a.tag_name) === toAt(rc.asset_tag!)) : undefined);
            const thumbUrl = matchedAsset
              ? mediaStreamUrl(matchedAsset.abs_path || matchedAsset.rel_path, { thumb: true })
              : null;
            const isTextOnly = !matchedAsset && rc.match_source === "text_only";

            const badgeMeta =
              rc.match_source === "exact_name" && matchedAsset
                ? { text: "同名匹配", bg: "rgba(16,185,129,0.16)", color: "#34D399" }
                : rc.match_source === "ai_semantic" && matchedAsset
                  ? {
                      text: `AI 预选${rc.confidence ? ` · ${rc.confidence}%` : ""}`,
                      bg: "rgba(139,92,246,0.18)",
                      color: "#DDD6FE",
                    }
                  : matchedAsset
                    ? { text: "已选定图", bg: "rgba(59,130,246,0.18)", color: "#93C5FD" }
                    : isTextOnly
                      ? { text: "已确认 · 纯文字", bg: "rgba(56,189,248,0.14)", color: "#7DD3FC" }
                      : { text: "待定：选图/生图/纯文字", bg: "rgba(245,158,11,0.18)", color: "#FCD34D" };

            const rcPrefix = matchedAsset
              ? toAt(matchedAsset.tag_name).split(/[-_—·\s]/)[0].toLowerCase()
              : "";
            const collidingOther = rcPrefix
              ? casting.find((other, otherIdx) => {
                  if (otherIdx === idx || !other.asset_tag) return false;
                  const otherPrefix = toAt(other.asset_tag).split(/[-_—·\s]/)[0].toLowerCase();
                  if (otherPrefix !== rcPrefix) return false;
                  return other.gids.some((g) => rc.gids.includes(g));
                })
              : undefined;

            const groupedOptions = groupAssetsForSelect(rc.asset_uid);
            const dropdownValue = matchedAsset?.asset_uid || (isTextOnly ? "__text_only__" : "");

            return (
              <div
                key={`${rc.role_name}-${idx}`}
                style={{
                  padding: "8px 10px",
                  borderRadius: 7,
                  background: "#0D1119",
                  border: `1px solid ${
                    collidingOther
                      ? "rgba(245,158,11,0.55)"
                      : matchedAsset
                        ? "#233046"
                        : isTextOnly
                          ? "rgba(56,189,248,0.32)"
                          : "rgba(245,158,11,0.45)"
                  }`,
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                {/* Thumbnail (double-click to enlarge) */}
                {thumbUrl && matchedAsset ? (
                  <img
                    src={thumbUrl}
                    alt={rc.role_name}
                    loading="lazy"
                    title="双击查看大图"
                    onDoubleClick={() => {
                      const fullUrl = mediaStreamUrl(matchedAsset.abs_path || matchedAsset.rel_path);
                      if (fullUrl) {
                        onPreviewImage({
                          kind: "image",
                          url: fullUrl,
                          title: `${rc.role_name} → ${toAt(matchedAsset.tag_name)}`,
                          subtitle: rc.role_desc || rc.match_reason || undefined,
                        });
                      }
                    }}
                    style={{
                      width: 38,
                      height: 38,
                      objectFit: "cover",
                      borderRadius: 5,
                      flexShrink: 0,
                      cursor: "zoom-in",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: 38,
                      height: 38,
                      borderRadius: 5,
                      background: "#131C2B",
                      border: `1px dashed ${isTextOnly ? "#38BDF8" : "#F59E0B"}`,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 10,
                      fontWeight: 700,
                      color: isTextOnly ? "#7DD3FC" : "#FCD34D",
                      flexShrink: 0,
                    }}
                  >
                    {isTextOnly ? "纯文" : "待定"}
                  </div>
                )}

                {/* Role Name + Type + Match Badge */}
                <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 225 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <input
                      className="ot-input"
                      style={{ height: 24, fontSize: 12, fontWeight: 700, width: 104, padding: "0 6px" }}
                      value={rc.role_name}
                      onChange={(e) => {
                        const val = e.target.value;
                        onLocalCastingChange(
                          casting.map((item, i) => (i === idx ? { ...item, role_name: val } : item)),
                        );
                      }}
                      onBlur={() => onSaveCasting(casting)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      }}
                    />
                    <select
                      className="ot-input"
                      style={{ height: 24, fontSize: 11, width: 78, padding: "0 4px" }}
                      value={rc.role_type}
                      onChange={(e) => {
                        const rt = e.target.value as RoleCastingEntry["role_type"];
                        onSaveCasting(casting.map((item, i) => (i === idx ? { ...item, role_type: rt } : item)));
                      }}
                    >
                      <option value="character">人物</option>
                      <option value="creature">生物/动物</option>
                      <option value="scene">场景</option>
                      <option value="product">商品</option>
                      <option value="prop">道具</option>
                    </select>
                    <span
                      style={{
                        padding: "1px 6px",
                        borderRadius: 4,
                        fontSize: 10.5,
                        fontWeight: 700,
                        background: badgeMeta.bg,
                        color: badgeMeta.color,
                      }}
                    >
                      {badgeMeta.text}
                    </span>
                  </div>
                  {(rc.role_desc || rc.match_reason) && (
                    <div style={{ fontSize: 10.5, color: "#94A3B8", maxWidth: 340 }}>
                      {[rc.role_desc, rc.match_reason].filter(Boolean).join(" · ")}
                    </div>
                  )}
                  {collidingOther && (
                    <div style={{ fontSize: 10.5, color: "#FBBF24", maxWidth: 340 }}>
                      ⚠ 同镜与「{collidingOther.role_name}」共用同人物前缀，易撞脸且触发校验冲突，建议换资产或 AI 提词生图
                    </div>
                  )}
                </div>

                {/* Shot Presence Pills */}
                <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 10.5, color: "#64748B" }}>出场：</span>
                  {allGids.map((gid) => {
                    const active = rc.gids.includes(gid);
                    return (
                      <button
                        key={gid}
                        type="button"
                        onClick={() => {
                          const nextGids = active
                            ? rc.gids.filter((g) => g !== gid)
                            : allGids.filter((g) => g === gid || rc.gids.includes(g));
                          if (nextGids.length === 0) return;
                          onSaveCasting(
                            casting.map((item, i) => (i === idx ? { ...item, gids: nextGids } : item)),
                          );
                        }}
                        style={{
                          padding: "2px 7px",
                          borderRadius: 5,
                          fontSize: 11,
                          fontWeight: 700,
                          fontFamily: "monospace",
                          cursor: "pointer",
                          border: `1px solid ${active ? "#3B82F6" : "#243045"}`,
                          background: active ? "rgba(37,99,235,0.22)" : "#131926",
                          color: active ? "#DBEAFE" : "#64748B",
                        }}
                        title={active ? `取消绑定到 ${gid}` : `绑定到 ${gid}`}
                      >
                        {gid}
                      </button>
                    );
                  })}
                </div>

                {/* Clear 3-Way Asset Controls */}
                <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 260, justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <select
                    className="ot-input"
                    style={{ height: 26, fontSize: 11.5, flex: 1, minWidth: 165, maxWidth: 240 }}
                    value={dropdownValue}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "__text_only__") {
                        const next = casting.map((item, i) =>
                          i === idx
                            ? {
                                ...item,
                                asset_uid: null,
                                asset_tag: null,
                                match_source: "text_only" as const,
                                match_reason: "已确认纯文字描述（不绑参考图）",
                                confidence: 0,
                              }
                            : item,
                        );
                        onSaveCasting(next);
                        return;
                      }
                      const picked = selectableAssets.find((a) => a.asset_uid === val);
                      const next = casting.map((item, i) =>
                        i === idx
                          ? {
                              ...item,
                              asset_uid: picked ? picked.asset_uid : null,
                              asset_tag: picked ? toAt(picked.tag_name) : null,
                              match_source: picked ? ("manual" as const) : ("unmatched" as const),
                              match_reason: picked ? "人工选角指定" : "待配图：请选择已有图、AI 提词生图或设为纯文字",
                              confidence: picked ? 100 : 0,
                            }
                          : item,
                      );
                      onSaveCasting(next);
                    }}
                  >
                    <option value="">-- 待定（暂未选定）--</option>
                    <option value="__text_only__">📝 纯文字描述（不用图）</option>
                    {groupedOptions.map((grp) => (
                      <optgroup key={grp.label} label={grp.label}>
                        {grp.items.map((a) => (
                          <option key={a.asset_uid} value={a.asset_uid}>
                            {toAt(a.tag_name)}
                            {a.script_alias && a.script_alias !== a.tag_name.replace(/^@/, "")
                              ? ` (${a.script_alias})`
                              : ""}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>

                  <button
                    type="button"
                    className={matchedAsset ? "ot-btn" : "ot-btn ot-btn-primary"}
                    style={{
                      height: 26,
                      padding: "0 9px",
                      fontSize: 11,
                      ...(matchedAsset ? { borderColor: "#8B5CF6", color: "#DDD6FE" } : {}),
                    }}
                    onClick={() => onOpenAiDraftModal(idx, rc)}
                    title="先由 AI 提炼纯净单图生图提示词（严禁九宫格和字幕），确认或微调后提交任务中心生图并自动回绑"
                  >
                    <Wand2 size={11} /> {matchedAsset ? "AI 提词重生成" : "AI 提词生图"}
                  </button>

                  {!matchedAsset && !isTextOnly && (
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 26, padding: "0 8px", fontSize: 11, borderColor: "#0EA5E9", color: "#7DD3FC" }}
                      onClick={() => {
                        const next = casting.map((item, i) =>
                          i === idx
                            ? {
                                ...item,
                                asset_uid: null,
                                asset_tag: null,
                                match_source: "text_only" as const,
                                match_reason: "已确认纯文字描述（不绑参考图）",
                                confidence: 0,
                              }
                            : item,
                        );
                        onSaveCasting(next);
                      }}
                      title="确认该项不需要生成参考图，编写 Seedance 提示词时改用具体文字描绘外观"
                    >
                      <FileText size={11} /> 仅用文字
                    </button>
                  )}

                  {matchedAsset && matchedAsset.asset_layer === "derived" && (
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 26, padding: "0 7px", fontSize: 11, borderColor: "rgba(239,68,68,0.45)", color: "#FCA5A5" }}
                      onClick={() => onDeleteDerivedAsset(idx, matchedAsset)}
                      title={`删除此前误生的派生图片 ${toAt(matchedAsset.tag_name)} 并解除绑定`}
                    >
                      <Trash2 size={11} /> 删废图
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onSaveCasting(casting.filter((_, i) => i !== idx))}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "#64748B",
                      cursor: "pointer",
                      padding: 4,
                    }}
                    title="从清单移除此项"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StoryboardShotCard({
  epUid,
  subStep,
  providerId,
  dialogueLanguage,
  extraPromptStyle,
  index,
  group,
  beat,
  allAssets,
  isFocused,
  onClearFocus,
  onRegisterFlusher,
  onCompiledCheck,
  onDelete,
  onOpenStagingModal,
  onPreviewImage,
  onSaved,
}: {
  epUid: string;
  subStep: "storyboard" | "prompts";
  providerId?: string;
  dialogueLanguage?: string;
  extraPromptStyle?: string;
  index: number;
  group: StudioDrawGroup;
  beat?: CreativeBeat;
  allAssets: StudioAsset[];
  isFocused: boolean;
  onClearFocus: () => void;
  onRegisterFlusher: (gid: string, fn: (() => Promise<void>) | null) => void;
  onCompiledCheck: (check: { errors: string[]; warnings: string[] } | null) => void;
  onDelete: () => void;
  onOpenStagingModal: () => void;
  onPreviewImage: (item: MediaLightboxItem) => void;
  onSaved: () => Promise<void>;
}) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const { setError, refreshTaskCenter } = useStudioStore();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const parsedShots = parseJsonSafe<ParsedShot[]>(group.shots_json, []);
  const firstShot = parsedShots[0];

  const [title, setTitle] = useState(beat?.title || firstShot?.position || `镜头 ${index + 1}`);
  const [seconds, setSeconds] = useState<number>(group.seconds || 10);
  const [cameraMove, setCameraMove] = useState(beat?.camera_move || firstShot?.camera || "");
  const [visualDesc, setVisualDesc] = useState(beat?.visual_desc || firstShot?.performance || "");
  const [audioNarration, setAudioNarration] = useState(
    beat?.audio_narration || (firstShot?.lines ? firstShot.lines.join("\n") : ""),
  );
  const [promptText, setPromptText] = useState(group.prompt_text || "");
  const [bindings, setBindings] = useState<GroupBinding[]>(() =>
    parseJsonSafe<GroupBinding[]>(group.bindings_json, []).filter(isValidBinding),
  );
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const pShots = parseJsonSafe<ParsedShot[]>(group.shots_json, []);
    const s0 = pShots[0];
    setTitle(beat?.title || s0?.position || `镜头 ${index + 1}`);
    setSeconds(group.seconds || 10);
    setCameraMove(beat?.camera_move || s0?.camera || "");
    setVisualDesc(beat?.visual_desc || s0?.performance || "");
    setAudioNarration(beat?.audio_narration || (s0?.lines ? s0.lines.join("\n") : ""));
    setPromptText(group.prompt_text || "");
    setBindings(parseJsonSafe<GroupBinding[]>(group.bindings_json, []).filter(isValidBinding));
    setDirty(false);
  }, [
    group.group_uid,
    group.updated_at,
    group.prompt_text,
    group.bindings_json,
    group.seconds,
    beat?.title,
    beat?.visual_desc,
    beat?.camera_move,
    beat?.audio_narration,
  ]);

  useEffect(() => {
    if (isFocused && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
      const t = setTimeout(() => onClearFocus(), 2500);
      return () => clearTimeout(t);
    }
  }, [isFocused, onClearFocus]);

  useEffect(() => {
    if (dirty) {
      onRegisterFlusher(group.gid, () => persistBeat());
    } else {
      onRegisterFlusher(group.gid, null);
    }
    return () => onRegisterFlusher(group.gid, null);
  }, [dirty, group.gid, title, visualDesc, cameraMove, audioNarration, seconds, promptText]);

  const sourceClip = parseGroupSourceClip(group.source_clip_json);
  const sourceStripUrl = mediaStreamUrl(sourceClip?.storyboard_strip_path || sourceClip?.start_frame_path);

  async function persistBeat(patch?: {
    prompt_text?: string;
    bindings?: GroupBinding[];
    seconds?: number;
  }) {
    setSaving(true);
    try {
      setError(null);
      const nextBindings = (patch?.bindings ?? bindings).filter(isValidBinding);
      await studioApi.updateCreativeBeat(epUid, group.gid, {
        title: title.trim(),
        visual_desc: visualDesc,
        camera_move: cameraMove,
        audio_narration: audioNarration,
        seconds: patch?.seconds ?? seconds,
        video_mode: "multimodal_ref",
        prompt_text: patch?.prompt_text ?? promptText,
        bindings_json: JSON.stringify(nextBindings),
        keyframe_asset_uid: null,
        endframe_asset_uid: null,
      });
      setDirty(false);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleRecompileSingleShot() {
    try {
      setError(null);
      if (dirty) {
        await persistBeat();
      }
      const res = await studioApi.compileCreativePrompts(epUid, {
        gids: [group.gid],
        dialogueLanguage,
        providerId,
        extraInstruction: extraPromptStyle?.trim() || undefined,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${group.gid} 提示词重编`);
        void refreshTaskCenter(false);
        return;
      }
      onCompiledCheck(res.check || null);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSwapBoundAsset(bindingIdx: number, newAssetUid: string) {
    const targetAsset = allAssets.find((a) => a.asset_uid === newAssetUid);
    if (!targetAsset) return;
    const oldBinding = bindings[bindingIdx];
    const oldTag = oldBinding.tag ? toAt(oldBinding.tag) : "";
    const nextTag = toAt(targetAsset.tag_name);
    let nextPrompt = promptText;
    if (nextPrompt.trim()) {
      if (oldTag && oldTag !== nextTag) {
        const rx = new RegExp(escapeRegExp(oldTag), "g");
        nextPrompt = nextPrompt.replace(rx, nextTag);
      } else if (!nextPrompt.includes(nextTag)) {
        nextPrompt = `${nextTag} ${nextPrompt}`.trim();
      }
    }

    const nextBindings = bindings.map((b, i) =>
      i === bindingIdx
        ? {
            ...b,
            name: bareTag(targetAsset.tag_name),
            tag: nextTag,
            asset_uid: targetAsset.asset_uid,
            file: targetAsset.rel_path || targetAsset.abs_path || undefined,
            file_md5: targetAsset.file_md5,
            missing: false,
          }
        : b,
    );
    setPromptText(nextPrompt);
    setBindings(nextBindings);
    await persistBeat({ prompt_text: nextPrompt, bindings: nextBindings });
  }

  async function handleRemoveBinding(bindingIdx: number) {
    const nextBindings = bindings.filter((_, i) => i !== bindingIdx);
    setBindings(nextBindings);
    await persistBeat({ bindings: nextBindings });
  }

  const boundAssetsReadOnlyBlock = (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <span style={{ fontSize: 11, color: "#94A3B8" }}>
          本镜引用参考图（第 ② 步同步，可直接下拉微调）：
        </span>
        <button
          type="button"
          className="ot-btn"
          style={{ height: 24, padding: "0 8px", fontSize: 11, borderColor: "rgba(59,130,246,0.45)", color: "#93C5FD" }}
          onClick={onOpenStagingModal}
          title="结合第 0 秒首帧站位与人物资产，先由 AI 提炼提示词再生成本镜首帧空间站位图"
        >
          <Wand2 size={11} /> 首帧站位图（高级）
        </button>
      </div>
      {bindings.length === 0 ? (
        <div style={{ fontSize: 11, color: "#64748B" }}>
          当前无绑定参考图（如需配图请切回第 ② 步）。
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {bindings.map((b, bIdx) => {
            const matched =
              allAssets.find((a) => a.asset_uid === b.asset_uid) ||
              allAssets.find((a) => Boolean(b.tag) && toAt(a.tag_name) === toAt(b.tag));
            const thumbUrl = mediaStreamUrl(matched?.abs_path || matched?.rel_path || b.file, { thumb: true });
            return (
              <div
                key={`${b.tag}-${bIdx}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "4px 6px",
                  borderRadius: 6,
                  background: matched ? "#141B29" : "rgba(239,68,68,0.12)",
                  border: `1px solid ${matched ? "#29354D" : "rgba(239,68,68,0.45)"}`,
                }}
              >
                {thumbUrl ? (
                  <img
                    src={thumbUrl}
                    alt={b.tag}
                    loading="lazy"
                    title="双击查看大图"
                    onDoubleClick={() => {
                      const fullUrl = mediaStreamUrl(matched?.abs_path || matched?.rel_path || b.file);
                      if (fullUrl) {
                        onPreviewImage({
                          kind: "image",
                          url: fullUrl,
                          title: matched ? toAt(matched.tag_name) : toAt(b.tag || "参考图"),
                          subtitle: matched?.script_alias || b.duty || undefined,
                        });
                      }
                    }}
                    style={{
                      width: 28,
                      height: 28,
                      objectFit: "cover",
                      borderRadius: 4,
                      flexShrink: 0,
                      cursor: "zoom-in",
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 4,
                      background: "#1E293B",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 9.5,
                      color: "#F87171",
                    }}
                  >
                    缺图
                  </div>
                )}
                <select
                  className="ot-input"
                  style={{ height: 22, fontSize: 11, padding: "0 4px", minWidth: 110 }}
                  value={matched?.asset_uid || ""}
                  onChange={(e) => void handleSwapBoundAsset(bIdx, e.target.value)}
                >
                  {!matched && <option value="">未匹配 ({b.tag ? toAt(b.tag) : "@未知"})</option>}
                  {allAssets.map((a) => (
                    <option key={a.asset_uid} value={a.asset_uid}>
                      {toAt(a.tag_name)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => void handleRemoveBinding(bIdx)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#64748B",
                    cursor: "pointer",
                    padding: 2,
                  }}
                  title="移除此绑定"
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const storyboardEditorBlock = (
    <div
      style={{
        padding: 10,
        borderRadius: 8,
        background: "#0D1119",
        border: "1px solid #1E283A",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ fontSize: 11.5, fontWeight: 700, color: "#93C5FD" }}>
        分镜脚本内容（可随时审校修改）
      </div>

      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <input
          className="ot-input"
          style={{ flex: 1, minWidth: 140, height: 28, fontSize: 12 }}
          placeholder="镜头标题"
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            setDirty(true);
          }}
        />
        <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
          {[15, 25, 30].map((preset) => (
            <button
              key={preset}
              type="button"
              className={`ot-btn${seconds === preset ? " ot-btn-primary" : ""}`}
              style={{ height: 26, padding: "0 7px", fontSize: 11 }}
              onClick={() => {
                setSeconds(preset);
                void persistBeat({ seconds: preset });
              }}
            >
              {preset}s
            </button>
          ))}
          <input
            type="number"
            min={4}
            max={30}
            className="ot-input"
            style={{ width: 48, height: 26, fontSize: 11.5, textAlign: "center" }}
            value={seconds}
            onChange={(e) => {
              const v = Math.max(4, Math.min(30, Number(e.target.value) || 25));
              setSeconds(v);
              setDirty(true);
            }}
          />
        </div>
      </div>

      <input
        className="ot-input"
        style={{ height: 28, fontSize: 12 }}
        placeholder="运镜与景别（如 近景跟拍、极速推进、特写切俯拍）"
        value={cameraMove}
        onChange={(e) => {
          setCameraMove(e.target.value);
          setDirty(true);
        }}
      />

      <div>
        <div style={{ fontSize: 10.5, color: "#64748B", marginBottom: 3 }}>画面动作描述：</div>
        <textarea
          className="ot-input ot-studio-scroll"
          rows={subStep === "storyboard" ? 4 : 3}
          style={{ width: "100%", fontSize: 12, lineHeight: 1.45 }}
          placeholder="镜头内部发生了什么主体动作、构图、光线与情绪变化"
          value={visualDesc}
          onChange={(e) => {
            setVisualDesc(e.target.value);
            setDirty(true);
          }}
        />
      </div>

      <div>
        <div style={{ fontSize: 10.5, color: "#64748B", marginBottom: 3 }}>台词 / 旁白 / 音效：</div>
        <textarea
          className="ot-input ot-studio-scroll"
          rows={2}
          style={{ width: "100%", fontSize: 12, lineHeight: 1.45 }}
          placeholder="口播文案、角色对白或关键 BGM/音效卡点"
          value={audioNarration}
          onChange={(e) => {
            setAudioNarration(e.target.value);
            setDirty(true);
          }}
        />
      </div>

      {sourceStripUrl && (
        <div
          style={{
            paddingTop: 6,
            borderTop: "1px dashed #222D40",
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          <div style={{ fontSize: 10.5, color: "#A78BFA", display: "flex", alignItems: "center", gap: 4 }}>
            <Film size={11} /> 原视频参考片段
            {typeof sourceClip?.start_sec === "number" && typeof sourceClip?.end_sec === "number"
              ? ` (${sourceClip.start_sec.toFixed(1)}s-${sourceClip.end_sec.toFixed(1)}s)`
              : ""}
          </div>
          <img
            src={sourceStripUrl}
            alt="reference-strip"
            title="双击查看大图"
            onDoubleClick={() =>
              onPreviewImage({
                kind: "image",
                url: sourceStripUrl,
                title: `${group.gid} · 原视频参考片段`,
                subtitle: sourceClip?.transcript || undefined,
              })
            }
            style={{
              width: "100%",
              height: 68,
              objectFit: "cover",
              borderRadius: 5,
              background: "#05070B",
              cursor: "zoom-in",
            }}
          />
          {sourceClip?.transcript && (
            <div style={{ fontSize: 10.5, color: "#94A3B8" }}>原声：{sourceClip.transcript}</div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      ref={cardRef}
      className="ot-panel"
      style={{
        padding: 14,
        borderColor: isFocused ? "#F59E0B" : dirty ? "#3B82F6" : "#243045",
        boxShadow: isFocused ? "0 0 0 2px rgba(245,158,11,0.28)" : undefined,
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      {/* Card Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            style={{
              padding: "2px 8px",
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 800,
              background: "rgba(37,99,235,0.2)",
              color: "#93C5FD",
              fontFamily: "monospace",
            }}
          >
            {group.gid}
          </span>
          <span style={{ fontSize: 13.5, fontWeight: 700, color: "#F1F5F9" }}>
            {title || `镜头 ${index + 1}`}
          </span>
          <span
            style={{
              fontSize: 11.5,
              color: seconds < 25 ? "#FBBF24" : "#34D399",
              fontFamily: "monospace",
            }}
            title={seconds < 25 ? "单组时长低于 25 秒建议标准，可点右侧 25s/30s 拉长" : undefined}
          >
            {seconds}s{seconds < 25 ? " (<25s)" : ""}
          </span>
          {parsedShots.length > 1 && (
            <span
              style={{
                fontSize: 10.5,
                color: "#93C5FD",
                padding: "1px 6px",
                borderRadius: 4,
                background: "rgba(59,130,246,0.14)",
              }}
            >
              含 {parsedShots.length} 个子镜头
            </span>
          )}
          {!group.prompt_text?.trim() && (
            <span style={{ fontSize: 10.5, color: "#94A3B8", padding: "1px 6px", borderRadius: 4, background: "#1E293B" }}>
              分镜草稿
            </span>
          )}
          {dirty && (
            <span style={{ fontSize: 11, color: "#FBBF24" }}>· 有未保存修改</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {subStep === "prompts" && (
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11, borderColor: "#8B5CF6", color: "#DDD6FE" }}
              onClick={() => void handleRecompileSingleShot()}
              title="若你修改了左侧分镜内容，点击此按钮按最新分镜重新生成本镜 Seedance 提示词"
            >
              <RefreshCw size={11} /> 按左侧分镜重编本镜提示词
            </button>
          )}
          <button
            type="button"
            className={`ot-btn${dirty ? " ot-btn-primary" : ""}`}
            style={{ height: 26, fontSize: 11.5 }}
            disabled={saving}
            onClick={() => void persistBeat()}
          >
            <Save size={11} /> {saving ? "保存中..." : dirty ? "保存本镜修改" : "保存"}
          </button>
          {confirmDel ? (
            <>
              <button
                type="button"
                className="ot-btn ot-btn-danger"
                style={{ height: 26, fontSize: 11 }}
                onClick={onDelete}
              >
                确认删除
              </button>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 26, fontSize: 11 }}
                onClick={() => setConfirmDel(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ot-btn"
              style={{ height: 26, fontSize: 11, color: "#F87171" }}
              onClick={() => setConfirmDel(true)}
              title="移除此镜头"
            >
              <Trash2 size={11} /> 删除
            </button>
          )}
        </div>
      </div>

      {/* Step ①: Focused Full-Width Storyboard Review | Step ③: Dual Column Storyboard + Prompt */}
      {subStep === "storyboard" ? (
        storyboardEditorBlock
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(280px, 1fr) minmax(360px, 1.35fr)",
            gap: 14,
            alignItems: "start",
          }}
        >
          {storyboardEditorBlock}

          <div
            style={{
              padding: 10,
              borderRadius: 8,
              background: "#0D1119",
              border: "1px solid #1E283A",
              display: "flex",
              flexDirection: "column",
              gap: 9,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "#A78BFA" }}>
                  即梦 Seedance 2.5 提示词（cn.34 规范）
                </div>
                {promptText.trim() && (() => {
                  const cardGlossCount = countPromptDialogueGlosses(promptText);
                  const cleanedPrompt = stripPromptDialogueGlosses(promptText);
                  return (
                    <>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
                        title={
                          cardGlossCount > 0
                            ? "复制已自动去除〔译：...〕中文注释的即梦纯净版提示词"
                            : "复制完整 Seedance 提示词"
                        }
                        onClick={() => {
                          void navigator.clipboard.writeText(cleanedPrompt).then(() => {
                            setCopied(true);
                            setTimeout(() => setCopied(false), 1800);
                          });
                        }}
                      >
                        <Copy size={10} /> {copied ? "已复制纯净词" : cardGlossCount > 0 ? "复制纯净词" : "复制提示词"}
                      </button>
                      {cardGlossCount > 0 && (
                        <button
                          type="button"
                          className="ot-btn"
                          style={{
                            height: 22,
                            padding: "0 7px",
                            fontSize: 10.5,
                            borderColor: "rgba(16,185,129,0.55)",
                            background: "rgba(16,185,129,0.16)",
                            color: "#6EE7B7",
                          }}
                          title="确认定稿：清除本镜提示词中的所有〔译：...〕中文译注并保存"
                          onClick={() => {
                            void (async () => {
                              try {
                                setError(null);
                                if (dirty) await persistBeat({ prompt_text: cleanedPrompt });
                                await studioApi.stripCreativePromptGlosses(epUid, { gids: [group.gid] });
                                setPromptText(cleanedPrompt);
                                await onSaved();
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e));
                              }
                            })();
                          }}
                        >
                          去除译注 ({cardGlossCount})
                        </button>
                      )}
                    </>
                  );
                })()}
              </div>
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: 999,
                  fontSize: 10.5,
                  fontWeight: 700,
                  background: "rgba(37,99,235,0.18)",
                  color: "#93C5FD",
                }}
              >
                多图参考
              </span>
            </div>

            <textarea
              className="ot-input ot-studio-scroll"
              rows={18}
              style={{
                width: "100%",
                fontSize: 12,
                lineHeight: 1.55,
                fontFamily: "ui-monospace, Consolas, monospace",
              }}
              placeholder="尚未生成本镜提示词，可点击上方「按左侧分镜重编本镜提示词」..."
              value={promptText}
              onChange={(e) => {
                setPromptText(e.target.value);
                setDirty(true);
              }}
            />

            {boundAssetsReadOnlyBlock}
          </div>
        </div>
      )}
    </div>
  );
}
