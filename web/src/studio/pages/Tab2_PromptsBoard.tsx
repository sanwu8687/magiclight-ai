import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  BookTemplate,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Clock,
  Copy,
  Edit3,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Layers,
  Lock,
  Network,
  List,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Video,
  Wand2,
  Wrench,
  X,
} from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { AssetRemixModal } from "../components/AssetRemixModal";
import { CloneVariantModal } from "../components/CloneVariantModal";
import { TemplateLibraryModal } from "../components/TemplateLibraryModal";
import { useStudioStore } from "../store/useStudioStore";
import type {
  BatchMode,
  ContextSignal,
  CreativeBeat,
  CreativeBlueprint,
  CreativeSourceType,
  GroupBinding,
  ParsedShot,
  ProjectScriptEpisode,
  RemixMode,
  ScriptComboRecommendation,
  StudioAsset,
  StudioDrawGroup,
  VideoGenMode,
  VideoSegmentInfo,
} from "../types";
import { BatchGenerateModal } from "../components/BatchGenerateModal";
import { StatusBadge } from "../components/StatusBadge";
import {
  describeIssueRootCauseAndFix,
  diagnoseGroupIssues,
} from "../utils/issueDiagnostics";

const DEFAULT_DIRECTOR_PROMPT =
  "注重情绪表达、事件冲突和人物表演，要有电影感的运镜和视听语言设计，严格基于已绑定的本地资产白名单生成高完成度分镜与 Seedance 提示词。";

function looksLikeMultiEpisodeScript(txt: string): boolean {
  const trimmed = txt.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 800) return true;
  const explicitCount = (
    trimmed.match(/^(?:#{1,3}\s*)?(?:第\s*[0-9一二三四五六七八九十百零两]+\s*[集话回]|(?:EPISODE|EP\.?)\s*\d+)/gim) ||
    []
  ).length;
  if (explicitCount >= 2) return true;
  const epNums = new Set<string>();
  for (const m of trimmed.matchAll(/^[ \t]*(\d{1,3})\s*[-—–\.]\s*\d{1,2}(?=\s|$|[：:\u4e00-\u9fa5])/gm)) {
    epNums.add(m[1]);
  }
  return epNums.size >= 2;
}

interface EdgePath {
  d: string;
  color: string;
  dashed?: boolean;
}

interface RetimeShotItem {
  num: number;
  summary: string;
  origStart: number;
  origEnd: number;
  duration: number;
  requiredMin?: number;
}

export function Tab2PromptsBoard() {
  const {
    episodeDetail,
    projectEpisodes,
    scriptEpisodes,
    globalAssets,
    creativeCategories,
    batchRun,
    creativeBatchRun,
    busyLabel,
    llmStreamText,
    llmStreamChars,
    focusGroupGid,
    clearLlmStream,
    clearFocusGroupGid,
    openIssuesModal,
    setCreateCreativeModalOpen,
    setCreativeBatchModalOpen,
    setActiveTab,
    openEpisode,
    openProject,
    refreshActiveEpisode,
    refreshProjectEpisodes,
    refreshScriptEpisodes,
    refreshCreativeTemplates,
    refreshBatchStatus,
    setBusy,
    setError,
  } = useStudioStore();
  const [stageMode, setStageMode] = useState<"storyboard" | "prompts">("storyboard");
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const [onlyShowBlocked, setOnlyShowBlocked] = useState(false);
  const [signalsDrawerOpen, setSignalsDrawerOpen] = useState(false);
  const [highlightedGroupUid, setHighlightedGroupUid] = useState<string | null>(null);
  const [capacity, setCapacity] = useState<15 | 30>(30);
  const [showImport, setShowImport] = useState(false);
  const [rawDraft, setRawDraft] = useState("");
  const [storyboardDraft, setStoryboardDraft] = useState("");
  const [showDirectorPrompt, setShowDirectorPrompt] = useState(true);
  const [directorPrompt, setDirectorPrompt] = useState(DEFAULT_DIRECTOR_PROMPT);
  const [editingGroup, setEditingGroup] = useState<StudioDrawGroup | null>(null);
  const [editPromptText, setEditPromptText] = useState("");
  const [editSeconds, setEditSeconds] = useState(15);
  const [editInlineNotice, setEditInlineNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [retimingGroup, setRetimingGroup] = useState<StudioDrawGroup | null>(null);
  const [retimeShots, setRetimeShots] = useState<RetimeShotItem[]>([]);
  const [batchModalOpen, setBatchModalOpen] = useState(false);
  const [batchInitialMode, setBatchInitialMode] = useState<BatchMode>("pipeline");
  const [batchPreselectedUids, setBatchPreselectedUids] = useState<string[] | undefined>(undefined);
  const [batchInitialSkipExisting, setBatchInitialSkipExisting] = useState(true);
  const [batchPanelCollapsed, setBatchPanelCollapsed] = useState(false);
  const [batchPanelDismissed, setBatchPanelDismissed] = useState(false);
  const [creativeBrief, setCreativeBrief] = useState("");
  const [creativeCategoryId, setCreativeCategoryId] = useState("drama_promo");
  const [creativeSourceType, setCreativeSourceType] = useState<CreativeSourceType>("MANUAL_BRIEF");
  const [creativeTotalSec, setCreativeTotalSec] = useState(35);
  const [creativeBeatSec, setCreativeBeatSec] = useState<5 | 10 | 15>(15);
  const [selectedCreativeAssetUids, setSelectedCreativeAssetUids] = useState<string[]>([]);
  const [creativePlannerOpen, setCreativePlannerOpen] = useState(true);
  const [refVideoPath, setRefVideoPath] = useState("");
  const [remixLevel, setRemixLevel] = useState<"light" | "medium" | "deep">("light");
  const [slotMapping, setSlotMapping] = useState<Record<string, string>>({});
  const [remixCustomNote, setRemixCustomNote] = useState("");
  const [scriptSourceInput, setScriptSourceInput] = useState("");
  const [selectedScriptEpNums, setSelectedScriptEpNums] = useState<number[]>([]);
  const [activeComboStrategy, setActiveComboStrategy] = useState("");
  const [comboRecommendations, setComboRecommendations] = useState<ScriptComboRecommendation[]>([]);
  const [comboFocusNote, setComboFocusNote] = useState("");
  const [previewScriptEpNum, setPreviewScriptEpNum] = useState<number | null>(null);
  const [showRawScriptPaste, setShowRawScriptPaste] = useState(false);
  const [rawFullScriptInput, setRawFullScriptInput] = useState("");
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [showCloneModal, setShowCloneModal] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [saveTemplateName, setSaveTemplateName] = useState("");
  const [saveTemplateDesc, setSaveTemplateDesc] = useState("");
  const [remixTarget, setRemixTarget] = useState<{
    group: StudioDrawGroup;
    slot: "first" | "last";
    prompt: string;
    parents: string[];
    mode: RemixMode;
    tagName: string;
  } | null>(null);

  const canvasRef = useRef<HTMLDivElement>(null);
  const streamBoxRef = useRef<HTMLPreElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const assetRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const shotRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const unitRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [edges, setEdges] = useState<EdgePath[]>([]);

  useEffect(() => {
    if (episodeDetail) {
      setCapacity(episodeDetail.episode.capacity_override || episodeDetail.project.default_capacity);
      setRawDraft(episodeDetail.draft_text);
      setStoryboardDraft(episodeDetail.storyboard_text || "");
      const storageKey = `opentake_studio_director_prompt_${episodeDetail.project.project_code}`;
      const saved = window.localStorage.getItem(storageKey);
      setDirectorPrompt(saved !== null ? saved : DEFAULT_DIRECTOR_PROMPT);
    }
  }, [
    episodeDetail?.episode.ep_uid,
    episodeDetail?.project.project_code,
    episodeDetail?.draft_text,
    episodeDetail?.storyboard_text,
  ]);

  useEffect(() => {
    if (!episodeDetail) return;
    const isCreativeEp =
      episodeDetail.project.workspace_mode === "creative" ||
      (Boolean(episodeDetail.episode.source_type) && episodeDetail.episode.source_type !== "DRAMA_EPISODE");
    if (isCreativeEp) {
      setStageMode("prompts");
      setViewMode("list");
      setCreativeCategoryId(
        episodeDetail.episode.category_id || episodeDetail.project.default_category || "drama_promo",
      );
      const srcType: CreativeSourceType =
        episodeDetail.episode.source_type && episodeDetail.episode.source_type !== "DRAMA_EPISODE"
          ? episodeDetail.episode.source_type
          : "MANUAL_BRIEF";
      setCreativeSourceType(srcType);
      let parsedBp: CreativeBlueprint | null = null;
      try {
        parsedBp = episodeDetail.episode.blueprint_json
          ? (JSON.parse(episodeDetail.episode.blueprint_json) as CreativeBlueprint)
          : null;
      } catch {
        parsedBp = null;
      }
      setCreativeBrief(parsedBp?.brief_text || episodeDetail.script_text || "");
      setRefVideoPath(
        episodeDetail.episode.source_video_path || parsedBp?.analysis_meta?.video_path || "",
      );
      setScriptSourceInput(parsedBp?.script_source_text || parsedBp?.brief_text || episodeDetail.script_text || "");
      const initSelEps = parsedBp?.selected_episode_nums || [];
      setSelectedScriptEpNums(initSelEps);
      setActiveComboStrategy(parsedBp?.combo_strategy || "");
      setComboRecommendations([]);
      setPreviewScriptEpNum(initSelEps[0] ?? null);
      setShowRawScriptPaste(false);
      setRawFullScriptInput("");
      void refreshScriptEpisodes(episodeDetail.project.project_code);
      setSlotMapping({});
      setSaveTemplateName(episodeDetail.episode.title || episodeDetail.episode.episode_id);
      setSaveTemplateDesc("");
      setSaveTemplateOpen(false);
      setCreativeTotalSec(parsedBp?.target_total_seconds || 35);
      const catCfg = creativeCategories.find(
        (c) => c.id === (episodeDetail.episode.category_id || episodeDetail.project.default_category),
      );
      const defBeat = catCfg?.default_shot_seconds;
      setCreativeBeatSec(defBeat === 5 || defBeat === 10 || defBeat === 15 ? defBeat : 15);
      setCreativePlannerOpen(
        episodeDetail.groups.length === 0 || srcType === "VIDEO_REMIX" || srcType === "SCRIPT_EXTEND",
      );
    } else {
      setStageMode(episodeDetail.groups.length === 0 && !episodeDetail.draft_text.trim() ? "storyboard" : "prompts");
    }
    setOnlyShowBlocked(false);
    setSignalsDrawerOpen(false);
  }, [episodeDetail?.episode.ep_uid]);

  useEffect(() => {
    if (!focusGroupGid || !episodeDetail) return;
    const target = episodeDetail.groups.find((g) => g.gid === focusGroupGid);
    if (!target) {
      clearFocusGroupGid();
      return;
    }
    setStageMode("prompts");
    setOnlyShowBlocked(false);
    let highlightTimer: ReturnType<typeof setTimeout> | null = null;
    const scrollTimer = setTimeout(() => {
      const el = unitRefs.current[target.group_uid];
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      setHighlightedGroupUid(target.group_uid);
      clearFocusGroupGid();
      highlightTimer = setTimeout(() => {
        setHighlightedGroupUid((cur) => (cur === target.group_uid ? null : cur));
      }, 2400);
    }, 80);
    return () => {
      clearTimeout(scrollTimer);
      if (highlightTimer) clearTimeout(highlightTimer);
    };
  }, [focusGroupGid, episodeDetail, clearFocusGroupGid]);

  useEffect(() => {
    if (streamBoxRef.current) {
      streamBoxRef.current.scrollTop = streamBoxRef.current.scrollHeight;
    }
  }, [llmStreamText]);

  const groups = episodeDetail?.groups || [];
  const assets = episodeDetail?.assets || [];
  const blockedGroups = groups.filter((g) => g.status === "BLOCKED");
  const visibleGroups =
    onlyShowBlocked && blockedGroups.length > 0 ? blockedGroups : groups;

  // Compute SVG Bezier connectors between Asset -> Shot -> DrawUnit
  useLayoutEffect(() => {
    if (viewMode !== "graph") return;
    const container = canvasRef.current;
    if (!container) return;

    const computeEdges = () => {
      const cRect = container.getBoundingClientRect();
      const next: EdgePath[] = [];

      const connect = (fromEl: HTMLElement | null, toEl: HTMLElement | null, color: string, dashed = false) => {
        if (!fromEl || !toEl) return;
        const a = fromEl.getBoundingClientRect();
        const b = toEl.getBoundingClientRect();
        const x1 = a.right - cRect.left;
        const y1 = a.top + a.height / 2 - cRect.top;
        const x2 = b.left - cRect.left;
        const y2 = b.top + b.height / 2 - cRect.top;
        const cx = (x1 + x2) / 2;
        next.push({
          d: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
          color,
          dashed,
        });
      };

      for (const g of visibleGroups) {
        let bindings: GroupBinding[] = [];
        let shots: ParsedShot[] = [];
        try {
          bindings = JSON.parse(g.bindings_json) as GroupBinding[];
        } catch {
          bindings = [];
        }
        try {
          shots = JSON.parse(g.shots_json) as ParsedShot[];
        } catch {
          shots = [];
        }

        const isDirty = g.status === "DIRTY";
        const isBlocked = g.status === "BLOCKED";
        const edgeColor = isBlocked
          ? "rgba(239, 68, 68, 0.55)"
          : isDirty
            ? "rgba(245, 158, 11, 0.72)"
            : g.human_locked === 1 || g.status === "SYNCED"
              ? "rgba(16, 185, 129, 0.52)"
              : "rgba(148, 163, 184, 0.38)";

        const unitEl = unitRefs.current[g.group_uid] || null;
        if (shots.length > 0) {
          for (const sh of shots) {
            const shotKey = `${g.group_uid}_${sh.num}`;
            const shotEl = shotRefs.current[shotKey] || null;
            connect(shotEl, unitEl, edgeColor, isDirty);
            for (const b of bindings) {
              const assetEl = assetRefs.current[b.tag] || null;
              if (sh.performance.includes(b.tag) || sh.position.includes(b.tag) || sh.num === 1) {
                connect(assetEl, shotEl, "rgba(148, 163, 184, 0.25)", false);
              }
            }
          }
        } else {
          for (const b of bindings) {
            connect(assetRefs.current[b.tag] || null, unitEl, edgeColor, isDirty);
          }
        }
      }
      setEdges(next);
    };

    const raf = requestAnimationFrame(computeEdges);
    window.addEventListener("resize", computeEdges);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", computeEdges);
    };
  }, [viewMode, visibleGroups, assets]);

  if (!episodeDetail) {
    return <div style={{ padding: 36, color: "#9AA7BD" }}>请先选择一集。</div>;
  }

  const { episode, project } = episodeDetail;
  const isCreativeItem =
    project.workspace_mode === "creative" ||
    (Boolean(episode.source_type) && episode.source_type !== "DRAMA_EPISODE");
  let activeBlueprint: CreativeBlueprint | null = null;
  try {
    activeBlueprint = episode.blueprint_json
      ? (JSON.parse(episode.blueprint_json) as CreativeBlueprint)
      : null;
  } catch {
    activeBlueprint = null;
  }
  const activeCategoryCfg = creativeCategories.find(
    (c) => c.id === (creativeCategoryId || episode.category_id || project.default_category),
  );
  const usableAssetsMap = new Map<string, StudioAsset>();
  for (const a of [...globalAssets, ...assets]) {
    if (a.status === "READY" && a.abs_path && a.category !== "audio_bgm") {
      usableAssetsMap.set(a.asset_uid, a);
    }
  }
  const allUsableAssets = [...usableAssetsMap.values()];
  const dirtyGroups = groups.filter((g) => g.status === "DIRTY");
  const blockedProjectEpCount = projectEpisodes.filter((e) => (e.blocked_groups_count || 0) > 0).length;

  const episodeErrorItems: Array<{
    key: string;
    groupUid: string;
    gid: string | null;
    msg: string;
  }> = [];
  const seenErrKeys = new Set<string>();
  for (const g of groups) {
    let sigs: ContextSignal[] = [];
    try {
      sigs = JSON.parse(g.signals_json || "[]") as ContextSignal[];
    } catch {
      sigs = [];
    }
    const errs = sigs.filter((s) => s.level === "error");
    if (errs.length === 0 && g.status === "BLOCKED" && g.dirty_reason) {
      errs.push({ code: "ERR_BLOCKED", level: "error", group: g.gid, msg: g.dirty_reason });
    }
    for (const s of errs) {
      const gidLabel = s.group || null;
      const dedupe = `${gidLabel ?? ""}|${s.msg}`;
      if (seenErrKeys.has(dedupe)) continue;
      seenErrKeys.add(dedupe);
      episodeErrorItems.push({
        key: `${g.group_uid}_${episodeErrorItems.length}`,
        groupUid: g.group_uid,
        gid: gidLabel,
        msg: s.msg,
      });
    }
  }
  const totalLocked = groups.filter((g) => g.human_locked === 1).length;
  const assetUrlMap = new Map(assets.map((a) => [a.tag_name, a.abs_path]));

  function scrollToGroupCard(groupUid: string) {
    setStageMode("prompts");
    setOnlyShowBlocked(false);
    setTimeout(() => {
      const el = unitRefs.current[groupUid];
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      setHighlightedGroupUid(groupUid);
      setTimeout(() => {
        setHighlightedGroupUid((cur) => (cur === groupUid ? null : cur));
      }, 2400);
    }, 60);
  }

  async function runBusy(label: string, fn: () => Promise<unknown>) {
    try {
      clearLlmStream();
      setError(null);
      setBusy(label);
      await fn();
      await refreshActiveEpisode();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      clearLlmStream();
      setBusy(null);
    }
  }

  function handleImportStoryboardFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || "");
      setStoryboardDraft(content);
      void runBusy(`导入分镜脚本 ${file.name}...`, () =>
        studioApi.saveEpisodeStoryboard(episode.ep_uid, content),
      );
    };
    reader.readAsText(file, "utf-8");
  }

  function openEditModal(g: StudioDrawGroup) {
    setEditingGroup(g);
    setEditPromptText(g.prompt_text);
    setEditSeconds(g.seconds);
    setEditInlineNotice(null);
    setEditSaving(false);
  }

  function focusEditTextareaLine(startOffset: number, endOffset: number) {
    const el = editTextareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(startOffset, endOffset);
    const lineNum = editPromptText.slice(0, startOffset).split("\n").length;
    el.scrollTop = Math.max(0, (lineNum - 4) * 20);
  }

  async function handleSaveEditModal() {
    if (!editingGroup || editSaving) return;
    setEditSaving(true);
    setEditInlineNotice(null);
    try {
      const updated = await studioApi.updateGroup(editingGroup.group_uid, {
        prompt_text: editPromptText,
        seconds: editSeconds,
      });
      await refreshActiveEpisode();
      if (updated.status !== "BLOCKED") {
        setEditingGroup(null);
      } else {
        setEditingGroup(updated);
        setEditPromptText(updated.prompt_text);
        setEditSeconds(updated.seconds);
        setEditInlineNotice({
          kind: "err",
          text: `已保存并重检，但仍存在阻塞报错：${updated.dirty_reason || "请查看左侧诊断列表"}`,
        });
      }
    } catch (e) {
      setEditInlineNotice({
        kind: "err",
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setEditSaving(false);
    }
  }

  function openRetimeModal(g: StudioDrawGroup) {
    let parsedShots: ParsedShot[] = [];
    try {
      parsedShots = JSON.parse(g.shots_json) as ParsedShot[];
    } catch {
      parsedShots = [];
    }
    const minByShot = new Map<number, number>();
    let sigs: ContextSignal[] = [];
    try {
      sigs = JSON.parse(g.signals_json) as ContextSignal[];
    } catch {
      sigs = [];
    }
    const msgs = [g.dirty_reason || "", ...sigs.map((s) => s.msg)];
    for (const msg of msgs) {
      const m = msg.match(/(?:G\d+[a-z0-9]*-)?镜头(\d+)：.*?需约\s*([0-9]+(?:\.[0-9]+)?)\s*秒/i);
      if (m) {
        const sNum = Number(m[1]);
        const needed = Math.ceil(Number(m[2]) * 2) / 2;
        minByShot.set(sNum, Math.max(minByShot.get(sNum) || 0, needed));
      }
    }
    const items: RetimeShotItem[] = parsedShots.map((sh) => ({
      num: sh.num,
      summary:
        sh.lines?.[0]
          ? `台词: ${sh.lines[0].slice(0, 34)}`
          : (sh.performance || sh.position || sh.camera || "画面动作").slice(0, 34),
      origStart: sh.start,
      origEnd: sh.end,
      duration: Math.max(0.5, Math.round((sh.end - sh.start) * 10) / 10),
      requiredMin: minByShot.get(sh.num),
    }));
    setRetimingGroup(g);
    setRetimeShots(items);
  }

  function updateDirectorPrompt(next: string) {
    setDirectorPrompt(next);
    const storageKey = `opentake_studio_director_prompt_${episodeDetail!.project.project_code}`;
    window.localStorage.setItem(storageKey, next);
  }

  const extraInstruction = directorPrompt.trim() || undefined;
  const batchRunning = batchRun?.status === "RUNNING";
  const failedBatchUids = (batchRun?.items || [])
    .filter((i) => i.storyboard_status === "FAILED" || i.prompts_status === "FAILED")
    .map((i) => i.ep_uid);

  function openBatchModal(mode: BatchMode, preselected?: string[], skipExisting = true) {
    setBatchInitialMode(mode);
    setBatchPreselectedUids(preselected);
    setBatchInitialSkipExisting(skipExisting);
    setBatchModalOpen(true);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Header */}
      <div style={{ padding: "14px 20px 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, display: "flex", alignItems: "center", gap: 8 }}>
              <span>
                {isCreativeItem
                  ? `${episode.title || episode.episode_id} · 创意节拍与定帧编排`
                  : `${episode.episode_id} 分镜脚本与提示词编排台`}
              </span>
              {isCreativeItem && activeCategoryCfg && (
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 5,
                    border: `1px solid ${activeCategoryCfg.badge_color}`,
                    color: activeCategoryCfg.badge_color,
                    fontWeight: 600,
                  }}
                >
                  {activeCategoryCfg.short_name}
                </span>
              )}
            </h2>
            <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 3 }}>
              {isCreativeItem
                ? "手动编写创意方案 → AI 拆解 5/10/15s 短节拍 → 先生成确认首/尾帧定妆图，再提交抽视频"
                : "先撰写/导入电影级分镜，再基于分镜与白名单编译 Seedance 提示词（15s / 30s 上限）"}
            </div>
          </div>

          {!isCreativeItem && (
            <>
              <div style={{ display: "flex", border: "1px solid #263145", borderRadius: 8, overflow: "hidden", background: "#0F141E" }}>
                <button
                  type="button"
                  onClick={() => setStageMode("storyboard")}
                  style={{
                    padding: "6px 12px",
                    border: "none",
                    background: stageMode === "storyboard" ? "#1D4ED8" : "transparent",
                    color: stageMode === "storyboard" ? "#FFFFFF" : "#9AA7BD",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <Clapperboard size={13} /> ① 电影级分镜脚本
                </button>
                <button
                  type="button"
                  onClick={() => setStageMode("prompts")}
                  style={{
                    padding: "6px 12px",
                    border: "none",
                    background: stageMode === "prompts" ? "#1D4ED8" : "transparent",
                    color: stageMode === "prompts" ? "#FFFFFF" : "#9AA7BD",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <Sparkles size={13} /> ② Seedance 提示词编排 ({groups.length})
                </button>
              </div>

              <button
                type="button"
                className={`ot-btn${batchRunning ? " ot-btn-amber" : " ot-btn-primary"}`}
                style={{ height: 32 }}
                onClick={() => {
                  if (batchRunning) {
                    setBatchPanelCollapsed(false);
                    setBatchPanelDismissed(false);
                  } else {
                    openBatchModal("pipeline");
                  }
                }}
                title="先批量生成电影级分镜，再自动批量生成 Seedance 提示词"
              >
                <Layers size={13} />
                {batchRunning
                  ? `批量运行中 (${batchRun.completed_units}/${batchRun.total_units})`
                  : "一键两阶段批产"}
              </button>
            </>
          )}

          <button
            type="button"
            className={`ot-btn${blockedProjectEpCount > 0 ? " ot-btn-danger" : ""}`}
            style={{ height: 32 }}
            onClick={() =>
              openIssuesModal({
                tab: blockedProjectEpCount > 0 ? "missing_assets" : "find_replace",
              })
            }
            title="查看全剧所有校验报错，并支持一键批改缺失资产、批量查找替换与 AI 定向修复"
          >
            <Wrench size={13} />
            {blockedProjectEpCount > 0
              ? `问题批改 (${blockedProjectEpCount}集)`
              : "全剧批改/查找"}
          </button>
        </div>

        {stageMode === "storyboard" ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              onClick={() =>
                void runBusy("正在撰写电影级分镜脚本（实时输出中）...", () =>
                  studioApi.generateStoryboard(episode.ep_uid, { extraInstruction }),
                )
              }
            >
              <Sparkles size={13} /> AI 生成电影级分镜
            </button>

            <button
              type="button"
              className="ot-btn"
              style={{ borderColor: "#3B82F6", color: "#93C5FD" }}
              disabled={batchRunning}
              onClick={() => openBatchModal("storyboards")}
            >
              <Layers size={13} /> 批量出电影分镜
            </button>

            <label className="ot-btn" style={{ cursor: "pointer" }}>
              <Upload size={13} /> 导入本地分镜 .md
              <input type="file" accept=".md,.txt" hidden onChange={handleImportStoryboardFile} />
            </label>

            <button
              type="button"
              className="ot-btn"
              onClick={() =>
                void runBusy("保存分镜脚本...", () =>
                  studioApi.saveEpisodeStoryboard(episode.ep_uid, storyboardDraft),
                )
              }
            >
              <Save size={13} /> 保存修改
            </button>

            <button
              type="button"
              className="ot-btn"
              onClick={() =>
                void runBusy("保存分镜并生成 Seedance 提示词...", async () => {
                  if (storyboardDraft.trim() && storyboardDraft !== episodeDetail.storyboard_text) {
                    await studioApi.saveEpisodeStoryboard(episode.ep_uid, storyboardDraft);
                  }
                  setStageMode("prompts");
                  await studioApi.generatePrompts(episode.ep_uid, { capacity, extraInstruction });
                })
              }
            >
              下一步：基于分镜生成提示词 <ArrowRight size={13} />
            </button>
          </div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", border: "1px solid #232C3D", borderRadius: 7, overflow: "hidden", background: "#10141D" }}>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                style={{
                  padding: "5px 10px",
                  border: "none",
                  background: viewMode === "list" ? "#1E293B" : "transparent",
                  color: viewMode === "list" ? "#FFFFFF" : "#9AA7BD",
                  fontSize: 12,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <List size={12} /> 列表编辑
              </button>
              <button
                type="button"
                onClick={() => setViewMode("graph")}
                style={{
                  padding: "5px 10px",
                  border: "none",
                  background: viewMode === "graph" ? "#1E293B" : "transparent",
                  color: viewMode === "graph" ? "#FFFFFF" : "#9AA7BD",
                  fontSize: 12,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <Network size={12} /> 节点图表
              </button>
            </div>

            {blockedGroups.length > 0 && (
              <button
                type="button"
                className={`ot-btn${onlyShowBlocked ? " ot-btn-danger" : ""}`}
                style={{ height: 30, fontSize: 11.5 }}
                onClick={() => setOnlyShowBlocked((v) => !v)}
              >
                <AlertTriangle size={12} />
                {onlyShowBlocked
                  ? `已筛选报错组 (${blockedGroups.length})`
                  : `仅看报错组 (${blockedGroups.length})`}
              </button>
            )}

            {!isCreativeItem && (
              <>
                <select
                  className="ot-input"
                  style={{ height: 30 }}
                  value={capacity}
                  onChange={(e) => setCapacity(Number(e.target.value) as 15 | 30)}
                >
                  <option value={30}>上限 30s (2.5)</option>
                  <option value={15}>上限 15s (2.0/2.5)</option>
                </select>

                <button
                  type="button"
                  className="ot-btn"
                  onClick={() =>
                    void runBusy("正在调用分镜师生成提示词...", () =>
                      studioApi.generatePrompts(episode.ep_uid, { capacity, extraInstruction }),
                    )
                  }
                >
                  <Sparkles size={13} color="#60A5FA" /> AI 生成提示词
                </button>

                <button
                  type="button"
                  className="ot-btn"
                  style={{ borderColor: "#3B82F6", color: "#93C5FD" }}
                  disabled={batchRunning}
                  onClick={() => openBatchModal("prompts")}
                >
                  <Layers size={13} /> 批量生提示词
                </button>

                <button type="button" className="ot-btn" onClick={() => setShowImport((v) => !v)}>
                  <FileCode2 size={13} /> 导入 draft.md
                </button>
              </>
            )}

            {dirtyGroups.length > 0 && (
              <button
                type="button"
                className="ot-btn ot-btn-amber"
                onClick={() =>
                  void runBusy(`重编译 ${dirtyGroups.length} 个脏节点...`, async () => {
                    for (const dg of dirtyGroups) {
                      await studioApi.generatePrompts(episode.ep_uid, {
                        capacity,
                        groupGid: dg.gid,
                        extraInstruction,
                      });
                    }
                  })
                }
              >
                <RefreshCw size={12} /> 重编译脏节点 ({dirtyGroups.length})
              </button>
            )}

            {isCreativeItem && (
              <>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ borderColor: "#A855F7", color: "#D8B4FE" }}
                  onClick={() => setCreateCreativeModalOpen(true, "VIDEO_REMIX")}
                >
                  <Upload size={13} /> 批量导入视频
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ borderColor: "#3B82F6", color: "#93C5FD" }}
                  onClick={() => setCreativeBatchModalOpen(true)}
                >
                  <Layers size={13} />{" "}
                  {creativeBatchRun?.status === "RUNNING"
                    ? `批量生成 (${creativeBatchRun.completed_items}/${creativeBatchRun.total_items})`
                    : "批量创意生成"}
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ borderColor: "#10B981", color: "#34D399" }}
                  onClick={() =>
                    void runBusy("新增创意镜头卡...", () =>
                      studioApi.addGroup(episode.ep_uid, {
                        seconds: creativeBeatSec,
                        video_mode: activeCategoryCfg?.default_video_mode || "first_frame",
                      }),
                    )
                  }
                >
                  <Plus size={13} /> 新增镜头卡
                </button>
              </>
            )}

            <button
              type="button"
              className="ot-btn ot-btn-primary"
              disabled={groups.length === 0}
              onClick={() =>
                void runBusy("全部锁本移交抽卡...", async () => {
                  await studioApi.lockAllPrompts(episode.ep_uid);
                  setActiveTab(3);
                })
              }
            >
              {isCreativeItem ? "全单锁本移交抽卡" : "全集锁本移交抽卡"} <ArrowRight size={13} />
            </button>
          </div>
        )}
      </div>

      {/* Creative Brief Planner (for creative items) OR Director Extra Instruction Bar (for drama) */}
      {isCreativeItem ? (
        <div style={{ padding: "0 20px 10px" }}>
          <div className="ot-panel" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {/* Creative Source Switcher */}
                <div style={{ display: "inline-flex", border: "1px solid #263145", borderRadius: 6, overflow: "hidden", background: "#0B0E14" }}>
                  {(
                    [
                      { id: "MANUAL_BRIEF" as CreativeSourceType, label: "③ 手动创意", icon: <Sparkles size={12} /> },
                      { id: "VIDEO_REMIX" as CreativeSourceType, label: "① 视频反推二创", icon: <Video size={12} /> },
                      { id: "SCRIPT_EXTEND" as CreativeSourceType, label: "② 剧本延申", icon: <FileText size={12} /> },
                    ]
                  ).map((item) => {
                    const active = creativeSourceType === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setCreativeSourceType(item.id);
                          setCreativePlannerOpen(true);
                          void studioApi
                            .updateCreativeMeta(episode.ep_uid, { source_type: item.id })
                            .then(() => refreshProjectEpisodes())
                            .catch(() => {});
                        }}
                        style={{
                          padding: "4px 9px",
                          border: "none",
                          background: active ? "#1D4ED8" : "transparent",
                          color: active ? "#FFFFFF" : "#9AA7BD",
                          fontSize: 11.5,
                          fontWeight: active ? 700 : 500,
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                      >
                        {item.icon} {item.label}
                      </button>
                    );
                  })}
                </div>

                <select
                  className="ot-input"
                  style={{ height: 26, fontSize: 11.5 }}
                  value={creativeCategoryId}
                  onChange={(e) => {
                    const nextCat = e.target.value;
                    setCreativeCategoryId(nextCat);
                    void studioApi
                      .updateCreativeMeta(episode.ep_uid, { category_id: nextCat })
                      .then(() => refreshProjectEpisodes())
                      .catch(() => {});
                  }}
                >
                  {(creativeCategories.length > 0
                    ? creativeCategories
                    : [{ id: creativeCategoryId, name: creativeCategoryId }]
                  ).map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      大类：{cat.name}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 24, padding: "0 8px", fontSize: 11, borderColor: "#A855F7", color: "#D8B4FE" }}
                  onClick={() => setShowTemplateModal(true)}
                >
                  <BookTemplate size={12} /> 爆款模板库
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                  disabled={!activeBlueprint?.beats?.length && groups.length === 0}
                  onClick={() => setSaveTemplateOpen((v) => !v)}
                >
                  <Save size={12} /> 存为模板
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 24, padding: "0 8px", fontSize: 11, borderColor: "#10B981", color: "#6EE7B7" }}
                  disabled={groups.length === 0}
                  onClick={() => setShowCloneModal(true)}
                >
                  <Copy size={12} /> 换资产裂变
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                  onClick={() => setCreativePlannerOpen((v) => !v)}
                >
                  {creativePlannerOpen ? "收起策划区" : "展开策划区"}
                </button>
              </div>
            </div>

            {saveTemplateOpen && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "#0B0E14",
                  border: "1px solid #3B2D5E",
                  display: "flex",
                  gap: 8,
                  alignItems: "center",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: 11.5, color: "#D8B4FE", fontWeight: 700 }}>沉淀为结构模板：</span>
                <input
                  className="ot-input"
                  style={{ height: 26, width: 180, fontSize: 11.5 }}
                  placeholder="模板名称，例如：前三秒反转口播模版"
                  value={saveTemplateName}
                  onChange={(e) => setSaveTemplateName(e.target.value)}
                />
                <input
                  className="ot-input"
                  style={{ height: 26, flex: 1, minWidth: 180, fontSize: 11.5 }}
                  placeholder="一句话说明适用场景或结构特点（可选）"
                  value={saveTemplateDesc}
                  onChange={(e) => setSaveTemplateDesc(e.target.value)}
                />
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  style={{ height: 26, fontSize: 11.5 }}
                  disabled={!saveTemplateName.trim()}
                  onClick={() =>
                    void runBusy("保存创意结构模板...", async () => {
                      await studioApi.saveCreativeTemplate(episode.ep_uid, {
                        name: saveTemplateName.trim(),
                        description: saveTemplateDesc.trim() || undefined,
                      });
                      await refreshCreativeTemplates();
                      setSaveTemplateOpen(false);
                    })
                  }
                >
                  保存模板
                </button>
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => setSaveTemplateOpen(false)}
                >
                  取消
                </button>
              </div>
            )}

            {(activeBlueprint?.hook || activeBlueprint?.style_dna) && (
              <div style={{ fontSize: 11.5, color: "#9AA7BD", display: "flex", gap: 14, flexWrap: "wrap" }}>
                {activeBlueprint.hook && (
                  <span>
                    <strong style={{ color: "#FBBF24" }}>Hook 钩子：</strong>
                    {activeBlueprint.hook}
                  </span>
                )}
                {activeBlueprint.style_dna && (
                  <span>
                    <strong style={{ color: "#C4B5FD" }}>视觉 DNA：</strong>
                    {activeBlueprint.style_dna}
                  </span>
                )}
              </div>
            )}

            {creativePlannerOpen && creativeSourceType === "MANUAL_BRIEF" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <textarea
                  className="ot-input ot-studio-scroll"
                  style={{ height: 76, resize: "vertical", fontSize: 12, lineHeight: 1.5 }}
                  placeholder="输入你的创意方案：目标卖点/反转剧情、期望节奏、画风氛围或需要用到的资产角色/商品..."
                  value={creativeBrief}
                  onChange={(e) => setCreativeBrief(e.target.value)}
                />

                {allUsableAssets.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11, color: "#9AA7BD" }}>勾选可用资产（不选默认传入全部）：</span>
                    {allUsableAssets.map((a) => {
                      const picked = selectedCreativeAssetUids.includes(a.asset_uid);
                      return (
                        <button
                          key={a.asset_uid}
                          type="button"
                          onClick={() =>
                            setSelectedCreativeAssetUids((prev) =>
                              prev.includes(a.asset_uid) ? prev.filter((id) => id !== a.asset_uid) : [...prev, a.asset_uid],
                            )
                          }
                          style={{
                            height: 22,
                            padding: "0 8px",
                            borderRadius: 5,
                            fontSize: 11,
                            cursor: "pointer",
                            border: `1px solid ${picked ? "#3B82F6" : "#263145"}`,
                            background: picked ? "rgba(37,99,235,0.22)" : "#0E131C",
                            color: picked ? "#93C5FD" : "#CBD5E1",
                          }}
                        >
                          {a.tag_name} ({a.category})
                        </button>
                      );
                    })}
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, flexWrap: "wrap" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      目标成片时长
                      <select
                        className="ot-input"
                        style={{ height: 26, fontSize: 11.5 }}
                        value={creativeTotalSec}
                        onChange={(e) => setCreativeTotalSec(Number(e.target.value))}
                      >
                        <option value={25}>25 秒</option>
                        <option value={30}>30 秒</option>
                        <option value={35}>35 秒（推荐）</option>
                        <option value={40}>40 秒</option>
                        <option value={45}>45 秒</option>
                        <option value={15}>15 秒（极短）</option>
                        <option value={20}>20 秒</option>
                      </select>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      单镜默认
                      <select
                        className="ot-input"
                        style={{ height: 26, fontSize: 11.5 }}
                        value={creativeBeatSec}
                        onChange={(e) => setCreativeBeatSec(Number(e.target.value) as 5 | 10 | 15)}
                      >
                        <option value={10}>10s 标准卡</option>
                        <option value={15}>15s 叙事卡（推荐）</option>
                        <option value={5}>5s 短卡</option>
                      </select>
                    </label>
                    <span style={{ fontSize: 10.5, color: "#647188" }}>
                      自动拆 2~3 镜，兼容 Seedance 15s/30s 单次生成上限
                    </span>
                  </div>

                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="ot-btn"
                      onClick={() =>
                        void runBusy("新增空白创意镜头卡...", () =>
                          studioApi.addGroup(episode.ep_uid, {
                            seconds: creativeBeatSec,
                            video_mode: activeCategoryCfg?.default_video_mode || "first_frame",
                          }),
                        )
                      }
                    >
                      <Plus size={12} /> 手动加卡
                    </button>
                    <button
                      type="button"
                      className="ot-btn ot-btn-primary"
                      disabled={!creativeBrief.trim()}
                      onClick={() =>
                        void runBusy("AI 正在按所选大类编译创意节拍与首帧提示词...", async () => {
                          await studioApi.compileCreativeBrief(episode.ep_uid, {
                            briefText: creativeBrief,
                            categoryId: creativeCategoryId,
                            targetTotalSeconds: creativeTotalSec,
                            defaultBeatSeconds: creativeBeatSec,
                            selectedAssetUids:
                              selectedCreativeAssetUids.length > 0 ? selectedCreativeAssetUids : undefined,
                          });
                          setCreativePlannerOpen(false);
                        })
                      }
                    >
                      <Sparkles size={12} /> AI 编译创意节拍与首帧提示词
                    </button>
                  </div>
                </div>
              </div>
            )}

            {creativePlannerOpen && creativeSourceType === "VIDEO_REMIX" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <input
                    className="ot-input"
                    style={{ flex: 1, minWidth: 220, height: 28, fontSize: 12 }}
                    placeholder="参考爆款视频本地路径，例如 F:\Videos\ref_demo.mp4"
                    value={refVideoPath}
                    onChange={(e) => setRefVideoPath(e.target.value)}
                  />
                  <label className="ot-btn" style={{ height: 28, fontSize: 11.5, cursor: "pointer" }}>
                    <Upload size={12} /> 上传视频文件
                    <input
                      type="file"
                      accept="video/*"
                      hidden
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        void runBusy(`上传并 FFmpeg 拉片 ${file.name}...`, async () => {
                          const dataUrl = await new Promise<string>((resolve, reject) => {
                            const r = new FileReader();
                            r.onload = () => resolve(String(r.result || ""));
                            r.onerror = () => reject(r.error || new Error("读取视频失败"));
                            r.readAsDataURL(file);
                          });
                          const commaIdx = dataUrl.indexOf(",");
                          const base64Data = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
                          const res = await studioApi.uploadReferenceVideo(episode.ep_uid, {
                            base64Data,
                            filename: file.name,
                          });
                          setRefVideoPath(res.analysis_meta.video_path);
                          await openProject(project.project_code, false);
                        });
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 28, fontSize: 11.5 }}
                    disabled={!refVideoPath.trim()}
                    onClick={() =>
                      void runBusy("① 正在执行 FFmpeg 物理切镜与抽帧...", async () => {
                        const res = await studioApi.uploadReferenceVideo(episode.ep_uid, {
                          videoPath: refVideoPath.trim(),
                        });
                        setRefVideoPath(res.analysis_meta.video_path);
                        await openProject(project.project_code, false);
                      })
                    }
                  >
                    <Video size={12} /> ① FFmpeg 物理拉片
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    style={{ height: 28, fontSize: 11.5 }}
                    disabled={!activeBlueprint?.analysis_meta?.segments?.length}
                    onClick={() =>
                      void runBusy("② 多模态大模型反推蓝图与镜头拆解...", async () => {
                        await studioApi.analyzeReferenceVideo(episode.ep_uid, {
                          categoryId: creativeCategoryId,
                          extraInstruction: remixCustomNote.trim() || undefined,
                        });
                        await openProject(project.project_code, false);
                      })
                    }
                  >
                    <Sparkles size={12} /> ② 多模态反推蓝图
                  </button>
                </div>

                {activeBlueprint?.analysis_meta && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 11.5, color: "#9AA7BD", display: "flex", gap: 12, flexWrap: "wrap" }}>
                      <span>
                        已切分 <strong style={{ color: "#34D399" }}>{activeBlueprint.analysis_meta.segments.length}</strong> 个物理镜头
                      </span>
                      <span>总时长 {activeBlueprint.analysis_meta.duration_sec}s</span>
                      <span>分辨率 {activeBlueprint.analysis_meta.resolution}</span>
                      <span style={{ color: "#67E8F9" }}>已抽取的首帧已入库 L1/video_frame 资产库，可在下方卡片直接“原帧换主体”</span>
                    </div>
                    <div
                      className="ot-studio-scroll"
                      style={{ display: "flex", gap: 8, overflowX: "auto", paddingBottom: 4 }}
                    >
                      {activeBlueprint.analysis_meta.segments.map((seg) => (
                        <div
                          key={seg.index}
                          style={{
                            width: 116,
                            flexShrink: 0,
                            borderRadius: 6,
                            border: "1px solid #263145",
                            background: "#0B0E14",
                            overflow: "hidden",
                          }}
                        >
                          <img
                            src={mediaStreamUrl(seg.start_frame_path) || ""}
                            alt={`Seg ${seg.index}`}
                            style={{ width: "100%", height: 68, objectFit: "cover", display: "block" }}
                          />
                          <div style={{ padding: "4px 6px", fontSize: 10.5, color: "#CBD5E1" }}>
                            <div>#{seg.index} · {seg.duration_sec}s</div>
                            <div style={{ color: "#647188" }}>{seg.start_sec}–{seg.end_sec}s</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {((activeBlueprint?.replaceable_slots && activeBlueprint.replaceable_slots.length > 0) ||
                  groups.length > 0) && (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: 6,
                      background: "#0B0E14",
                      border: "1px solid #263145",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ fontSize: 11.5, fontWeight: 700, color: "#E2E8F0" }}>
                      ③ 替换主体资产与二次改写强度
                    </div>
                    {activeBlueprint?.replaceable_slots && activeBlueprint.replaceable_slots.length > 0 && (
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 6 }}>
                        {activeBlueprint.replaceable_slots.map((s) => (
                          <div
                            key={s.slot}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "4px 6px",
                              borderRadius: 5,
                              background: "#10141D",
                              border: "1px solid #232C3D",
                            }}
                          >
                            <span style={{ fontSize: 11, color: "#CBD5E1", whiteSpace: "nowrap" }}>
                              {s.slot} ({s.role})
                            </span>
                            <select
                              className="ot-input"
                              style={{ height: 24, flex: 1, fontSize: 11 }}
                              value={slotMapping[s.slot] || ""}
                              onChange={(e) =>
                                setSlotMapping((prev) => ({ ...prev, [s.slot]: e.target.value }))
                              }
                            >
                              <option value="">保持 {s.default_tag || "默认"}</option>
                              {allUsableAssets.map((a) => (
                                <option key={a.asset_uid} value={a.asset_uid}>
                                  {a.tag_name} ({a.category})
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                    )}

                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <select
                        className="ot-input"
                        style={{ height: 28, fontSize: 11.5 }}
                        value={remixLevel}
                        onChange={(e) => setRemixLevel(e.target.value as "light" | "medium" | "deep")}
                      >
                        <option value="light">轻度二创（确定性替换标签，100%保留分镜节奏）</option>
                        <option value="medium">中度改写（AI 重写台词/动作细节并绑定新资产）</option>
                        <option value="deep">深度重创（仅借鉴剪辑结构，AI 全新创作画面）</option>
                      </select>
                      <input
                        className="ot-input"
                        style={{ flex: 1, minWidth: 200, height: 28, fontSize: 11.5 }}
                        placeholder="附加二创指令（例如：节奏再快 20%，突出反差感）"
                        value={remixCustomNote}
                        onChange={(e) => setRemixCustomNote(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ot-btn ot-btn-primary"
                        style={{ height: 28, fontSize: 11.5 }}
                        onClick={() =>
                          void runBusy("③ 正在按设定强度生成二创节拍与提示词...", async () => {
                            const cleanedMap: Record<string, string> = {};
                            for (const [k, v] of Object.entries(slotMapping)) {
                              if (v) cleanedMap[k] = v;
                            }
                            await studioApi.remixBlueprint(episode.ep_uid, {
                              rewriteLevel: remixLevel,
                              slotMapping: Object.keys(cleanedMap).length > 0 ? cleanedMap : undefined,
                              customNote: remixCustomNote.trim() || undefined,
                            });
                          })
                        }
                      >
                        <Wand2 size={12} /> ③ 执行二次改写
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {creativePlannerOpen && creativeSourceType === "SCRIPT_EXTEND" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {/* 1. Project Script Library Toolbar */}
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: 6,
                    background: "#0B0E14",
                    border: "1px solid #263145",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 12, fontWeight: 700, color: "#E2E8F0" }}>
                        项目全集剧本库（已拆解 {scriptEpisodes.length} 集）
                      </span>
                      <span style={{ fontSize: 11, color: "#8F9BB0" }}>
                        支持 `第X集` 及 `1-1 / 2-1` 场次格式；按需勾选单集或多集，避免全本直接输入导致焦点稀释
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <label className="ot-btn" style={{ height: 26, fontSize: 11, cursor: "pointer" }}>
                        <Upload size={11} /> 导入全集 (.txt/.md/.docx)
                        <input
                          type="file"
                          accept=".txt,.md,.docx,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                          hidden
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (!f) return;
                            e.target.value = "";
                            void runBusy(`正在解析并智能拆解剧本 ${f.name}...`, async () => {
                              if (/\.docx$/i.test(f.name)) {
                                const b64 = await new Promise<string>((resolve, reject) => {
                                  const r = new FileReader();
                                  r.onload = () => {
                                    const s = String(r.result || "");
                                    const idx = s.indexOf(",");
                                    resolve(idx >= 0 ? s.slice(idx + 1) : s);
                                  };
                                  r.onerror = () => reject(r.error || new Error("读取 docx 失败"));
                                  r.readAsDataURL(f);
                                });
                                const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                                  docxBase64: b64,
                                  filename: f.name,
                                  replaceExisting: true,
                                });
                                await refreshScriptEpisodes(project.project_code);
                                if (res.episodes[0]) {
                                  setSelectedScriptEpNums([res.episodes[0].episode_num]);
                                  setPreviewScriptEpNum(res.episodes[0].episode_num);
                                }
                              } else {
                                const txt = await f.text();
                                const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                                  rawText: txt,
                                  filename: f.name,
                                  replaceExisting: true,
                                });
                                await refreshScriptEpisodes(project.project_code);
                                if (res.episodes[0]) {
                                  setSelectedScriptEpNums([res.episodes[0].episode_num]);
                                  setPreviewScriptEpNum(res.episodes[0].episode_num);
                                }
                              }
                            });
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, fontSize: 11 }}
                        onClick={() => setShowRawScriptPaste((v) => !v)}
                      >
                        {showRawScriptPaste ? "收起粘贴区" : "粘贴全文拆集"}
                      </button>
                      {scriptEpisodes.length > 0 && (
                        <button
                          type="button"
                          className="ot-btn ot-btn-danger"
                          style={{ height: 26, fontSize: 11 }}
                          onClick={() =>
                            void runBusy("清空项目剧本库...", async () => {
                              await studioApi.deleteProjectScriptLibrary(project.project_code);
                              await refreshScriptEpisodes(project.project_code);
                              setSelectedScriptEpNums([]);
                              setComboRecommendations([]);
                            })
                          }
                        >
                          清空剧本库
                        </button>
                      )}
                    </div>
                  </div>

                  {showRawScriptPaste && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <textarea
                        className="ot-input ot-studio-scroll"
                        style={{ height: 80, resize: "vertical", fontSize: 11.5, lineHeight: 1.5 }}
                        placeholder="在此粘贴整本或连载剧本文本（例如 1-1 / 2-1 或 第一集 / 第二集），粘贴后即自动拆集并入库..."
                        value={rawFullScriptInput}
                        onPaste={(e) => {
                          const pasted = e.clipboardData.getData("text");
                          if (looksLikeMultiEpisodeScript(pasted)) {
                            void runBusy("检测到全集剧本，正在自动按集拆解入库...", async () => {
                              const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                                rawText: pasted,
                                replaceExisting: true,
                              });
                              await refreshScriptEpisodes(project.project_code);
                              setRawFullScriptInput("");
                              setShowRawScriptPaste(false);
                              if (res.episodes[0]) {
                                setSelectedScriptEpNums([res.episodes[0].episode_num]);
                                setPreviewScriptEpNum(res.episodes[0].episode_num);
                              }
                            });
                          }
                        }}
                        onChange={(e) => setRawFullScriptInput(e.target.value)}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="ot-btn ot-btn-primary"
                          style={{ height: 26, fontSize: 11.5 }}
                          disabled={!rawFullScriptInput.trim()}
                          onClick={() =>
                            void runBusy("正在按集拆解并提取人物/冲突指标...", async () => {
                              const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                                rawText: rawFullScriptInput,
                                replaceExisting: true,
                              });
                              await refreshScriptEpisodes(project.project_code);
                              setRawFullScriptInput("");
                              setShowRawScriptPaste(false);
                              if (res.episodes[0]) {
                                setSelectedScriptEpNums([res.episodes[0].episode_num]);
                                setPreviewScriptEpNum(res.episodes[0].episode_num);
                              }
                            })
                          }
                        >
                          智能拆集并入库
                        </button>
                      </div>
                    </div>
                  )}

                  {/* 2. Episode Cards Picker & Preview */}
                  {scriptEpisodes.length > 0 && (() => {
                    const previewEp: ProjectScriptEpisode | undefined = scriptEpisodes.find(
                      (se) => se.episode_num === previewScriptEpNum,
                    );
                    const sortedByScore = [...scriptEpisodes].sort((a, b) => b.hook_score - a.hook_score);
                    return (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 11.5, color: "#CBD5E1" }}>
                            手动点选要结合延申的分集（已选{" "}
                            <strong style={{ color: "#34D399" }}>{selectedScriptEpNums.length}</strong> 集
                            {activeComboStrategy ? ` · 策略：${activeComboStrategy}` : ""}）
                          </span>
                          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
                              onClick={() => {
                                setSelectedScriptEpNums(scriptEpisodes.slice(0, 3).map((e) => e.episode_num));
                                setActiveComboStrategy("前3集连贯起盘");
                              }}
                            >
                              前 3 集
                            </button>
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 22, padding: "0 7px", fontSize: 10.5, borderColor: "#F97316", color: "#FDBA74" }}
                              onClick={() => {
                                setSelectedScriptEpNums(
                                  sortedByScore.slice(0, 3).map((e) => e.episode_num).sort((a, b) => a - b),
                                );
                                setActiveComboStrategy("冲突最高 Top3");
                              }}
                            >
                              高能 Top3
                            </button>
                            <button
                              type="button"
                              className="ot-btn"
                              style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
                              onClick={() => {
                                setSelectedScriptEpNums([]);
                                setActiveComboStrategy("");
                              }}
                            >
                              清空选集
                            </button>
                          </div>
                        </div>

                        <div
                          className="ot-studio-scroll"
                          style={{
                            maxHeight: 156,
                            overflowY: "auto",
                            display: "grid",
                            gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))",
                            gap: 6,
                          }}
                        >
                          {scriptEpisodes.map((se) => {
                            const picked = selectedScriptEpNums.includes(se.episode_num);
                            let tags: string[] = [];
                            try {
                              tags = JSON.parse(se.tags_json || "[]") as string[];
                            } catch {
                              tags = [];
                            }
                            const scoreColor = se.hook_score >= 75 ? "#F97316" : se.hook_score >= 60 ? "#60A5FA" : "#94A3B8";
                            return (
                              <div
                                key={se.script_ep_uid}
                                onClick={() => {
                                  setSelectedScriptEpNums((prev) =>
                                    prev.includes(se.episode_num)
                                      ? prev.filter((n) => n !== se.episode_num)
                                      : [...prev, se.episode_num].sort((a, b) => a - b),
                                  );
                                }}
                                style={{
                                  padding: "6px 8px",
                                  borderRadius: 6,
                                  border: `1px solid ${picked ? "#34D399" : "#263145"}`,
                                  background: picked ? "rgba(16, 185, 129, 0.14)" : "#10141D",
                                  cursor: "pointer",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: 3,
                                }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                                  <span style={{ fontSize: 12, fontWeight: 700, color: picked ? "#6EE7B7" : "#F1F5F9" }}>
                                    {se.episode_label}
                                  </span>
                                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                    <span style={{ fontSize: 10, color: scoreColor, fontWeight: 700 }}>
                                      {se.hook_score}分
                                    </span>
                                    <button
                                      type="button"
                                      className="ot-btn"
                                      style={{ height: 18, padding: "0 5px", fontSize: 10 }}
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        setPreviewScriptEpNum((cur) => (cur === se.episode_num ? null : se.episode_num));
                                      }}
                                    >
                                      看正文
                                    </button>
                                  </div>
                                </div>
                                <div style={{ fontSize: 10.5, color: "#8F9BB0" }}>
                                  {se.word_count}字 · {se.scene_count}场 {tags[0] ? `· ${tags[0]}` : ""}
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {previewEp && (
                          <div
                            style={{
                              padding: "8px 10px",
                              borderRadius: 6,
                              background: "#090D14",
                              border: "1px solid #263145",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                              <span style={{ fontSize: 11.5, fontWeight: 700, color: "#93C5FD" }}>
                                正文预览：{previewEp.title}（{previewEp.word_count}字）
                              </span>
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ height: 20, padding: "0 6px", fontSize: 10 }}
                                onClick={() => setPreviewScriptEpNum(null)}
                              >
                                关闭
                              </button>
                            </div>
                            <pre
                              className="ot-studio-scroll"
                              style={{
                                margin: 0,
                                maxHeight: 120,
                                overflowY: "auto",
                                whiteSpace: "pre-wrap",
                                fontSize: 11,
                                color: "#CBD5E1",
                                lineHeight: 1.5,
                              }}
                            >
                              {previewEp.content}
                            </pre>
                          </div>
                        )}

                        {/* 3. Automation + LLM Smart Combo Recommender */}
                        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", paddingTop: 2 }}>
                          <input
                            className="ot-input"
                            style={{ flex: 1, minWidth: 200, height: 26, fontSize: 11.5 }}
                            placeholder="AI 选集偏好（可选）：如“挑冲突反转最强做前3秒投流钩子”"
                            value={comboFocusNote}
                            onChange={(e) => setComboFocusNote(e.target.value)}
                          />
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 26, fontSize: 11.5, borderColor: "#A855F7", color: "#D8B4FE" }}
                            onClick={() =>
                              void runBusy("自动化+大模型正在评估全剧并推荐黄金选集组合...", async () => {
                                const res = await studioApi.recommendScriptCombos(project.project_code, {
                                  categoryId: creativeCategoryId,
                                  focusNote: comboFocusNote.trim() || undefined,
                                });
                                setComboRecommendations(res.combos);
                              })
                            }
                          >
                            <Wand2 size={11} /> AI 智能推荐选集组合
                          </button>
                        </div>

                        {comboRecommendations.length > 0 && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                              <span style={{ fontSize: 11.5, color: "#D8B4FE", fontWeight: 700 }}>
                                AI 为你推荐以下 {comboRecommendations.length} 组高转化选集组合：
                              </span>
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ height: 22, padding: "0 8px", fontSize: 11, borderColor: "#10B981", color: "#6EE7B7" }}
                                onClick={() =>
                                  void runBusy("一键将推荐组合批量建为创意单...", async () => {
                                    const res = await studioApi.batchCreateFromCombos(project.project_code, {
                                      categoryId: creativeCategoryId,
                                      combos: comboRecommendations,
                                    });
                                    await refreshProjectEpisodes();
                                    if (res.created[0]) {
                                      await openEpisode(res.created[0].ep_uid, 2);
                                    }
                                  })
                                }
                              >
                                一键批量建为 {comboRecommendations.length} 条创意单
                              </button>
                            </div>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 6 }}>
                              {comboRecommendations.map((c) => (
                                <div
                                  key={c.id}
                                  className="ot-card"
                                  style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 4, background: "#10141D" }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                                    <span style={{ fontSize: 10, padding: "1px 5px", borderRadius: 4, background: "rgba(168,85,247,0.18)", color: "#D8B4FE", fontWeight: 700 }}>
                                      {c.strategy_label}
                                    </span>
                                    <span style={{ fontSize: 11, color: "#34D399", fontWeight: 700 }}>
                                      第 {c.episode_nums.join(" + ")} 集 · ~{c.target_seconds}s
                                    </span>
                                  </div>
                                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#F1F5F9" }}>{c.title}</div>
                                  <div style={{ fontSize: 11, color: "#FBBF24" }}>Hook：{c.suggested_hook}</div>
                                  <div style={{ fontSize: 11, color: "#9AA7BD" }}>{c.reason}</div>
                                  <div style={{ display: "flex", gap: 5, marginTop: "auto", paddingTop: 3 }}>
                                    <button
                                      type="button"
                                      className="ot-btn"
                                      style={{ flex: 1, height: 24, fontSize: 11 }}
                                      onClick={() => {
                                        setSelectedScriptEpNums(c.episode_nums);
                                        setActiveComboStrategy(`${c.strategy_label} · ${c.title}`);
                                        setPreviewScriptEpNum(c.episode_nums[0] ?? null);
                                      }}
                                    >
                                      选中此组合
                                    </button>
                                    <button
                                      type="button"
                                      className="ot-btn ot-btn-primary"
                                      style={{ flex: 1, height: 24, fontSize: 11 }}
                                      onClick={() => {
                                        const strat = `${c.strategy_label} · ${c.title}`;
                                        setSelectedScriptEpNums(c.episode_nums);
                                        setActiveComboStrategy(strat);
                                        void runBusy(`基于组合「${c.title}」发散 4 组提案...`, () =>
                                          studioApi.ideateFromScript(episode.ep_uid, {
                                            selectedEpisodeNums: c.episode_nums,
                                            comboStrategy: strat,
                                            categoryId: creativeCategoryId,
                                            selectedAssetUids:
                                              selectedCreativeAssetUids.length > 0
                                                ? selectedCreativeAssetUids
                                                : undefined,
                                          }),
                                        );
                                      }}
                                    >
                                      直接发散4提案
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Fallback single-snippet input when script library empty */}
                {scriptEpisodes.length === 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <textarea
                      className="ot-input ot-studio-scroll"
                      style={{ height: 76, resize: "vertical", fontSize: 12, lineHeight: 1.5 }}
                      placeholder="暂无全集剧本库记录：点上方「导入全集」或直接在这里粘贴全集/多集剧本（粘贴后自动按集拆解入库）..."
                      value={scriptSourceInput}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (looksLikeMultiEpisodeScript(pasted)) {
                          void runBusy("检测到多集剧本，正在自动按集拆解入库...", async () => {
                            const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                              rawText: pasted,
                              replaceExisting: true,
                            });
                            await refreshScriptEpisodes(project.project_code);
                            if (res.episodes[0]) {
                              setSelectedScriptEpNums([res.episodes[0].episode_num]);
                              setPreviewScriptEpNum(res.episodes[0].episode_num);
                            }
                          });
                        }
                      }}
                      onChange={(e) => setScriptSourceInput(e.target.value)}
                    />
                    {scriptSourceInput.trim().length > 0 && (
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 24, fontSize: 11 }}
                          onClick={() =>
                            void runBusy("正在拆解剧本文本并入库...", async () => {
                              const res = await studioApi.importProjectScriptLibrary(project.project_code, {
                                rawText: scriptSourceInput,
                                replaceExisting: true,
                              });
                              await refreshScriptEpisodes(project.project_code);
                              if (res.episodes[0]) {
                                setSelectedScriptEpNums([res.episodes[0].episode_num]);
                                setPreviewScriptEpNum(res.episodes[0].episode_num);
                              }
                            })
                          }
                        >
                          按集自动拆解当前文本并入库
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {allUsableAssets.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11, color: "#9AA7BD" }}>勾选可用资产（不选默认全部）：</span>
                    {allUsableAssets.map((a) => {
                      const picked = selectedCreativeAssetUids.includes(a.asset_uid);
                      return (
                        <button
                          key={a.asset_uid}
                          type="button"
                          onClick={() =>
                            setSelectedCreativeAssetUids((prev) =>
                              prev.includes(a.asset_uid) ? prev.filter((id) => id !== a.asset_uid) : [...prev, a.asset_uid],
                            )
                          }
                          style={{
                            height: 22,
                            padding: "0 8px",
                            borderRadius: 5,
                            fontSize: 11,
                            cursor: "pointer",
                            border: `1px solid ${picked ? "#3B82F6" : "#263145"}`,
                            background: picked ? "rgba(37,99,235,0.22)" : "#0E131C",
                            color: picked ? "#93C5FD" : "#CBD5E1",
                          }}
                        >
                          {a.tag_name} ({a.category})
                        </button>
                      );
                    })}
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5, flexWrap: "wrap" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      目标成片总时长
                      <select
                        className="ot-input"
                        style={{ height: 26, fontSize: 11.5 }}
                        value={creativeTotalSec}
                        onChange={(e) => setCreativeTotalSec(Number(e.target.value))}
                      >
                        <option value={25}>25 秒</option>
                        <option value={30}>30 秒</option>
                        <option value={35}>35 秒（推荐）</option>
                        <option value={40}>40 秒</option>
                        <option value={45}>45 秒</option>
                        <option value={15}>15 秒（极短）</option>
                        <option value={20}>20 秒</option>
                      </select>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      展开单镜默认
                      <select
                        className="ot-input"
                        style={{ height: 26, fontSize: 11.5 }}
                        value={creativeBeatSec}
                        onChange={(e) => setCreativeBeatSec(Number(e.target.value) as 5 | 10 | 15)}
                      >
                        <option value={10}>10s 标准卡</option>
                        <option value={15}>15s 叙事卡（推荐）</option>
                        <option value={5}>5s 短卡</option>
                      </select>
                    </label>
                    <span style={{ fontSize: 10.5, color: "#647188" }}>
                      自动拆 2~3 镜，兼容 Seedance 上限
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    disabled={selectedScriptEpNums.length === 0 && !scriptSourceInput.trim()}
                    onClick={() =>
                      void runBusy(
                        selectedScriptEpNums.length > 0
                          ? `AI 正在基于已选 ${selectedScriptEpNums.length} 集发散 4 组创意提案...`
                          : "AI 正在基于剧本发散 4 组创意延申提案...",
                        () =>
                          studioApi.ideateFromScript(episode.ep_uid, {
                            selectedEpisodeNums:
                              selectedScriptEpNums.length > 0 ? selectedScriptEpNums : undefined,
                            comboStrategy: activeComboStrategy || undefined,
                            scriptText:
                              selectedScriptEpNums.length === 0 ? scriptSourceInput : undefined,
                            categoryId: creativeCategoryId,
                            selectedAssetUids:
                              selectedCreativeAssetUids.length > 0 ? selectedCreativeAssetUids : undefined,
                          }),
                      )
                    }
                  >
                    <Sparkles size={12} />{" "}
                    {selectedScriptEpNums.length > 0
                      ? `基于已选 ${selectedScriptEpNums.length} 集发散 4 组创意提案`
                      : "AI 发散 4 组创意提案"}
                  </button>
                </div>

                {activeBlueprint?.proposals && activeBlueprint.proposals.length > 0 && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(310px, 1fr))",
                      gap: 8,
                    }}
                  >
                    {activeBlueprint.proposals.map((p) => (
                      <div
                        key={p.id}
                        className="ot-card"
                        style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6, background: "#0B0E14" }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: "1px 6px",
                              borderRadius: 4,
                              background: "rgba(16,185,129,0.16)",
                              color: "#34D399",
                              fontWeight: 700,
                            }}
                          >
                            {p.angle_label}
                          </span>
                          <span style={{ fontSize: 11, color: "#9AA7BD" }}>约 {p.target_seconds}s</span>
                        </div>
                        <div style={{ fontSize: 13, fontWeight: 700, color: "#F1F5F9" }}>{p.title}</div>
                        <div style={{ fontSize: 11.5, color: "#FBBF24" }}>Hook：{p.hook}</div>
                        <div style={{ fontSize: 11.5, color: "#CBD5E1", lineHeight: 1.45 }}>{p.pitch}</div>
                        {p.outline_beats?.length > 0 && (
                          <div style={{ fontSize: 11, color: "#9AA7BD" }}>
                            节奏：{p.outline_beats.map((ob) => `${ob.title}(${ob.seconds}s)`).join(" → ")}
                          </div>
                        )}
                        <div style={{ display: "flex", gap: 6, marginTop: "auto", paddingTop: 4 }}>
                          <button
                            type="button"
                            className="ot-btn ot-btn-primary"
                            style={{ flex: 1, height: 26, fontSize: 11 }}
                            onClick={() =>
                              void runBusy(`展开提案「${p.title}」到当前单...`, async () => {
                                await studioApi.expandScriptProposal(episode.ep_uid, {
                                  proposalId: p.id,
                                  createNewCreative: false,
                                  targetTotalSeconds: creativeTotalSec,
                                  defaultBeatSeconds: creativeBeatSec,
                                  selectedAssetUids:
                                    selectedCreativeAssetUids.length > 0
                                      ? selectedCreativeAssetUids
                                      : undefined,
                                });
                                setCreativePlannerOpen(false);
                              })
                            }
                          >
                            展开到当前单
                          </button>
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ flex: 1, height: 26, fontSize: 11, borderColor: "#10B981", color: "#6EE7B7" }}
                            onClick={() =>
                              void runBusy(`基于提案「${p.title}」派生新创意单...`, async () => {
                                const res = await studioApi.expandScriptProposal(episode.ep_uid, {
                                  proposalId: p.id,
                                  createNewCreative: true,
                                  targetTotalSeconds: creativeTotalSec,
                                  defaultBeatSeconds: creativeBeatSec,
                                  selectedAssetUids:
                                    selectedCreativeAssetUids.length > 0
                                      ? selectedCreativeAssetUids
                                      : undefined,
                                });
                                await refreshProjectEpisodes();
                                await openEpisode(res.targetEpUid, 2);
                              })
                            }
                          >
                            派生为新创意单
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div style={{ padding: "0 20px 10px" }}>
          <div className="ot-panel" style={{ padding: "8px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: "#93C5FD" }}>
                导演创作要求（附加提示词）
              </span>
              <span style={{ fontSize: 11, color: "#647188", marginRight: "auto" }}>
                系统已自动传入本集剧本、本地资产白名单 @标签 与固定声线表，无需手写文件路径
              </span>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                onClick={() => setShowDirectorPrompt((v) => !v)}
              >
                {showDirectorPrompt ? "收起" : "展开"}
              </button>
            </div>
            {showDirectorPrompt && (
              <textarea
                className="ot-input ot-studio-scroll"
                style={{ height: 48, resize: "vertical", fontSize: 12, lineHeight: 1.45 }}
                placeholder="输入对本剧分镜的导演要求，如情绪表达、事件冲突、电影感运镜、节奏风格等..."
                value={directorPrompt}
                onChange={(e) => updateDirectorPrompt(e.target.value)}
              />
            )}
          </div>
        </div>
      )}

      {/* Live Batch Progress Panel */}
      {batchRun && (batchRun.status === "RUNNING" || !batchPanelDismissed) && (() => {
        const pct = batchRun.total_units > 0 ? Math.min(100, Math.round((batchRun.completed_units / batchRun.total_units) * 100)) : 0;
        const modeLabel =
          batchRun.mode === "storyboards"
            ? "批量电影分镜"
            : batchRun.mode === "prompts"
              ? "批量 Seedance 提示词"
              : "两阶段全自动批产";
        const stageText =
          batchRun.status === "RUNNING"
            ? batchRun.current_stage === "STORYBOARDS"
              ? "阶段一执行中：批量生成电影级分镜"
              : "阶段二执行中：批量生成 Seedance 提示词"
            : batchRun.status === "COMPLETED"
              ? "批量任务已全部完成"
              : batchRun.status === "CANCELLED"
                ? "批量任务已取消"
                : `批量任务结束（${failedBatchUids.length} 集失败）`;

        return (
          <div style={{ padding: "0 20px 10px" }}>
            <div
              className={`ot-panel${batchRun.status === "RUNNING" ? " is-running" : ""}`}
              style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12 }}>
                  <Layers size={14} color={batchRun.status === "RUNNING" ? "#60A5FA" : failedBatchUids.length > 0 ? "#FBBF24" : "#34D399"} />
                  <span style={{ fontWeight: 700, color: "#E2E8F0" }}>{modeLabel}</span>
                  <span style={{ color: "#93C5FD" }}>{stageText}</span>
                  <span style={{ fontFamily: "monospace", color: "#34D399" }}>
                    {batchRun.completed_units}/{batchRun.total_units} ({pct}%) · {batchRun.concurrency}路并发
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  {blockedProjectEpCount > 0 && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-danger"
                      style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                      onClick={() => openIssuesModal({ tab: "missing_assets" })}
                    >
                      <AlertTriangle size={11} /> 排查/批改报错 ({blockedProjectEpCount}集)
                    </button>
                  )}
                  {batchRun.status === "RUNNING" ? (
                    <button
                      type="button"
                      className="ot-btn ot-btn-danger"
                      style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                      onClick={() =>
                        void studioApi
                          .cancelBatch(episodeDetail.project.project_code, batchRun.batch_id)
                          .then(() => refreshBatchStatus())
                          .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                      }
                    >
                      <Square size={10} /> 取消批量任务
                    </button>
                  ) : (
                    failedBatchUids.length > 0 && (
                      <button
                        type="button"
                        className="ot-btn ot-btn-amber"
                        style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                        onClick={() => openBatchModal(batchRun.mode, failedBatchUids, false)}
                      >
                        <RefreshCw size={11} /> 仅重跑失败集 ({failedBatchUids.length})
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() => setBatchPanelCollapsed((v) => !v)}
                  >
                    {batchPanelCollapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
                    {batchPanelCollapsed ? "展开" : "收起"}
                  </button>
                  {batchRun.status !== "RUNNING" && (
                    <button
                      type="button"
                      className="ot-btn"
                      style={{ height: 24, width: 24, padding: 0 }}
                      onClick={() => setBatchPanelDismissed(true)}
                      title="关闭进度条"
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              </div>

              <div style={{ height: 5, borderRadius: 99, background: "#0B0E14", overflow: "hidden" }}>
                <div
                  style={{
                    width: `${pct}%`,
                    height: "100%",
                    transition: "width 0.25s ease",
                    background:
                      batchRun.status === "PARTIAL_FAILED"
                        ? "#F59E0B"
                        : batchRun.status === "CANCELLED"
                          ? "#647188"
                          : batchRun.status === "COMPLETED"
                            ? "#10B981"
                            : "#3B82F6",
                  }}
                />
              </div>

              {!batchPanelCollapsed && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", maxHeight: 96, overflowY: "auto" }} className="ot-studio-scroll">
                  {batchRun.items.map((item) => {
                    const epLive = projectEpisodes.find((e) => e.ep_uid === item.ep_uid);
                    const blockedCount = epLive?.blocked_groups_count ?? item.blocked_count ?? 0;
                    const isFailed = item.storyboard_status === "FAILED" || item.prompts_status === "FAILED";
                    const isRunning = item.storyboard_status === "RUNNING" || item.prompts_status === "RUNNING";
                    const hasBlocked = !isFailed && !isRunning && blockedCount > 0;
                    const isDone =
                      !isFailed &&
                      !isRunning &&
                      !hasBlocked &&
                      (batchRun.mode === "storyboards"
                        ? item.storyboard_status === "DONE" || item.storyboard_status === "SKIPPED"
                        : batchRun.mode === "prompts"
                          ? item.prompts_status === "DONE" || item.prompts_status === "SKIPPED"
                          : (item.prompts_status === "DONE" || item.prompts_status === "SKIPPED"));
                    const chipBg = isFailed || hasBlocked
                      ? "rgba(239, 68, 68, 0.16)"
                      : isRunning
                        ? "rgba(37, 99, 235, 0.22)"
                        : isDone
                          ? "rgba(16, 185, 129, 0.14)"
                          : "#10141D";
                    const chipBorder = isFailed || hasBlocked
                      ? "#EF4444"
                      : isRunning
                        ? "#3B82F6"
                        : isDone
                          ? "rgba(16, 185, 129, 0.45)"
                          : "#232C3D";
                    const tipBase =
                      item.error ||
                      `分镜: ${item.storyboard_status} | 提示词: ${item.prompts_status}${item.groups_count ? ` (${item.groups_count}组)` : ""}`;
                    const tip = hasBlocked ? `${tipBase} | 含 ${blockedCount} 个阻塞报错组` : tipBase;

                    return (
                      <button
                        key={item.ep_uid}
                        type="button"
                        onClick={() => void openEpisode(item.ep_uid)}
                        title={tip}
                        style={{
                          padding: "3px 8px",
                          borderRadius: 5,
                          border: `1px solid ${chipBorder}`,
                          background: chipBg,
                          color: isFailed || hasBlocked ? "#FCA5A5" : isRunning ? "#93C5FD" : isDone ? "#6EE7B7" : "#9AA7BD",
                          fontSize: 11,
                          fontFamily: "monospace",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                      >
                        <span>{item.episode_id}</span>
                        <span>
                          {isFailed
                            ? "✕"
                            : isRunning
                              ? "●"
                              : hasBlocked
                                ? `⚠${blockedCount}`
                                : item.prompts_status === "DONE"
                                  ? `词${item.groups_count ?? ""}`
                                  : item.storyboard_status === "DONE"
                                    ? "镜✓"
                                    : item.prompts_status === "SKIPPED" || item.storyboard_status === "SKIPPED"
                                      ? "跳"
                                      : "待"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Live LLM Stream Preview */}
      {(llmStreamChars > 0 ||
        (busyLabel &&
          (busyLabel.includes("分镜") ||
            busyLabel.includes("提示词") ||
            busyLabel.includes("重生成") ||
            busyLabel.includes("重编译")))) && (
        <div style={{ padding: "0 20px 10px" }}>
          <div className="ot-panel is-running" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
              <span style={{ color: "#93C5FD", fontWeight: 700 }}>
                {busyLabel || "AI 实时生成中..."}
              </span>
              <span style={{ color: "#34D399", fontFamily: "monospace" }}>
                已实时输出 {llmStreamChars} 字
              </span>
            </div>
            <pre
              ref={streamBoxRef}
              className="ot-studio-scroll"
              style={{
                margin: 0,
                maxHeight: 170,
                overflowY: "auto",
                padding: 10,
                borderRadius: 6,
                background: "#0B0E14",
                border: "1px solid #1E293B",
                color: "#CBD5E1",
                fontSize: 11.5,
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                fontFamily: "monospace",
              }}
            >
              {llmStreamText || "正在连接模型并建立上下文（已禁止调用文件工具，正在准备纯文本输出）..."}
            </pre>
          </div>
        </div>
      )}

      {/* Optional Import Drawer */}
      {stageMode === "prompts" && showImport && (
        <div style={{ padding: "0 20px 10px" }}>
          <div className="ot-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 12, fontWeight: 700 }}>粘贴或修改完整 draft.md 后解析入库：</span>
              <div style={{ display: "flex", gap: 6 }}>
                <button type="button" className="ot-btn" onClick={() => setShowImport(false)}>收起</button>
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  onClick={() =>
                    void runBusy("解析 draft.md...", async () => {
                      await studioApi.parseDraft(episode.ep_uid, rawDraft);
                      setShowImport(false);
                    })
                  }
                >
                  解析入库
                </button>
              </div>
            </div>
            <textarea
              className="ot-input ot-studio-scroll"
              style={{ height: 140, fontFamily: "monospace" }}
              value={rawDraft}
              onChange={(e) => setRawDraft(e.target.value)}
            />
          </div>
        </div>
      )}

      {/* Main Content */}
      <div className="ot-studio-scroll" style={{ flex: 1, minHeight: 0, padding: "0 20px 14px", overflowY: "auto" }}>
        {stageMode === "storyboard" ? (
          <div className="ot-panel" style={{ padding: 14, height: "100%", display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, color: "#9AA7BD" }}>
              <span>
                分镜文件：<code style={{ color: "#93C5FD" }}>{episode.episode_id}/03_storyboard/{episode.episode_id}_storyboard.md</code>
                {storyboardDraft.trim() ? ` ｜ 当前 ${storyboardDraft.length} 字` : " ｜ 尚未撰写"}
              </span>
              <span>已绑定本集白名单资产 {assets.filter((a) => a.status === "READY").length} 项（生成时自动锚定文件名）</span>
            </div>
            <textarea
              className="ot-input ot-studio-scroll"
              style={{
                flex: 1,
                minHeight: 360,
                resize: "none",
                fontFamily: "monospace",
                fontSize: 12.5,
                lineHeight: 1.6,
              }}
              placeholder={
                "点击上方【AI 生成电影级分镜】由大模型根据剧本+已绑定的本地资产直接撰写；\n也可以点【导入本地分镜 .md】载入你现成的电影级分镜脚本，核对修改后点【下一步：基于分镜生成提示词 →】。"
              }
              value={storyboardDraft}
              onChange={(e) => setStoryboardDraft(e.target.value)}
            />
          </div>
        ) : groups.length === 0 ? (
          <div className="ot-panel" style={{ padding: 48, textAlign: "center", color: "#9AA7BD" }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>
              {isCreativeItem ? "当前创意单尚未生成镜头卡" : "本集尚未生成提示词"}
            </div>
            <div style={{ fontSize: 12, color: "#647188", marginBottom: 16 }}>
              {isCreativeItem
                ? "请在上方策划区选择「手动创意 / 视频反推 / 剧本选集延申」一键生成节拍与镜头卡，或点击右上角【+ 新增镜头卡】手动编排。"
                : episodeDetail.storyboard_text.trim()
                  ? "✓ 已检测到电影级分镜脚本，点击右上角【AI 生成提示词】将严格依据该分镜编译各组 Seedance 提示词。"
                  : "建议先切到【① 电影级分镜脚本】撰写或导入分镜；也可以直接点击右上角【AI 生成提示词】或【导入 draft.md】。"}
            </div>
          </div>
        ) : viewMode === "graph" ? (
          <div
            ref={canvasRef}
            className="ot-panel"
            style={{
              position: "relative",
              padding: 16,
              minHeight: "100%",
              display: "grid",
              gridTemplateColumns: "280px 1fr 390px",
              gap: 36,
              alignItems: "start",
              background: "radial-gradient(circle at 1px 1px, rgba(255,255,255,0.035) 1px, transparent 0) 0 0 / 22px 22px, var(--st-panel)",
            }}
          >
            {/* SVG Bezier Wires */}
            <svg
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                pointerEvents: "none",
                zIndex: 1,
              }}
            >
              {edges.map((e, idx) => (
                <path
                  key={idx}
                  d={e.d}
                  fill="none"
                  stroke={e.color}
                  strokeWidth={1.6}
                  strokeDasharray={e.dashed ? "5 4" : undefined}
                />
              ))}
            </svg>

            {/* Col 1: Whitelist Assets */}
            <div style={{ position: "relative", zIndex: 2, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#CBD5E1", marginBottom: 2 }}>
                本集白名单资产
              </div>
              {assets.map((a) => (
                <div
                  key={a.asset_uid}
                  ref={(el) => {
                    assetRefs.current[a.tag_name] = el;
                  }}
                  className={`ot-card ${a.status === "MISSING" ? "is-missing" : "is-ready"}`}
                  style={{ padding: 10, display: "flex", gap: 10, alignItems: "center" }}
                >
                  <img
                    src={mediaStreamUrl(a.abs_path) || ""}
                    alt={a.tag_name}
                    style={{ width: 46, height: 60, objectFit: "cover", borderRadius: 5, background: "#0B0E14", flexShrink: 0 }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis" }}>
                        {a.tag_name}
                      </span>
                      <StatusBadge status={a.status === "MISSING" ? "BLOCKED" : "SYNCED"} text={a.status === "MISSING" ? "缺图" : "已就绪"} />
                    </div>
                    <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 3 }}>
                      {a.script_alias || a.category}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Col 2: Parsed Shots */}
            <div style={{ position: "relative", zIndex: 2, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#CBD5E1", marginBottom: 2 }}>
                逐镜序列 (draft.md 解析)
              </div>
              {visibleGroups.flatMap((g) => {
                let shots: ParsedShot[] = [];
                try {
                  shots = JSON.parse(g.shots_json) as ParsedShot[];
                } catch {
                  shots = [];
                }
                const isDirty = g.status === "DIRTY";
                if (shots.length === 0) {
                  return [
                    <div
                      key={`${g.group_uid}_0`}
                      ref={(el) => {
                        shotRefs.current[`${g.group_uid}_0`] = el;
                      }}
                      className={`ot-card${isDirty ? " is-dirty" : ""}`}
                      style={{ padding: 10 }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 700 }}>{g.gid} 整组镜头</div>
                      <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 4 }}>
                        {g.prompt_text.slice(0, 70)}...
                      </div>
                    </div>,
                  ];
                }
                return shots.map((sh) => (
                  <div
                    key={`${g.group_uid}_${sh.num}`}
                    ref={(el) => {
                      shotRefs.current[`${g.group_uid}_${sh.num}`] = el;
                    }}
                    className={`ot-card${isDirty ? " is-dirty" : ""}`}
                    style={{ padding: 10 }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ fontSize: 12, fontWeight: 700 }}>
                        {g.gid}-镜{sh.num} {sh.position ? `· ${sh.position.slice(0, 18)}` : ""}
                      </span>
                      <span style={{ fontSize: 11, color: "#9AA7BD", background: "#10141D", padding: "1px 6px", borderRadius: 4 }}>
                        {(sh.end - sh.start).toFixed(1)}s
                      </span>
                    </div>
                    {sh.lines.length > 0 ? (
                      <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 4 }}>
                        台词：{sh.lines.join(" / ")}
                      </div>
                    ) : (
                      <div style={{ fontSize: 11, color: "#647188", marginTop: 4 }}>
                        {sh.performance.slice(0, 48)}...
                      </div>
                    )}
                  </div>
                ));
              })}
            </div>

            {/* Col 3: Dreamina Draw Unit Cards */}
            <div style={{ position: "relative", zIndex: 2, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#CBD5E1", marginBottom: 2 }}>
                即梦抽卡单元 (draw_queue.json)
              </div>
              {visibleGroups.map((g) => {
                let bindings: GroupBinding[] = [];
                try {
                  bindings = JSON.parse(g.bindings_json) as GroupBinding[];
                } catch {
                  bindings = [];
                }
                const pct = Math.min(100, Math.round((g.seconds / capacity) * 100));
                const cardCls =
                  g.status === "BLOCKED"
                    ? "is-blocked"
                    : g.status === "DIRTY"
                      ? "is-dirty"
                      : g.human_locked === 1 || g.status === "SYNCED"
                        ? "is-ready"
                        : "";

                return (
                  <div
                    key={g.group_uid}
                    ref={(el) => {
                      unitRefs.current[g.group_uid] = el;
                    }}
                    className={`ot-card ${cardCls}${highlightedGroupUid === g.group_uid ? " is-highlighted" : ""}`}
                    style={{ display: "flex", flexDirection: "column", gap: 9 }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: 14, fontWeight: 700 }}>{episode.episode_id}_{g.gid}</span>
                      <StatusBadge
                        status={g.human_locked === 1 && g.status !== "DIRTY" && g.status !== "BLOCKED" ? "SYNCED" : g.status}
                        text={g.human_locked === 1 && g.status === "LOCKED" ? "已锁本" : undefined}
                      />
                    </div>

                    {/* Capacity Gears + Saturation Bar */}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        <span style={{ fontSize: 11, color: "#9AA7BD" }}>时长:</span>
                        <span className={`ot-gear-pill${g.seconds <= 15 ? " is-active" : ""}`}>15s</span>
                        <span className={`ot-gear-pill${g.seconds > 15 ? " is-active" : ""}`}>30s</span>
                      </div>
                      <span style={{ fontSize: 11, color: "#9AA7BD" }}>
                        {g.seconds}s / {capacity}s
                      </span>
                    </div>
                    <div style={{ height: 5, borderRadius: 99, background: "#0B0E14", overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${pct}%`,
                          height: "100%",
                          background: g.status === "DIRTY" ? "#F59E0B" : "#10B981",
                        }}
                      />
                    </div>

                    {/* Bound Reference Chips */}
                    {bindings.length > 0 && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <span style={{ fontSize: 11, color: "#647188" }}>参考:</span>
                        {bindings.map((b) => {
                          const abs = assetUrlMap.get(b.tag);
                          return (
                            <span
                              key={b.tag}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 4,
                                padding: "2px 6px",
                                borderRadius: 4,
                                background: "#10141D",
                                border: `1px solid ${b.missing ? "#EF4444" : "#263145"}`,
                                fontSize: 11,
                              }}
                            >
                              {abs && (
                                <img
                                  src={mediaStreamUrl(abs)}
                                  alt={b.tag}
                                  style={{ width: 14, height: 14, borderRadius: 2, objectFit: "cover" }}
                                />
                              )}
                              <span>{b.tag}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {/* Blocked / Dirty Reason Banner */}
                    <GroupIssueAlert
                      group={g}
                      onRetime={() => openRetimeModal(g)}
                      onOpenEdit={() => openEditModal(g)}
                      onOpenIssues={(tab, filter) => openIssuesModal({ tab, filter })}
                    />

                    {/* Prompt Snippet */}
                    <div
                      onClick={() => openEditModal(g)}
                      style={{
                        fontSize: 11.5,
                        color: "#9AA7BD",
                        lineHeight: 1.5,
                        background: "#10141D",
                        padding: 8,
                        borderRadius: 6,
                        cursor: "pointer",
                        maxHeight: 68,
                        overflow: "hidden",
                      }}
                      title="点击查看或编辑完整提示词"
                    >
                      {g.prompt_text.slice(0, 140)}...
                    </div>

                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, fontSize: 11 }}
                        onClick={() => openEditModal(g)}
                      >
                        <Edit3 size={11} /> 编辑
                      </button>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, fontSize: 11 }}
                        onClick={() => openRetimeModal(g)}
                        title="调整单个镜头秒数并自动级联顺延后续镜头"
                      >
                        <Clock size={11} /> 调时
                      </button>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, fontSize: 11 }}
                        onClick={() =>
                          void runBusy(`仅重生成 ${g.gid}...`, () =>
                            studioApi.generatePrompts(episode.ep_uid, {
                              capacity,
                              groupGid: g.gid,
                              extraInstruction,
                            }),
                          )
                        }
                      >
                        <RefreshCw size={11} /> 仅重生成本卡
                      </button>
                      <button
                        type="button"
                        className={`ot-btn${g.human_locked === 1 ? "" : " ot-btn-primary"}`}
                        style={{ height: 26, fontSize: 11, marginLeft: "auto" }}
                        onClick={() =>
                          void runBusy(`${g.human_locked === 1 ? "解锁" : "锁本"} ${g.gid}...`, () =>
                            studioApi.lockGroup(g.group_uid, g.human_locked !== 1),
                          )
                        }
                      >
                        <Lock size={11} /> {g.human_locked === 1 ? "已锁本" : "锁本"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* List/Edit Mode */
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {visibleGroups.map((g) => {
              const beat = activeBlueprint?.beats?.find((b) => b.gid === g.gid);
              let groupBindings: GroupBinding[] = [];
              try {
                groupBindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
              } catch {
                groupBindings = [];
              }
              return (
                <ListGroupEditor
                  key={g.group_uid}
                  group={g}
                  allAssets={allUsableAssets}
                  beat={beat}
                  isCreative={isCreativeItem}
                  cardRef={(el) => {
                    unitRefs.current[g.group_uid] = el;
                  }}
                  highlighted={highlightedGroupUid === g.group_uid}
                  onSave={(text, sec) =>
                    runBusy(`保存 ${g.gid}...`, () =>
                      studioApi.updateGroup(g.group_uid, { prompt_text: text, seconds: sec }),
                    )
                  }
                  onUpdateMeta={(patch) =>
                    runBusy(`更新 ${g.gid} 配置...`, () => studioApi.updateGroup(g.group_uid, patch))
                  }
                  onOpenRemixFrame={(slot, modeOverride, extraParentUid) => {
                    const matchedUids = groupBindings
                      .map((b) => b.asset_uid || allUsableAssets.find((a) => a.tag_name === b.tag)?.asset_uid)
                      .filter((id): id is string => Boolean(id));
                    const initialParents = extraParentUid
                      ? [extraParentUid, ...matchedUids.filter((id) => id !== extraParentUid)].slice(0, 4)
                      : slot === "last" && g.keyframe_asset_uid
                        ? [g.keyframe_asset_uid, ...matchedUids.filter((id) => id !== g.keyframe_asset_uid)].slice(0, 4)
                        : matchedUids.slice(0, 4);
                    setRemixTarget({
                      group: g,
                      slot,
                      prompt:
                        modeOverride === "frame_replace"
                          ? `保持参考原帧构图、机位、光影与氛围不变，将画面主体替换为绑定的新资产（${groupBindings.map((b) => b.tag).join(" ") || "当前资产"}）：${beat?.keyframe_prompt || beat?.visual_desc || g.prompt_text}`
                          : slot === "first"
                            ? beat?.keyframe_prompt || beat?.visual_desc || g.prompt_text
                            : `保持画面主体与风格连贯，生成 ${g.gid} 结束状态尾帧：${beat?.visual_desc || g.prompt_text}`,
                      parents: initialParents,
                      mode: modeOverride || (initialParents.length > 0 ? "keyframe_staging" : "t2i"),
                      tagName:
                        modeOverride === "frame_replace"
                          ? `${episode.episode_id}_${g.gid}_换主体`
                          : `${episode.episode_id}_${g.gid}_${slot === "first" ? "首帧" : "尾帧"}`,
                    });
                  }}
                  onDelete={
                    isCreativeItem
                      ? () => runBusy(`删除 ${g.gid}...`, () => studioApi.deleteGroup(g.group_uid))
                      : undefined
                  }
                  onRetime={() => openRetimeModal(g)}
                  onOpenEdit={() => openEditModal(g)}
                  onOpenIssues={(tab, filter) => openIssuesModal({ tab, filter })}
                  onRegen={() =>
                    runBusy(`重生成 ${g.gid}...`, () =>
                      studioApi.generatePrompts(episode.ep_uid, {
                        capacity,
                        groupGid: g.gid,
                        extraInstruction,
                      }),
                    )
                  }
                  onLock={(locked) =>
                    runBusy(`切换锁本状态...`, () => studioApi.lockGroup(g.group_uid, locked))
                  }
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Expandable Current-Episode ContextSignal Errors Drawer */}
      {signalsDrawerOpen && episodeErrorItems.length > 0 && (
        <div className="ot-issues-popover ot-studio-scroll">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 2 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: "#FCA5A5" }}>
              {episode.episode_id} 阻塞报错清单（共 {episodeErrorItems.length} 项）
            </span>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              onClick={() => setSignalsDrawerOpen(false)}
            >
              收起
            </button>
          </div>
          {episodeErrorItems.map((item) => (
            <div
              key={item.key}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "5px 8px",
                borderRadius: 6,
                background: "rgba(239, 68, 68, 0.08)",
                border: "1px solid rgba(239, 68, 68, 0.25)",
                fontSize: 11.5,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <span
                  style={{
                    fontFamily: "monospace",
                    fontSize: 10.5,
                    fontWeight: 700,
                    padding: "1px 6px",
                    borderRadius: 4,
                    background: "#1B2230",
                    color: "#E2E8F0",
                    flexShrink: 0,
                  }}
                >
                  {item.gid || "全集"}
                </span>
                <span style={{ color: "#FCA5A5" }}>{item.msg}</span>
              </div>
              <button
                type="button"
                className="ot-btn"
                style={{ height: 22, padding: "0 8px", fontSize: 11, flexShrink: 0 }}
                onClick={() => scrollToGroupCard(item.groupUid)}
              >
                定位
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Bottom Sticky ContextSignal Bar */}
      <div className="ot-bottom-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 14, fontSize: 12 }}>
          <span style={{ color: "#9AA7BD", fontWeight: 600 }}>ContextSignal 实时体检：</span>
          {episodeErrorItems.length === 0 ? (
            <span style={{ color: "#34D399", display: "inline-flex", alignItems: "center", gap: 4 }}>
              <CheckCircle2 size={13} /> 白名单与时码校验通过
            </span>
          ) : (
            <button
              type="button"
              className="ot-btn ot-btn-danger"
              style={{ height: 26, padding: "0 10px", fontSize: 11.5 }}
              onClick={() => setSignalsDrawerOpen((v) => !v)}
              title="点击展开或收起本集阻塞报错明细并快速定位"
            >
              <AlertCircle size={13} />
              <span>发现 {episodeErrorItems.length} 处阻塞报错</span>
              {signalsDrawerOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
            </button>
          )}
          <span style={{ color: "#34D399" }}>✓ 已锁本 {totalLocked}/{groups.length} 组</span>
          {dirtyGroups.length > 0 && (
            <span style={{ color: "#FBBF24" }}>⚠ 待重编译 {dirtyGroups.length} 组</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 26, fontSize: 11.5 }}
            disabled={!episodeDetail.draft_text.trim()}
            onClick={() =>
              void runBusy(`重新体检 ${episode.episode_id}...`, () =>
                studioApi.parseDraft(episode.ep_uid, episodeDetail.draft_text, true),
              )
            }
          >
            <RefreshCw size={11} /> 重新体检本集
          </button>
          <button
            type="button"
            className="ot-btn"
            style={{ height: 26, fontSize: 11.5 }}
            onClick={() =>
              openIssuesModal({
                tab: blockedProjectEpCount > 0 ? "missing_assets" : "find_replace",
              })
            }
          >
            <Wrench size={11} /> 全剧批改中心
          </button>
        </div>
      </div>

      {/* Edit Prompt Modal (with Root Cause & Fix Plan Diagnostics) */}
      {editingGroup && (() => {
        const diagnoses = diagnoseGroupIssues(
          editingGroup,
          editPromptText,
          globalAssets,
          assets,
        );
        const hasIssues = diagnoses.length > 0;
        const aiRepairInstruction = [
          extraInstruction,
          diagnoses.length > 0
            ? `【定向修错】请严格保留本组剧情与时长，重点修复 ${editingGroup.gid} 的以下问题：\n${diagnoses
                .map((d) => `- ${d.rawMsg}`)
                .join("\n")}`
            : undefined,
        ]
          .filter(Boolean)
          .join("\n\n");

        return (
          <div className="ot-modal-backdrop" onClick={() => setEditingGroup(null)}>
            <div
              className="ot-panel"
              style={{
                width: hasIssues ? "min(1160px, 95vw)" : "min(800px, 92vw)",
                height: hasIssues ? "min(820px, 90vh)" : "auto",
                maxHeight: "92vh",
                padding: 18,
                display: "flex",
                flexDirection: "column",
                gap: 12,
                overflow: "hidden",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 15, fontWeight: 700 }}>
                    编辑提示词：{episode.episode_id}_{editingGroup.gid}
                  </span>
                  <StatusBadge
                    status={editingGroup.human_locked === 1 && editingGroup.status !== "DIRTY" && editingGroup.status !== "BLOCKED" ? "SYNCED" : editingGroup.status}
                    text={editingGroup.human_locked === 1 && editingGroup.status === "LOCKED" ? "已锁本" : undefined}
                  />
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <label style={{ fontSize: 12, color: "#9AA7BD" }}>
                    秒数:
                    <input
                      type="number"
                      min={4}
                      max={30}
                      className="ot-input"
                      style={{ width: 64, marginLeft: 6 }}
                      value={editSeconds}
                      onChange={(e) => setEditSeconds(Number(e.target.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ width: 28, height: 28, padding: 0 }}
                    onClick={() => setEditingGroup(null)}
                    aria-label="关闭"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "grid",
                  gridTemplateColumns: hasIssues ? "390px minmax(0, 1fr)" : "minmax(0, 1fr)",
                  gap: 14,
                  overflow: "hidden",
                }}
              >
                {hasIssues && (
                  <div
                    className="ot-studio-scroll"
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                      overflowY: "auto",
                      paddingRight: 4,
                    }}
                  >
                    <div
                      style={{
                        padding: "8px 10px",
                        borderRadius: 7,
                        background: "rgba(239, 68, 68, 0.1)",
                        border: "1px solid rgba(239, 68, 68, 0.35)",
                        fontSize: 12,
                        color: "#FCA5A5",
                      }}
                    >
                      <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                        <AlertTriangle size={13} /> 问题根源与修改方案（{diagnoses.length} 项）
                      </div>
                      <div style={{ fontSize: 11, color: "#CBD5E1", marginTop: 3 }}>
                        点击下方「定位行」可在右侧编辑器选中高亮；或直接使用一键修复按钮后点「保存并重新体检」。
                      </div>
                    </div>

                    {diagnoses.map((diag) => (
                      <div
                        key={diag.id}
                        className="ot-card is-blocked"
                        style={{ padding: 11, display: "flex", flexDirection: "column", gap: 8 }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="ot-badge-err">{diag.categoryLabel}</span>
                          <span style={{ fontSize: 12, fontWeight: 600, color: "#FEE2E2", lineHeight: 1.4 }}>
                            {diag.rawMsg}
                          </span>
                        </div>

                        <div
                          style={{
                            padding: "6px 8px",
                            borderRadius: 5,
                            background: "rgba(15, 23, 42, 0.7)",
                            border: "1px solid #263145",
                            fontSize: 11.5,
                            lineHeight: 1.5,
                            color: "#FCA5A5",
                          }}
                        >
                          <strong style={{ color: "#F87171" }}>问题根源：</strong>
                          {diag.rootCause}
                        </div>

                        <div
                          style={{
                            padding: "6px 8px",
                            borderRadius: 5,
                            background: "rgba(16, 185, 129, 0.08)",
                            border: "1px solid rgba(16, 185, 129, 0.28)",
                            fontSize: 11.5,
                            lineHeight: 1.5,
                            color: "#A7F3D0",
                          }}
                        >
                          <strong style={{ color: "#34D399" }}>修改方案：</strong>
                          {diag.fixGuide}
                        </div>

                        {diag.matchedLines.length > 0 && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            <span style={{ fontSize: 11, color: "#9AA7BD", fontWeight: 600 }}>
                              定位出错行（点击跳转到右侧对应位置）：
                            </span>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                              {diag.matchedLines.map((ln) => (
                                <button
                                  key={`${diag.id}_${ln.lineNo}_${ln.startOffset}`}
                                  type="button"
                                  className="ot-btn"
                                  style={{
                                    height: "auto",
                                    minHeight: 24,
                                    padding: "3px 8px",
                                    fontSize: 11,
                                    justifyContent: "flex-start",
                                    textAlign: "left",
                                    fontFamily: "monospace",
                                    color: "#93C5FD",
                                  }}
                                  onClick={() => focusEditTextareaLine(ln.startOffset, ln.endOffset)}
                                >
                                  <span style={{ color: "#60A5FA", flexShrink: 0 }}>L{ln.lineNo}:</span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {ln.text}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {diag.quickActions.length > 0 && (
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
                            {diag.quickActions.map((act, aIdx) => (
                              <button
                                key={aIdx}
                                type="button"
                                className={`ot-btn${
                                  act.kind === "apply_text" && act.tone === "primary"
                                    ? " ot-btn-primary"
                                    : act.kind === "apply_text" && act.tone === "amber"
                                      ? " ot-btn-amber"
                                      : act.kind === "ai_regen"
                                        ? " ot-btn-amber"
                                        : ""
                                }`}
                                style={{ height: 25, padding: "0 9px", fontSize: 11 }}
                                onClick={() => {
                                  if (act.kind === "apply_text") {
                                    setEditPromptText(act.nextText);
                                    setEditInlineNotice({
                                      kind: "ok",
                                      text: `${act.summary}。请点击右下角「保存并重新体检」生效。`,
                                    });
                                  } else if (act.kind === "open_retime") {
                                    const targetG = editingGroup;
                                    setEditingGroup(null);
                                    openRetimeModal(targetG);
                                  } else if (act.kind === "open_batch_modal") {
                                    setEditingGroup(null);
                                    openIssuesModal({ tab: act.tab, filter: act.filter });
                                  } else if (act.kind === "ai_regen") {
                                    const gid = editingGroup.gid;
                                    setEditingGroup(null);
                                    void runBusy(`AI 定向修复 ${gid}...`, () =>
                                      studioApi.generatePrompts(episode.ep_uid, {
                                        capacity,
                                        groupGid: gid,
                                        extraInstruction: aiRepairInstruction,
                                      }),
                                    );
                                  }
                                }}
                              >
                                {act.label}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0 }}>
                  {editInlineNotice && (
                    <div
                      style={{
                        padding: "7px 10px",
                        borderRadius: 6,
                        fontSize: 11.5,
                        background:
                          editInlineNotice.kind === "ok"
                            ? "rgba(16, 185, 129, 0.14)"
                            : "rgba(239, 68, 68, 0.16)",
                        border: `1px solid ${
                          editInlineNotice.kind === "ok"
                            ? "rgba(16, 185, 129, 0.45)"
                            : "rgba(239, 68, 68, 0.45)"
                        }`,
                        color: editInlineNotice.kind === "ok" ? "#6EE7B7" : "#FCA5A5",
                      }}
                    >
                      {editInlineNotice.text}
                    </div>
                  )}
                  <textarea
                    ref={editTextareaRef}
                    className="ot-input ot-studio-scroll"
                    style={{
                      flex: 1,
                      minHeight: 340,
                      height: hasIssues ? "100%" : 380,
                      resize: "none",
                      fontFamily: "monospace",
                      fontSize: 12.5,
                      lineHeight: 1.55,
                    }}
                    value={editPromptText}
                    onChange={(e) => setEditPromptText(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div>
                  {editingGroup.status === "BLOCKED" && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-amber"
                      disabled={editSaving}
                      onClick={() => {
                        const gid = editingGroup.gid;
                        setEditingGroup(null);
                        void runBusy(`AI 定向修复 ${gid}...`, () =>
                          studioApi.generatePrompts(episode.ep_uid, {
                            capacity,
                            groupGid: gid,
                            extraInstruction: aiRepairInstruction,
                          }),
                        );
                      }}
                    >
                      <Sparkles size={13} /> AI 定向修复本组
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" className="ot-btn" onClick={() => setEditingGroup(null)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    disabled={editSaving}
                    onClick={() => void handleSaveEditModal()}
                  >
                    <Save size={13} /> {editSaving ? "保存并体检中..." : "保存并重新体检"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Ripple Shot Retimer Modal */}
      {retimingGroup && (() => {
        let cursor = 0;
        const cascaded = retimeShots.map((sh) => {
          const start = Math.round(cursor * 10) / 10;
          const end = Math.round((cursor + sh.duration) * 10) / 10;
          cursor = end;
          return { ...sh, newStart: start, newEnd: end };
        });
        const newTotal = Math.round(cursor * 10) / 10;
        const overCap = newTotal > capacity;
        const hasUndersized = cascaded.some((sh) => sh.requiredMin && sh.duration < sh.requiredMin);

        const updateDur = (index: number, nextDur: number) => {
          const clamped = Math.max(0.5, Math.round(nextDur * 10) / 10);
          setRetimeShots((prev) =>
            prev.map((item, idx) => (idx === index ? { ...item, duration: clamped } : item)),
          );
        };

        return (
          <div className="ot-modal-backdrop" onClick={() => setRetimingGroup(null)}>
            <div
              className="ot-panel"
              style={{ width: "min(760px, 94vw)", maxHeight: "88vh", padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 700 }}>
                    波纹调时工具：{retimingGroup.gid}（调整单镜秒数，后续镜头与组总长自动顺延）
                  </div>
                  <div style={{ fontSize: 12, color: overCap ? "#F87171" : "#34D399", marginTop: 3 }}>
                    新组总长：{newTotal} 秒 / 上限 {capacity} 秒 {overCap ? "（⚠ 超出上限，请缩短无对白镜头）" : "✓ 符合时长上限"}
                  </div>
                </div>
                {hasUndersized && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-amber"
                    onClick={() =>
                      setRetimeShots((prev) =>
                        prev.map((item) =>
                          item.requiredMin && item.duration < item.requiredMin
                            ? { ...item, duration: item.requiredMin }
                            : item,
                        ),
                      )
                    }
                  >
                    <Sparkles size={12} /> 一键按语速补齐
                  </button>
                )}
              </div>

              <div className="ot-studio-scroll" style={{ flex: 1, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
                {cascaded.length === 0 ? (
                  <div style={{ padding: 24, textAlign: "center", color: "#9AA7BD", fontSize: 12.5 }}>
                    未能从该组解析出逐镜时间段落，请使用【编辑】直接修改提示词。
                  </div>
                ) : (
                  cascaded.map((sh, idx) => {
                    const needsMore = Boolean(sh.requiredMin && sh.duration < sh.requiredMin);
                    const timeChanged = sh.newStart !== sh.origStart || sh.newEnd !== sh.origEnd;
                    return (
                      <div
                        key={sh.num}
                        className={`ot-card${needsMore ? " is-blocked" : ""}`}
                        style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 12 }}
                      >
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span style={{ fontSize: 13, fontWeight: 700 }}>镜头 {sh.num}</span>
                            <span style={{ fontSize: 11.5, fontFamily: "monospace", color: timeChanged ? "#60A5FA" : "#9AA7BD" }}>
                              {sh.origStart}–{sh.origEnd}s → {sh.newStart}–{sh.newEnd}s
                            </span>
                            {needsMore && (
                              <span style={{ fontSize: 11, color: "#FCA5A5" }}>
                                ⚠ 语速体检需 ≥ {sh.requiredMin}s
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {sh.summary}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                            onClick={() => updateDur(idx, sh.duration - 0.5)}
                          >
                            -0.5s
                          </button>
                          <input
                            type="number"
                            step={0.5}
                            min={0.5}
                            max={30}
                            className="ot-input"
                            style={{ width: 64, height: 26, textAlign: "center", fontFamily: "monospace" }}
                            value={sh.duration}
                            onChange={(e) => updateDur(idx, Number(e.target.value) || 0.5)}
                          />
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 26, padding: "0 8px", fontSize: 11 }}
                            onClick={() => updateDur(idx, sh.duration + 0.5)}
                          >
                            +0.5s
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="ot-btn" onClick={() => setRetimingGroup(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  disabled={cascaded.length === 0}
                  onClick={() => {
                    const targetUid = retimingGroup.group_uid;
                    const targetGid = retimingGroup.gid;
                    const durs = retimeShots.map((s) => s.duration);
                    setRetimingGroup(null);
                    void runBusy(`波纹调时并重检 ${targetGid}...`, () =>
                      studioApi.retimeGroup(targetUid, durs),
                    );
                  }}
                >
                  <CheckCircle2 size={13} /> 应用并重新体检
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Batch Generate Modal */}
      <BatchGenerateModal
        open={batchModalOpen}
        initialMode={batchInitialMode}
        projectCode={episodeDetail.project.project_code}
        episodes={projectEpisodes}
        defaultCapacity={capacity}
        initialInstruction={directorPrompt}
        initialSelectedEpUids={batchPreselectedUids}
        initialSkipExisting={batchInitialSkipExisting}
        onClose={() => setBatchModalOpen(false)}
        onStarted={() => {
          setBatchPanelCollapsed(false);
          setBatchPanelDismissed(false);
          void refreshBatchStatus();
        }}
        onError={(msg) => setError(msg)}
      />

      <AssetRemixModal
        open={Boolean(remixTarget)}
        projectCode={project.project_code}
        episodeId={episode.episode_id}
        defaultRatio={remixTarget?.group.aspect || project.aspect_ratio}
        assets={allUsableAssets}
        initialMode={remixTarget?.mode || "keyframe_staging"}
        initialParentUids={remixTarget?.parents || []}
        initialPrompt={remixTarget?.prompt || ""}
        initialTagName={remixTarget?.tagName || ""}
        initialCategory="keyframe"
        bindGroupUid={remixTarget?.group.group_uid}
        bindSlot={remixTarget?.slot}
        onClose={() => setRemixTarget(null)}
        onSuccess={async () => {
          await openProject(project.project_code, false);
          await refreshActiveEpisode();
        }}
      />

      <TemplateLibraryModal
        open={showTemplateModal}
        epUid={episode.ep_uid}
        defaultCategoryId={creativeCategoryId}
        onClose={() => setShowTemplateModal(false)}
        onApplied={async () => {
          await refreshActiveEpisode();
          await refreshProjectEpisodes();
        }}
      />

      <CloneVariantModal
        open={showCloneModal}
        sourceEpisode={episode}
        groups={groups}
        allAssets={allUsableAssets}
        onClose={() => setShowCloneModal(false)}
        onCloned={async (newEpUid) => {
          await refreshProjectEpisodes();
          await openEpisode(newEpUid, 2);
        }}
      />
    </div>
  );
}

function GroupIssueAlert({
  group,
  onRetime,
  onOpenEdit,
  onOpenIssues,
}: {
  group: StudioDrawGroup;
  onRetime: () => void;
  onOpenEdit: () => void;
  onOpenIssues: (tab: "missing_assets" | "all_issues" | "find_replace", filter?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (group.status !== "BLOCKED" && group.status !== "DIRTY") {
    return null;
  }

  let msgs: string[] = [];
  if (group.status === "BLOCKED") {
    try {
      const sigs = JSON.parse(group.signals_json || "[]") as ContextSignal[];
      msgs = Array.from(new Set(sigs.filter((s) => s.level === "error").map((s) => s.msg)));
    } catch {
      msgs = [];
    }
  }
  if (msgs.length === 0 && group.dirty_reason) {
    msgs = [group.dirty_reason];
  }
  if (msgs.length === 0) return null;

  const missingMatch = msgs.join("\n").match(/\[MISSING_ASSET:\s*([^\]]+)\]/);
  const unboundMatch =
    msgs.join("\n").match(/未在【参考绑定】登记的标签\s+(@[^\s，。；：、（）()【】]+)/) ||
    msgs.join("\n").match(/标签\s+(@[^\s，。；：、（）()【】]+)\s+与已知图片文件名不匹配/);
  const hasTimingIssue = msgs.some((m) => /语速需约/.test(m));
  const visibleMsgs = expanded ? msgs : msgs.slice(0, 3);
  const hiddenCount = msgs.length - visibleMsgs.length;
  const primaryDiag = group.status === "BLOCKED" ? describeIssueRootCauseAndFix(msgs[0]) : null;

  return (
    <div
      style={{
        fontSize: 11.5,
        lineHeight: 1.45,
        padding: "8px 10px",
        borderRadius: 6,
        background: group.status === "BLOCKED" ? "rgba(239, 68, 68, 0.14)" : "rgba(245, 158, 11, 0.14)",
        border: `1px solid ${group.status === "BLOCKED" ? "rgba(239, 68, 68, 0.45)" : "rgba(245, 158, 11, 0.45)"}`,
        color: group.status === "BLOCKED" ? "#FCA5A5" : "#FCD34D",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      {visibleMsgs.map((m, idx) => (
        <div key={idx} style={{ wordBreak: "break-word", fontWeight: idx === 0 ? 600 : 400 }}>
          {msgs.length > 1 ? `• ${m}` : m}
        </div>
      ))}

      {primaryDiag && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
            paddingTop: 4,
            borderTop: "1px solid rgba(239, 68, 68, 0.25)",
            fontSize: 11,
          }}
        >
          <div style={{ color: "#FECACA" }}>
            <strong>根源：</strong>{primaryDiag.rootCause}
          </div>
          <div style={{ color: "#6EE7B7" }}>
            <strong>方案：</strong>{primaryDiag.fixGuide}
          </div>
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 2 }}>
        {group.status === "BLOCKED" && (
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
            onClick={onOpenEdit}
          >
            <Edit3 size={10} /> 诊断与修改
          </button>
        )}
        {hiddenCount > 0 && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
            onClick={() => setExpanded(true)}
          >
            +{hiddenCount} 更多
          </button>
        )}
        {expanded && msgs.length > 3 && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
            onClick={() => setExpanded(false)}
          >
            收起
          </button>
        )}
        {missingMatch?.[1] && (
          <button
            type="button"
            className="ot-btn ot-btn-danger"
            style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
            onClick={() => onOpenIssues("missing_assets", missingMatch[1].trim())}
          >
            批改此缺失资产
          </button>
        )}
        {unboundMatch?.[1] && (
          <button
            type="button"
            className="ot-btn ot-btn-amber"
            style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
            onClick={() => onOpenIssues("missing_assets", unboundMatch[1].trim())}
          >
            全剧批改此标签
          </button>
        )}
        {hasTimingIssue && (
          <button
            type="button"
            className="ot-btn"
            style={{ height: 22, padding: "0 8px", fontSize: 10.5 }}
            onClick={onRetime}
          >
            去调时
          </button>
        )}
      </div>
    </div>
  );
}

function ListGroupEditor({
  group,
  allAssets,
  beat,
  isCreative,
  cardRef,
  highlighted,
  onSave,
  onUpdateMeta,
  onOpenRemixFrame,
  onDelete,
  onRetime,
  onOpenEdit,
  onOpenIssues,
  onRegen,
  onLock,
}: {
  group: StudioDrawGroup;
  allAssets: StudioAsset[];
  beat?: CreativeBeat;
  isCreative?: boolean;
  cardRef?: (el: HTMLDivElement | null) => void;
  highlighted?: boolean;
  onSave: (text: string, sec: number) => Promise<void>;
  onUpdateMeta: (patch: {
    video_mode?: VideoGenMode;
    keyframe_asset_uid?: string | null;
    endframe_asset_uid?: string | null;
    seconds?: number;
  }) => Promise<void>;
  onOpenRemixFrame: (slot: "first" | "last", modeOverride?: RemixMode, extraParentUid?: string) => void;
  onDelete?: () => Promise<void>;
  onRetime: () => void;
  onOpenEdit: () => void;
  onOpenIssues: (tab: "missing_assets" | "all_issues" | "find_replace", filter?: string) => void;
  onRegen: () => Promise<void>;
  onLock: (locked: boolean) => Promise<void>;
}) {
  const [text, setText] = useState(group.prompt_text);
  const [sec, setSec] = useState(group.seconds);

  useEffect(() => {
    setText(group.prompt_text);
    setSec(group.seconds);
  }, [group.prompt_text, group.seconds]);

  const videoMode: VideoGenMode = group.video_mode || "multimodal_ref";
  const keyframeAsset = group.keyframe_asset_uid
    ? allAssets.find((a) => a.asset_uid === group.keyframe_asset_uid)
    : undefined;
  const endframeAsset = group.endframe_asset_uid
    ? allAssets.find((a) => a.asset_uid === group.endframe_asset_uid)
    : undefined;
  let sourceClip: VideoSegmentInfo | null = null;
  try {
    sourceClip = group.source_clip_json
      ? (JSON.parse(group.source_clip_json) as VideoSegmentInfo)
      : null;
  } catch {
    sourceClip = null;
  }
  const sourceFrameAsset = sourceClip?.frame_asset_uid
    ? allAssets.find((a) => a.asset_uid === sourceClip?.frame_asset_uid)
    : undefined;

  return (
    <div
      ref={cardRef}
      className={`ot-card ${group.status === "DIRTY" ? "is-dirty" : group.status === "BLOCKED" ? "is-blocked" : group.human_locked === 1 ? "is-ready" : ""}${highlighted ? " is-highlighted" : ""}`}
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, fontSize: 14 }}>
            {group.gid}
            {beat?.title ? ` · ${beat.title}` : ""}
          </span>
          <div style={{ display: "inline-flex", gap: 3 }}>
            {[5, 10, 15].map((preset) => (
              <button
                key={preset}
                type="button"
                className={`ot-btn${sec === preset ? " ot-btn-primary" : ""}`}
                style={{ height: 22, padding: "0 6px", fontSize: 10.5 }}
                onClick={() => {
                  setSec(preset);
                  void onUpdateMeta({ seconds: preset });
                }}
              >
                {preset}s
              </button>
            ))}
          </div>
          <input
            type="number"
            min={4}
            max={30}
            className="ot-input"
            style={{ width: 54, height: 24 }}
            value={sec}
            onChange={(e) => setSec(Number(e.target.value))}
          />
          <span style={{ fontSize: 11, color: "#9AA7BD" }}>秒 · {group.aspect}</span>
          <select
            className="ot-input"
            style={{ height: 24, fontSize: 11 }}
            value={videoMode}
            onChange={(e) => void onUpdateMeta({ video_mode: e.target.value as VideoGenMode })}
          >
            <option value="first_frame">首帧图生视频 (first_frame)</option>
            <option value="first_last_frame">首尾帧生视频 (first_last_frame)</option>
            <option value="multimodal_ref">多模态参考 (m2v)</option>
          </select>
          <StatusBadge status={group.status} />
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" className="ot-btn" onClick={() => void onSave(text, sec)}>保存修改</button>
          <button type="button" className="ot-btn" onClick={onOpenEdit}><Edit3 size={11} /> 诊断编辑</button>
          {!isCreative && (
            <>
              <button type="button" className="ot-btn" onClick={onRetime}><Clock size={11} /> 调时</button>
              <button type="button" className="ot-btn" onClick={() => void onRegen()}>重生成此组</button>
            </>
          )}
          <button
            type="button"
            className={`ot-btn${group.human_locked === 1 ? "" : " ot-btn-primary"}`}
            onClick={() => void onLock(group.human_locked !== 1)}
          >
            <Lock size={11} /> {group.human_locked === 1 ? "已锁本" : "锁本"}
          </button>
          {onDelete && (
            <button
              type="button"
              className="ot-btn ot-btn-danger"
              style={{ padding: "0 8px" }}
              title="删除此镜头卡"
              onClick={() => void onDelete()}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>
      </div>

      {/* Keyframe / Endframe staging slots */}
      {(isCreative || videoMode !== "multimodal_ref") && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: videoMode === "first_last_frame" ? "1fr 1fr" : "1fr",
            gap: 8,
            padding: 8,
            borderRadius: 7,
            background: "#0F141E",
            border: "1px solid #232C3D",
          }}
        >
          {/* First Frame Slot */}
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {keyframeAsset?.abs_path ? (
              <img
                src={mediaStreamUrl(keyframeAsset.abs_path) || ""}
                alt={keyframeAsset.tag_name}
                style={{ width: 52, height: 68, objectFit: "cover", borderRadius: 5, background: "#0B0E14", flexShrink: 0 }}
              />
            ) : (
              <div
                style={{
                  width: 52,
                  height: 68,
                  borderRadius: 5,
                  border: "1px dashed #323F57",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#647188",
                  flexShrink: 0,
                }}
              >
                <ImageIcon size={16} />
              </div>
            )}
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ fontSize: 11.5, fontWeight: 700, color: "#E2E8F0" }}>
                首帧定妆图 {keyframeAsset ? `· ${keyframeAsset.tag_name}` : "（未绑定）"}
              </div>
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                <select
                  className="ot-input"
                  style={{ height: 24, fontSize: 11, flex: 1, minWidth: 120 }}
                  value={group.keyframe_asset_uid || ""}
                  onChange={(e) =>
                    void onUpdateMeta({
                      keyframe_asset_uid: e.target.value || null,
                      video_mode: e.target.value && videoMode === "multimodal_ref" ? "first_frame" : videoMode,
                    })
                  }
                >
                  <option value="">从资产库选择首帧...</option>
                  {allAssets.map((a) => (
                    <option key={a.asset_uid} value={a.asset_uid}>
                      {a.tag_name} ({a.category})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                  onClick={() => onOpenRemixFrame("first")}
                >
                  <Wand2 size={11} /> Seedream 生成首帧
                </button>
                {sourceClip?.frame_asset_uid && (
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11, borderColor: "#A855F7", color: "#D8B4FE" }}
                    title="以拉片原镜头关键帧为结构参考，仅将画面主体/背景替换为选中新资产"
                    onClick={() => onOpenRemixFrame("first", "frame_replace", sourceClip?.frame_asset_uid)}
                  >
                    <RefreshCw size={11} /> 原帧换主体
                  </button>
                )}
              </div>
              {sourceClip && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2, fontSize: 10.5, color: "#9AA7BD" }}>
                  {(sourceFrameAsset?.abs_path || sourceClip.start_frame_path) && (
                    <img
                      src={mediaStreamUrl(sourceFrameAsset?.abs_path || sourceClip.start_frame_path) || ""}
                      alt={`原镜 #${sourceClip.index}`}
                      style={{ width: 28, height: 20, objectFit: "cover", borderRadius: 3 }}
                    />
                  )}
                  <span>
                    来源参考片段 #{sourceClip.index}（{sourceClip.start_sec}–{sourceClip.end_sec}s）
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Last Frame Slot */}
          {videoMode === "first_last_frame" && (
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {endframeAsset?.abs_path ? (
                <img
                  src={mediaStreamUrl(endframeAsset.abs_path) || ""}
                  alt={endframeAsset.tag_name}
                  style={{ width: 52, height: 68, objectFit: "cover", borderRadius: 5, background: "#0B0E14", flexShrink: 0 }}
                />
              ) : (
                <div
                  style={{
                    width: 52,
                    height: 68,
                    borderRadius: 5,
                    border: "1px dashed #323F57",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#647188",
                    flexShrink: 0,
                  }}
                >
                  <ImageIcon size={16} />
                </div>
              )}
              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ fontSize: 11.5, fontWeight: 700, color: "#E2E8F0" }}>
                  尾帧定妆图 {endframeAsset ? `· ${endframeAsset.tag_name}` : "（可选）"}
                </div>
                <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                  <select
                    className="ot-input"
                    style={{ height: 24, fontSize: 11, flex: 1, minWidth: 120 }}
                    value={group.endframe_asset_uid || ""}
                    onChange={(e) => void onUpdateMeta({ endframe_asset_uid: e.target.value || null })}
                  >
                    <option value="">从资产库选择尾帧...</option>
                    {allAssets.map((a) => (
                      <option key={a.asset_uid} value={a.asset_uid}>
                        {a.tag_name} ({a.category})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() => onOpenRemixFrame("last")}
                  >
                    <Wand2 size={11} /> Seedream 生成尾帧
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {beat?.keyframe_prompt && (
        <div style={{ fontSize: 11, color: "#9AA7BD", padding: "2px 4px" }}>
          <strong style={{ color: "#93C5FD" }}>首帧定妆建议：</strong>
          {beat.keyframe_prompt}
        </div>
      )}

      <GroupIssueAlert
        group={group}
        onRetime={onRetime}
        onOpenEdit={onOpenEdit}
        onOpenIssues={onOpenIssues}
      />
      <textarea
        className="ot-input ot-studio-scroll"
        style={{ height: 130, fontFamily: "monospace", lineHeight: 1.5 }}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}
