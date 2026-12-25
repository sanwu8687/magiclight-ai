import { useEffect, useState, type ChangeEvent } from "react";
import {
  ArrowRight,
  BookTemplate,
  ChevronDown,
  ChevronRight,
  Cpu,
  Eye,
  FileText,
  Film,
  Mic,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  Video,
  Wand2,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { isAsyncTaskResult, mediaStreamUrl, studioApi } from "../api";
import { CreativeProposalPool } from "../components/CreativeProposalPool";
import { DialogueLanguageSelect } from "../components/DialogueLanguageSelect";
import { ScriptLibraryPreviewModal } from "../components/ScriptLibraryPreviewModal";
import { VideoLibraryPanel } from "../components/VideoLibraryPanel";
import { useStudioStore } from "../store/useStudioStore";
import type {
  CreativeBlueprint,
  CreativeSourceType,
  ScriptComboRecommendation,
} from "../types";

function parseBlueprintSafe(raw?: string | null): CreativeBlueprint | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CreativeBlueprint;
  } catch {
    return null;
  }
}

function toAt(tag: string): string {
  const s = tag.trim();
  return s.startsWith("@") ? s : `@${s}`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = s.indexOf(",");
      resolve(commaIdx >= 0 ? s.slice(commaIdx + 1) : s);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

export function Tab2CreativePlan() {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    activeProject,
    activeEpisodeUid,
    episodeDetail,
    globalAssets,
    creativeCategories,
    scriptEpisodes,
    videoAnalyses,
    tab2PreferredSource,
    setTab2PreferredSource,
    openVideoLibraryView,
    llmSnapshot,
    localAiTools,
    refreshActiveEpisode,
    refreshProjectEpisodes,
    refreshScriptEpisodes,
    refreshLocalAiTools,
    refreshAutopilotRuns,
    openEpisode,
    setActiveTab,
    setCreateCreativeModalOpen,
    setAutopilotDrawerOpen,
    openTemplateModal,
    refreshTaskCenter,
    setBusy,
    setError,
  } = useStudioStore();

  const [showLocalAiDetails, setShowLocalAiDetails] = useState(false);
  const [scriptMenuOpen, setScriptMenuOpen] = useState(false);

  // Common duration / asset settings
  const [targetTotalSec, setTargetTotalSec] = useState<number>(30);
  const [defaultBeatSec, setDefaultBeatSec] = useState<number>(25);
  const [dialogueLanguage, setDialogueLanguage] = useState<string>("中文");
  const [selectedAssetUids, setSelectedAssetUids] = useState<string[]>([]);
  const [standaloneVideoView, setStandaloneVideoView] = useState(false);

  // SCRIPT_EXTEND state
  const [selectedEpNums, setSelectedEpNums] = useState<number[]>([]);
  const [scriptTextOverride, setScriptTextOverride] = useState("");
  const [comboFocusNote, setComboFocusNote] = useState("");
  const [recommendedCombos, setRecommendedCombos] = useState<ScriptComboRecommendation[]>([]);
  const [showScriptPasteBox, setShowScriptPasteBox] = useState(false);
  const [confirmClearProposals, setConfirmClearProposals] = useState(false);
  const [previewScriptEpNum, setPreviewScriptEpNum] = useState<number | null>(null);
  const [confirmClearScriptLib, setConfirmClearScriptLib] = useState(false);
  const [scriptProposalCount, setScriptProposalCount] = useState<number>(4);
  const [scriptFocusDir, setScriptFocusDir] = useState("");

  // MANUAL_BRIEF state
  const [briefText, setBriefText] = useState("");
  const [manualExtraNote, setManualExtraNote] = useState("");
  const [manualProposalCount, setManualProposalCount] = useState<number>(3);

  const ep = episodeDetail?.episode;
  const blueprint = parseBlueprintSafe(ep?.blueprint_json);
  const sourceType: CreativeSourceType =
    ep?.source_type && ep.source_type !== "DRAMA_EPISODE"
      ? ep.source_type
      : blueprint?.source_type || "MANUAL_BRIEF";
  const categoryId = ep?.category_id || activeProject?.default_category || "drama_promo";
  const groups = episodeDetail?.groups || [];

  const availableAssets = [
    ...globalAssets,
    ...(episodeDetail?.assets || []).filter(
      (ea) => !globalAssets.some((ga) => ga.asset_uid === ea.asset_uid),
    ),
  ];

  // Initialize controls cleanly when switching episode
  useEffect(() => {
    if (!ep) return;
    const bp = parseBlueprintSafe(ep.blueprint_json);
    setBriefText(bp?.brief_text || "");
    if (bp?.target_total_seconds && bp.target_total_seconds >= 25 && bp.target_total_seconds <= 90) {
      setTargetTotalSec(bp.target_total_seconds);
    }
    if (bp?.selected_episode_nums && bp.selected_episode_nums.length > 0) {
      setSelectedEpNums(bp.selected_episode_nums);
    } else if (scriptEpisodes.length > 0) {
      setSelectedEpNums((prev) => (prev.length > 0 ? prev : [scriptEpisodes[0].episode_num]));
    }
    if (bp?.dialogue_language?.trim()) {
      setDialogueLanguage(bp.dialogue_language.trim());
    } else {
      setDialogueLanguage("中文");
    }
    setScriptTextOverride(bp?.script_source_text || "");
    setConfirmClearProposals(false);
    setPreviewScriptEpNum(null);
    setConfirmClearScriptLib(false);
  }, [ep?.ep_uid]);

  // Honor navigation intents such as clicking Sidebar "批量视频"
  useEffect(() => {
    if (tab2PreferredSource !== "VIDEO_REMIX") return;
    setTab2PreferredSource(null);
    if (ep && ep.source_type !== "VIDEO_REMIX") {
      void studioApi
        .updateCreativeMeta(ep.ep_uid, { source_type: "VIDEO_REMIX" })
        .then(() => Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]))
        .catch(() => {});
    } else if (!ep) {
      setStandaloneVideoView(true);
    }
  }, [tab2PreferredSource, ep?.ep_uid]);

  if (!activeProject || !ep || !activeEpisodeUid) {
    if (activeProject && (standaloneVideoView || tab2PreferredSource === "VIDEO_REMIX" || videoAnalyses.length > 0)) {
      const standaloneAssets = [...globalAssets];
      return (
        <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
          <div className="ot-page-header">
            <div>
              <div className="ot-page-title">
                2. 视频反推库：{activeProject.project_name}
              </div>
              <div className="ot-page-sub">
                批量导入参考视频并统一反推，挑选满意结果批量建单
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-sm"
                onClick={() => openTemplateModal(null)}
              >
                <BookTemplate size={12} color="#C084FC" /> 爆款模板库
              </button>
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                onClick={() => setCreateCreativeModalOpen(true)}
              >
                <Plus size={12} /> 新建创意单
              </button>
            </div>
          </div>
          <div className="ot-page-body ot-studio-scroll">
            <VideoLibraryPanel
              categoryId={activeProject.default_category || "drama_promo"}
              selectedAssetUids={selectedAssetUids}
              assetSelectorNode={
                <AssetSelectorStrip
                  assets={standaloneAssets}
                  selectedAssetUids={selectedAssetUids}
                  onToggle={(uid) =>
                    setSelectedAssetUids((prev) =>
                      prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid],
                    )
                  }
                />
              }
            />
          </div>
        </div>
      );
    }
    return (
      <div
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          color: "#9AA7BD",
          padding: 24,
        }}
      >
        <Sparkles size={28} color="#60A5FA" />
        <div style={{ fontSize: 15, fontWeight: 700, color: "#E2E8F0" }}>
          尚未选中创意作品
        </div>
        <div style={{ fontSize: 12.5 }}>
          请从左侧创意作品列表中选择一个任务，或点击新建创意 / 打开批量视频反推库。
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            onClick={() => setCreateCreativeModalOpen(true)}
          >
            <Plus size={13} /> 新建创意单
          </button>
          <button
            type="button"
            className="ot-btn"
            onClick={() => {
              setStandaloneVideoView(true);
              openVideoLibraryView();
            }}
          >
            <Video size={13} /> 打开批量视频反推库
          </button>
        </div>
      </div>
    );
  }

  const currentEp = ep;
  const currentProject = activeProject;
  const activeCategory = creativeCategories.find((c) => c.id === categoryId);
  const selectedProviderId = llmSnapshot?.selectedId;

  function toggleAssetSelection(uid: string) {
    setSelectedAssetUids((prev) =>
      prev.includes(uid) ? prev.filter((x) => x !== uid) : [...prev, uid],
    );
  }

  async function handleChangeCategory(newCategoryId: string) {
    try {
      setError(null);
      await studioApi.updateCreativeMeta(currentEp.ep_uid, { category_id: newCategoryId });
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleChangeSourceType(nextSource: CreativeSourceType) {
    try {
      setError(null);
      await studioApi.updateCreativeMeta(currentEp.ep_uid, { source_type: nextSource });
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // ===== Panel 2: SCRIPT_EXTEND handlers =====
  async function handleScriptLibraryFileUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      setError(null);
      setBusy(`正在导入并自动拆集《${file.name}》...`);
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".docx")) {
        const docxBase64 = await readFileAsBase64(file);
        await studioApi.importProjectScriptLibrary(currentProject.project_code, {
          docxBase64,
          filename: file.name,
          replaceExisting: true,
        });
      } else {
        const rawText = await file.text();
        await studioApi.importProjectScriptLibrary(currentProject.project_code, {
          rawText,
          filename: file.name,
          replaceExisting: true,
        });
      }
      await refreshScriptEpisodes(currentProject.project_code);
      const latest = useStudioStore.getState().scriptEpisodes;
      if (latest.length > 0) {
        setSelectedEpNums([latest[0].episode_num]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleCommitPasteScript() {
    if (!scriptTextOverride.trim()) return;
    try {
      setError(null);
      setBusy("正在智能切集入库全本剧本...");
      await studioApi.importProjectScriptLibrary(currentProject.project_code, {
        rawText: scriptTextOverride.trim(),
        filename: "pasted_script.txt",
        replaceExisting: true,
      });
      await refreshScriptEpisodes(currentProject.project_code);
      setShowScriptPasteBox(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRecommendCombos() {
    try {
      setError(null);
      setBusy("AI 正在阅读全本分集目录并计算高光组合建议...");
      const res = await studioApi.recommendScriptCombos(currentProject.project_code, {
        categoryId,
        focusNote: comboFocusNote.trim() || undefined,
        providerId: selectedProviderId,
      });
      setRecommendedCombos(res.combos || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleBatchCreateCombos() {
    if (recommendedCombos.length === 0) return;
    try {
      setError(null);
      setBusy(`正在将 ${recommendedCombos.length} 个推荐组合创建为独立创意任务...`);
      const res = await studioApi.batchCreateFromCombos(currentProject.project_code, {
        categoryId,
        combos: recommendedCombos.map((c) => ({
          title: c.title,
          episode_nums: c.episode_nums,
          strategy_label: c.strategy_label,
          suggested_hook: c.suggested_hook,
          target_seconds: c.target_seconds,
        })),
      });
      await refreshProjectEpisodes();
      if (res.created.length > 0) {
        await openEpisode(res.created[0].ep_uid, 2);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleIdeateScript() {
    try {
      setError(null);
      const res = await studioApi.ideateFromScript(currentEp.ep_uid, {
        scriptText:
          selectedEpNums.length === 0 && scriptTextOverride.trim()
            ? scriptTextOverride.trim()
            : undefined,
        selectedEpisodeNums: selectedEpNums.length > 0 ? selectedEpNums : undefined,
        categoryId,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        dialogueLanguage,
        count: scriptProposalCount,
        focusDirection: scriptFocusDir.trim() || undefined,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}（可切换页面或继续操作）`);
        void refreshTaskCenter(false);
        return;
      }
      await refreshActiveEpisode();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleExpandProposal(proposalId: string, createNewCreative = false) {
    try {
      setError(null);
      const res = await studioApi.expandScriptProposal(currentEp.ep_uid, {
        proposalId,
        createNewCreative,
        targetTotalSeconds: targetTotalSec,
        defaultBeatSeconds: defaultBeatSec,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        dialogueLanguage,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}（右上角可查看进度）`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshProjectEpisodes(), refreshActiveEpisode()]);
      await openEpisode(res.targetEpUid || currentEp.ep_uid, 3);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleFastTrackProposalToCanvas(proposalId: string) {
    try {
      setError(null);
      setBusy("正在展开分镜脚本并一键启动 AI 自动驾驶直推画布草稿...");
      const res = await studioApi.expandScriptProposal(currentEp.ep_uid, {
        proposalId,
        createNewCreative: false,
        targetTotalSeconds: targetTotalSec,
        defaultBeatSeconds: defaultBeatSec,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        dialogueLanguage,
        providerId: selectedProviderId,
      });
      const targetEpUid = res.targetEpUid || currentEp.ep_uid;
      await studioApi.startAutopilot(currentProject.project_code, {
        source: "existing_episodes",
        epUids: [targetEpUid],
        stopAt: "canvas_draft",
        generateMissingAssets: true,
        stripGlossesBeforeCanvas: true,
        dialogueLanguage,
        targetTotalSeconds: targetTotalSec,
        categoryId,
        providerId: selectedProviderId,
      });
      await Promise.all([
        refreshProjectEpisodes(),
        refreshActiveEpisode(),
        refreshAutopilotRuns(currentProject.project_code),
      ]);
      setAutopilotDrawerOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleDeleteProposal(proposalId: string) {
    try {
      setError(null);
      await studioApi.deleteScriptProposal(currentEp.ep_uid, proposalId);
      await refreshActiveEpisode();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleClearAllProposals() {
    try {
      setError(null);
      await studioApi.clearScriptProposals(currentEp.ep_uid);
      setConfirmClearProposals(false);
      await refreshActiveEpisode();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function toggleSelectedEpNum(epNum: number) {
    setSelectedEpNums((prev) =>
      prev.includes(epNum) ? prev.filter((n) => n !== epNum) : [...prev, epNum].sort((a, b) => a - b),
    );
  }

  async function handleClearScriptLibrary() {
    try {
      setError(null);
      await studioApi.deleteProjectScriptLibrary(currentProject.project_code);
      setSelectedEpNums([]);
      setPreviewScriptEpNum(null);
      setConfirmClearScriptLib(false);
      await refreshScriptEpisodes(currentProject.project_code);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // ===== Panel 3: MANUAL_BRIEF handler =====
  async function handleCompileManualBrief() {
    if (!briefText.trim()) {
      setError("请先填写创意方案 / 故事灵感 / 带货卖点");
      return;
    }
    try {
      setError(null);
      const res = await studioApi.compileCreativeBrief(currentEp.ep_uid, {
        briefText: briefText.trim(),
        categoryId,
        targetTotalSeconds: targetTotalSec,
        defaultBeatSeconds: defaultBeatSec,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        dialogueLanguage,
        providerId: selectedProviderId,
        extraInstruction: manualExtraNote.trim() || undefined,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}（右上角可查看进度）`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes()]);
      setActiveTab(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleIdeateManualBrief() {
    if (!briefText.trim()) {
      setError("请先填写创意方案 / 故事灵感 / 带货卖点");
      return;
    }
    try {
      setError(null);
      const res = await studioApi.ideateManualCreative(currentEp.ep_uid, {
        briefText: briefText.trim(),
        categoryId,
        targetTotalSeconds: targetTotalSec,
        count: manualProposalCount,
        dialogueLanguage,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        extraInstruction: manualExtraNote.trim() || undefined,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}（完成后可多选批量建单）`);
        void refreshTaskCenter(false);
        return;
      }
      await refreshActiveEpisode();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBatchExpandProposals(proposalIds: string[]) {
    if (proposalIds.length === 0) return;
    try {
      setError(null);
      const res = await studioApi.batchExpandProposals(currentEp.ep_uid, {
        proposalIds,
        targetTotalSeconds: targetTotalSec,
        defaultBeatSeconds: defaultBeatSec,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        dialogueLanguage,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已提交批量建单至任务中心：共 ${proposalIds.length} 套方案`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshProjectEpisodes(), refreshActiveEpisode()]);
      pushToast(`已批量生成 ${res.createdEpisodes.length} 条创意单`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const proposals = blueprint?.proposals || [];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Top Action Header */}
      <div className="ot-page-header">
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0, flexWrap: "wrap" }}>
          <div>
            <div className="ot-page-title">
              2. 创意策划：{ep.title || ep.episode_id}
            </div>
            <div className="ot-page-sub">
              选择创意来源发散并确认分镜草稿，再到第 3 步生成 Seedance 提示词
            </div>
          </div>
          <select
            className="ot-input"
            style={{ height: 30, fontSize: 12, fontWeight: 600 }}
            value={categoryId}
            onChange={(e) => void handleChangeCategory(e.target.value)}
            title="切换创作大类"
          >
            {creativeCategories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            onClick={() => openTemplateModal(currentEp.ep_uid)}
          >
            <BookTemplate size={12} color="#C084FC" /> 爆款模板库
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary ot-btn-sm"
            onClick={() => setActiveTab(3)}
            disabled={groups.length === 0}
            title={groups.length === 0 ? "先生成分镜与提示词后可进入第 3 步" : "查看与编辑分镜与提示词"}
          >
            查看分镜与提示词 ({groups.length} 镜) <ArrowRight size={12} />
          </button>
        </div>
      </div>

      {/* Main Scrollable Workspace */}
      <div className="ot-page-body ot-studio-scroll">
        {/* Local AI Warning Strip (only rendered when unready or expanded) */}
        {(() => {
          const anyLocalAiReady = Boolean(
            localAiTools?.cli.codexAvailable ||
              (localAiTools?.ollama.running && localAiTools.ollama.visionModels.length > 0) ||
              localAiTools?.asr.fasterWhisper,
          );
          const showStrip = showLocalAiDetails || (localAiTools !== null && !anyLocalAiReady);
          if (!showStrip) return null;
          return (
            <div
              className="ot-panel"
              style={{
                padding: "9px 14px",
                display: "flex",
                flexDirection: "column",
                gap: 8,
                borderColor: !anyLocalAiReady ? "rgba(245,158,11,0.35)" : undefined,
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  flexWrap: "wrap",
                  fontSize: 12,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ color: "#93C5FD", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Cpu size={13} /> 本机 AI 环境：
                  </span>
                  <span style={{ color: localAiTools?.cli.codexAvailable ? "#6EE7B7" : "#FCA5A5" }}>
                    Codex {localAiTools?.cli.codexAvailable ? "在线" : "未登录"}
                  </span>
                  <span style={{ color: "#475569" }}>·</span>
                  <span
                    style={{
                      color:
                        localAiTools?.ollama.running && localAiTools.ollama.visionModels.length > 0
                          ? "#6EE7B7"
                          : "#94A3B8",
                    }}
                  >
                    视觉 {localAiTools?.ollama.running && localAiTools.ollama.visionModels.length > 0 ? "就绪" : "待配"}
                  </span>
                  <span style={{ color: "#475569" }}>·</span>
                  <span style={{ color: localAiTools?.asr.fasterWhisper ? "#6EE7B7" : "#FBBF24" }}>
                    ASR {localAiTools?.asr.fasterWhisper ? "就绪" : "未就绪"}
                  </span>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-xs"
                    onClick={() => void refreshLocalAiTools(true)}
                  >
                    <RefreshCw size={11} /> 重检
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-xs"
                    onClick={() => setShowLocalAiDetails((v) => !v)}
                  >
                    {showLocalAiDetails ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                    {showLocalAiDetails ? "收起" : "详情"}
                  </button>
                </div>
              </div>

              {showLocalAiDetails && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11 }}>
                  <span style={{ padding: "2px 8px", borderRadius: 999, background: "rgba(148,163,184,0.1)", color: "#CBD5E1" }}>
                    <Mic size={10} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                    ASR:{" "}
                    {localAiTools
                      ? localAiTools.asr.fasterWhisper
                        ? `Faster-Whisper (${localAiTools.asr.pythonVersion})`
                        : localAiTools.asr.openaiWhisper
                          ? "OpenAI Whisper"
                          : "未就绪"
                      : "检测中..."}
                  </span>
                  <span style={{ padding: "2px 8px", borderRadius: 999, background: "rgba(148,163,184,0.1)", color: "#CBD5E1" }}>
                    Ollama:{" "}
                    {localAiTools?.ollama.running
                      ? localAiTools.ollama.visionModels.length > 0
                        ? localAiTools.ollama.visionModels.join(" / ")
                        : `运行中 (${localAiTools.ollama.models.length} 模型)`
                      : "未启动"}
                  </span>
                </div>
              )}
            </div>
          );
        })()}

        {/* Slim 3-Source Switcher */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
            gap: 10,
          }}
        >
          {(
            [
              {
                id: "VIDEO_REMIX" as CreativeSourceType,
                title: "① 已有视频反推二创",
                desc: "批量拉片识图 + 本地听音，快速生成多套复刻二创方案",
                icon: <Film size={14} color="#A78BFA" />,
              },
              {
                id: "SCRIPT_EXTEND" as CreativeSourceType,
                title: "② 剧本剧情延申创意",
                desc: "导入全本自动拆集，AI 推荐高光集组合发散多组爆款提案",
                icon: <FileText size={14} color="#34D399" />,
              },
              {
                id: "MANUAL_BRIEF" as CreativeSourceType,
                title: "③ 手动给出创意方案",
                desc: "输入灵感卖点搭配 @资产图，按 25~45s 目标编排分镜",
                icon: <Wand2 size={14} color="#60A5FA" />,
              },
            ]
          ).map((item) => {
            const active = sourceType === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="ot-panel"
                onClick={() => void handleChangeSourceType(item.id)}
                title={activeCategory ? `[${activeCategory.short_name}] ${activeCategory.hook_guidance}` : item.desc}
                style={{
                  textAlign: "left",
                  padding: "11px 14px",
                  cursor: "pointer",
                  borderColor: active ? "rgba(59,130,246,0.55)" : undefined,
                  background: active ? "rgba(37,99,235,0.1)" : undefined,
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700, color: active ? "#F8FAFC" : "#CBD5E1" }}>
                  {item.icon}
                  <span>{item.title}</span>
                </div>
                <div style={{ fontSize: 11.5, color: "#94A3B8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {item.desc}
                </div>
              </button>
            );
          })}
        </div>

        {/* ================= PANEL 1: VIDEO REMIX (Project Video Analysis Library + Batch Table) ================= */}
        {sourceType === "VIDEO_REMIX" && (
          <VideoLibraryPanel
            categoryId={categoryId}
            selectedAssetUids={selectedAssetUids}
            assetSelectorNode={
              <AssetSelectorStrip
                assets={availableAssets}
                selectedAssetUids={selectedAssetUids}
                onToggle={toggleAssetSelection}
              />
            }
          />
        )}

        {/* ================= PANEL 2: SCRIPT EXTEND ================= */}
        {sourceType === "SCRIPT_EXTEND" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {/* Full-script Library & Auto-split */}
            <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
                    全本剧本分集库（已拆集 {scriptEpisodes.length} 集）
                  </div>
                  <div style={{ fontSize: 11.5, color: "#94A3B8", marginTop: 2 }}>
                    支持 `.txt / .md / .docx` 全本导入自动切集，勾选单集或多集发散提案
                    {activeCategory ? ` · ${activeCategory.short_name}` : ""}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", position: "relative" }}>
                  <label className="ot-btn ot-btn-primary ot-btn-sm" style={{ cursor: "pointer" }}>
                    <Upload size={12} /> 导入剧本
                    <input
                      type="file"
                      accept=".txt,.md,.docx"
                      hidden
                      onChange={handleScriptLibraryFileUpload}
                    />
                  </label>
                  {scriptEpisodes.length > 0 && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-sm"
                      onClick={() =>
                        setPreviewScriptEpNum(selectedEpNums[0] ?? scriptEpisodes[0]?.episode_num ?? null)
                      }
                      title="点击查看已导入剧本原文与出场人物，核对是否加载错了剧本"
                    >
                      <Eye size={12} /> 查看剧本
                    </button>
                  )}
                  <button
                    type="button"
                    className="ot-btn ot-btn-ghost ot-btn-sm"
                    onClick={() => setScriptMenuOpen((v) => !v)}
                    title="更多剧本操作"
                  >
                    <MoreHorizontal size={14} /> 更多
                  </button>

                  {scriptMenuOpen && (
                    <div className="ot-menu-popover">
                      <button
                        type="button"
                        className="ot-menu-popover-item"
                        onClick={() => {
                          setShowScriptPasteBox((v) => !v);
                          setScriptMenuOpen(false);
                        }}
                      >
                        <FileText size={13} /> {showScriptPasteBox ? "收起粘贴剧本文本" : "粘贴剧本文本"}
                      </button>
                      {scriptEpisodes.length > 0 && (
                        <>
                          <button
                            type="button"
                            className="ot-menu-popover-item"
                            onClick={() => {
                              setSelectedEpNums(scriptEpisodes.slice(0, 5).map((e) => e.episode_num));
                              setScriptMenuOpen(false);
                            }}
                          >
                            选前 5 集
                          </button>
                          <button
                            type="button"
                            className="ot-menu-popover-item"
                            onClick={() => {
                              setSelectedEpNums([]);
                              setScriptMenuOpen(false);
                            }}
                          >
                            清空当前选择
                          </button>
                          <div style={{ height: 1, background: "var(--st-border)", margin: "2px 0" }} />
                          {confirmClearScriptLib ? (
                            <button
                              type="button"
                              className="ot-menu-popover-item is-danger"
                              onClick={() => {
                                setScriptMenuOpen(false);
                                void handleClearScriptLibrary();
                              }}
                            >
                              <Trash2 size={13} /> 确认清空全部剧本?
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="ot-menu-popover-item is-danger"
                              onClick={() => setConfirmClearScriptLib(true)}
                            >
                              <Trash2 size={13} /> 清空剧本库
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {showScriptPasteBox && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <textarea
                    className="ot-input ot-studio-scroll"
                    rows={6}
                    style={{ width: "100%", fontFamily: "monospace", fontSize: 12 }}
                    placeholder="粘贴全本剧本或单集剧情文本（若含 第1集/1-1 标头点击「切集入库」会自动拆集，或直接点下方发散提案）"
                    value={scriptTextOverride}
                    onChange={(e) => setScriptTextOverride(e.target.value)}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="ot-btn"
                      disabled={!scriptTextOverride.trim()}
                      onClick={() => void handleCommitPasteScript()}
                    >
                      智能拆集入库
                    </button>
                  </div>
                </div>
              )}

              {scriptEpisodes.length > 0 && (
                <div
                  className="ot-studio-scroll"
                  style={{
                    maxHeight: 170,
                    overflowY: "auto",
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))",
                    gap: 6,
                  }}
                >
                  {scriptEpisodes.map((sep) => {
                    const checked = selectedEpNums.includes(sep.episode_num);
                    return (
                      <div
                        key={sep.script_ep_uid}
                        role="button"
                        tabIndex={0}
                        onClick={() => toggleSelectedEpNum(sep.episode_num)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            toggleSelectedEpNum(sep.episode_num);
                          }
                        }}
                        style={{
                          textAlign: "left",
                          padding: "7px 9px",
                          borderRadius: 6,
                          cursor: "pointer",
                          border: `1px solid ${checked ? "#10B981" : "#222D40"}`,
                          background: checked ? "rgba(16,185,129,0.16)" : "#0E131D",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, fontSize: 12, fontWeight: 700, color: checked ? "#6EE7B7" : "#E2E8F0" }}>
                          <span>{sep.episode_label}</span>
                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                            <span style={{ fontSize: 10.5, color: "#FBBF24" }}>高能 {sep.hook_score}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setPreviewScriptEpNum(sep.episode_num);
                              }}
                              title={`查看 ${sep.episode_label} 剧本原文`}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                width: 20,
                                height: 20,
                                borderRadius: 4,
                                border: "1px solid rgba(59,130,246,0.35)",
                                background: "rgba(37,99,235,0.14)",
                                color: "#93C5FD",
                                cursor: "pointer",
                                padding: 0,
                              }}
                            >
                              <Eye size={11} />
                            </button>
                          </div>
                        </div>
                        <div
                          style={{
                            fontSize: 10.5,
                            color: "#94A3B8",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            marginTop: 2,
                          }}
                        >
                          {sep.title || sep.summary || `${sep.word_count} 字`}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* AI Smart Combo Recommendation */}
              {scriptEpisodes.length > 0 && (
                <div
                  style={{
                    paddingTop: 8,
                    borderTop: "1px dashed #243045",
                    display: "flex",
                    gap: 8,
                    flexWrap: "wrap",
                    alignItems: "center",
                  }}
                >
                  <input
                    className="ot-input"
                    style={{ flex: 1, minWidth: 220 }}
                    placeholder="选集偏好备注（可选，如：优先抓打脸反转/豪门对峙高亮片段）"
                    value={comboFocusNote}
                    onChange={(e) => setComboFocusNote(e.target.value)}
                  />
                  <button type="button" className="ot-btn" onClick={() => void handleRecommendCombos()}>
                    <Sparkles size={12} /> AI 智能推荐选集组合
                  </button>
                  {recommendedCombos.length > 0 && (
                    <button
                      type="button"
                      className="ot-btn ot-btn-primary"
                      onClick={() => void handleBatchCreateCombos()}
                    >
                      一键按 {recommendedCombos.length} 个推荐组合批量建任务
                    </button>
                  )}
                </div>
              )}

              {recommendedCombos.length > 0 && (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 8 }}>
                  {recommendedCombos.map((c) => (
                    <div
                      key={c.id}
                      style={{
                        padding: 10,
                        borderRadius: 7,
                        background: "#0D121B",
                        border: "1px solid #2A364E",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, fontWeight: 700, color: "#93C5FD" }}>
                        <span>{c.title}</span>
                        <span style={{ fontSize: 10.5, color: "#34D399" }}>
                          第 {c.episode_nums.join(", ")} 集
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: "#CBD5E1", lineHeight: 1.4 }}>{c.suggested_hook}</div>
                      <div style={{ fontSize: 10.5, color: "#64748B" }}>{c.reason}</div>
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 24, fontSize: 11, alignSelf: "flex-start", marginTop: 2 }}
                        onClick={() => setSelectedEpNums(c.episode_nums)}
                      >
                        选入此组合 ({c.episode_nums.join("+")})
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Duration, Assets & Ideate Button */}
            <div className="ot-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <AssetSelectorStrip
                assets={availableAssets}
                selectedAssetUids={selectedAssetUids}
                onToggle={toggleAssetSelection}
              />
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "#CBD5E1" }}>
                  单次发散方案数：
                  <select
                    className="ot-input"
                    style={{ height: 26, fontSize: 11.5 }}
                    value={scriptProposalCount}
                    onChange={(e) => setScriptProposalCount(Number(e.target.value))}
                  >
                    {[2, 3, 4, 6].map((n) => (
                      <option key={n} value={n}>
                        {n} 套差异化方案
                      </option>
                    ))}
                  </select>
                </label>
                <input
                  className="ot-input"
                  style={{ flex: 1, minWidth: 220, height: 26, fontSize: 11.5 }}
                  placeholder="可选发散偏好（如：强反转爽感 / 侧重女主视角 / 突出无口型）"
                  value={scriptFocusDir}
                  onChange={(e) => setScriptFocusDir(e.target.value)}
                />
              </div>
              <DurationControlsRow
                targetTotalSec={targetTotalSec}
                setTargetTotalSec={setTargetTotalSec}
                defaultBeatSec={defaultBeatSec}
                setDefaultBeatSec={setDefaultBeatSec}
                dialogueLanguage={dialogueLanguage}
                setDialogueLanguage={setDialogueLanguage}
                ctaLabel={
                  proposals.length > 0
                    ? `基于选中剧情 (${selectedEpNums.length > 0 ? `第 ${selectedEpNums.join(",")} 集` : "手动文本"}) 追加发散 ${scriptProposalCount} 组提案`
                    : `基于选中剧情 (${selectedEpNums.length > 0 ? `第 ${selectedEpNums.join(",")} 集` : "手动文本"}) AI 发散 ${scriptProposalCount} 组提案`
                }
                onSubmit={() => void handleIdeateScript()}
              />
            </div>

            <CreativeProposalPool
              proposals={proposals}
              heading="剧本延申创意方案池"
              defaultTargetSeconds={targetTotalSec}
              confirmClear={confirmClearProposals}
              onRequestConfirmClear={setConfirmClearProposals}
              onDeleteProposal={(id) => void handleDeleteProposal(id)}
              onClearAll={() => void handleClearAllProposals()}
              onExpandSingle={(id, createNew) => void handleExpandProposal(id, createNew)}
              onFastTrack={(id) => void handleFastTrackProposalToCanvas(id)}
              onBatchExpand={(ids) => void handleBatchExpandProposals(ids)}
            />
          </div>
        )}

        {/* ================= PANEL 3: MANUAL BRIEF ================= */}
        {sourceType === "MANUAL_BRIEF" && (
          <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
              ③ 输入创意方案 / 分段灵感 / 产品卖点
            </div>
            <textarea
              className="ot-input ot-studio-scroll"
              rows={6}
              style={{ width: "100%", lineHeight: 1.6, fontSize: 12.5 }}
              placeholder={
                "示例：\n前 3 秒用极速推镜头展示 @女主 在大雨豪宅门口被羞辱泼水（10s）\n第 2 镜突然黑屏闪回她亮出神秘继承人令牌并反击甩协议书（15s）\n第 3 镜豪车队到达逆转，结尾留悬念字幕（10s）。"
              }
              value={briefText}
              onChange={(e) => setBriefText(e.target.value)}
            />
            <AssetSelectorStrip
              assets={availableAssets}
              selectedAssetUids={selectedAssetUids}
              onToggle={toggleAssetSelection}
            />
            <input
              className="ot-input"
              placeholder="可选：补充镜头风格/画面禁忌要求（如全程 9:16 竖屏特写、无口型纯画面、禁用字幕）"
              value={manualExtraNote}
              onChange={(e) => setManualExtraNote(e.target.value)}
            />
            <DurationControlsRow
              targetTotalSec={targetTotalSec}
              setTargetTotalSec={setTargetTotalSec}
              defaultBeatSec={defaultBeatSec}
              setDefaultBeatSec={setDefaultBeatSec}
              dialogueLanguage={dialogueLanguage}
              setDialogueLanguage={setDialogueLanguage}
              ctaLabel="按当前原文直接出分镜 →"
              onSubmit={() => void handleCompileManualBrief()}
            />

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                flexWrap: "wrap",
                padding: "10px 14px",
                borderRadius: 9,
                background: "var(--st-inset)",
                border: "1px solid var(--st-border)",
              }}
            >
              <div style={{ fontSize: 12, color: "#94A3B8" }}>
                一源多案：先基于上方灵感发散多套不同切入点与前 3 秒钩子，挑中后再批量建单
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <select
                  className="ot-input"
                  style={{ height: 28, fontSize: 12 }}
                  value={manualProposalCount}
                  onChange={(e) => setManualProposalCount(Number(e.target.value))}
                >
                  {[2, 3, 4, 6].map((n) => (
                    <option key={n} value={n}>
                      发散 {n} 套方案
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="ot-btn ot-btn-subtle ot-btn-sm"
                  onClick={() => void handleIdeateManualBrief()}
                >
                  <Sparkles size={12} /> 先发散 {manualProposalCount} 套创意方案
                </button>
              </div>
            </div>

            <CreativeProposalPool
              proposals={proposals}
              heading="手动创意发散方案池"
              defaultTargetSeconds={targetTotalSec}
              confirmClear={confirmClearProposals}
              onRequestConfirmClear={setConfirmClearProposals}
              onDeleteProposal={(id) => void handleDeleteProposal(id)}
              onClearAll={() => void handleClearAllProposals()}
              onExpandSingle={(id, createNew) => void handleExpandProposal(id, createNew)}
              onFastTrack={(id) => void handleFastTrackProposalToCanvas(id)}
              onBatchExpand={(ids) => void handleBatchExpandProposals(ids)}
            />
          </div>
        )}
      </div>

      <ScriptLibraryPreviewModal
        open={previewScriptEpNum !== null}
        episodes={scriptEpisodes}
        initialEpisodeNum={previewScriptEpNum}
        selectedEpNums={selectedEpNums}
        onToggleSelectEpisode={toggleSelectedEpNum}
        onClearLibrary={handleClearScriptLibrary}
        onClose={() => setPreviewScriptEpNum(null)}
      />
    </div>
  );
}

function AssetSelectorStrip({
  assets,
  selectedAssetUids,
  onToggle,
}: {
  assets: Array<{
    asset_uid: string;
    tag_name: string;
    category: string;
    abs_path: string | null;
    rel_path?: string | null;
  }>;
  selectedAssetUids: string[];
  onToggle: (uid: string) => void;
}) {
  const [catFilter, setCatFilter] = useState<"all" | "character" | "product" | "scene" | "style_ref">("all");
  const filtered = assets.filter((a) => {
    if (catFilter === "all") return true;
    if (catFilter === "style_ref") {
      return a.category === "style_ref" || a.category === "keyframe" || a.category === "prop";
    }
    return a.category === catFilter;
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ fontSize: 11.5, color: "#94A3B8" }}>
          可选指定出镜造型/商品资产（<strong style={{ color: "#CBD5E1" }}>不勾选也能直接写创意</strong>，AI 会自动扫描全库按需匹配；若同角色有多套服装，建议勾选本次要穿的 1~4 张，已选{" "}
          <strong style={{ color: "#60A5FA" }}>{selectedAssetUids.length}</strong> 项）：
        </div>
        {assets.length > 6 && (
          <div className="ot-segmented">
            {(
              [
                ["all", "全部"],
                ["character", "人物"],
                ["product", "商品"],
                ["scene", "场景"],
                ["style_ref", "道具/风格"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`ot-segmented-item${catFilter === k ? " is-active" : ""}`}
                style={{ height: 23, fontSize: 11 }}
                onClick={() => setCatFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {assets.length === 0 ? (
        <div style={{ fontSize: 11.5, color: "#64748B" }}>
          当前资产库暂无图片（可先到第 1 步「资产库」上传人物/商品/场景图，也可先出分镜后再点换资产）。
        </div>
      ) : (
        <div className="ot-studio-scroll" style={{ display: "flex", gap: 6, flexWrap: "wrap", maxHeight: 150, overflowY: "auto" }}>
          {filtered.map((a) => {
            const picked = selectedAssetUids.includes(a.asset_uid);
            const imgUrl = mediaStreamUrl(a.abs_path || a.rel_path, { thumb: true });
            return (
              <button
                key={a.asset_uid}
                type="button"
                onClick={() => onToggle(a.asset_uid)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "3px 8px 3px 4px",
                  borderRadius: 6,
                  cursor: "pointer",
                  border: `1px solid ${picked ? "#3B82F6" : "#243045"}`,
                  background: picked ? "rgba(37,99,235,0.22)" : "#0E131D",
                  color: picked ? "#DBEAFE" : "#CBD5E1",
                  fontSize: 11.5,
                }}
              >
                {imgUrl && (
                  <img
                    src={imgUrl}
                    alt={a.tag_name}
                    loading="lazy"
                    style={{ width: 22, height: 22, objectFit: "cover", borderRadius: 4 }}
                  />
                )}
                <span>{toAt(a.tag_name)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function DurationControlsRow({
  targetTotalSec,
  setTargetTotalSec,
  defaultBeatSec,
  setDefaultBeatSec,
  dialogueLanguage,
  setDialogueLanguage,
  ctaLabel,
  onSubmit,
}: {
  targetTotalSec: number;
  setTargetTotalSec: (n: number) => void;
  defaultBeatSec: number;
  setDefaultBeatSec: (n: number) => void;
  dialogueLanguage: string;
  setDialogueLanguage: (s: string) => void;
  ctaLabel: string;
  onSubmit: () => void;
}) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", paddingTop: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "#CBD5E1" }}>
          成片目标总长 (≥25s)：
          <select
            className="ot-input"
            style={{ height: 28 }}
            value={targetTotalSec}
            onChange={(e) => setTargetTotalSec(Number(e.target.value))}
          >
            {[
              [25, "25 秒 (1组)"],
              [30, "30 秒 (1组 · 推荐)"],
              [50, "50 秒 (2×25s)"],
              [60, "60 秒 (2×30s)"],
              [75, "75 秒 (3×25s)"],
              [90, "90 秒 (3×30s)"],
            ].map(([sec, lbl]) => (
              <option key={sec} value={sec}>
                {lbl}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "#CBD5E1" }}>
          单组生成时长 (≥25s)：
          <select
            className="ot-input"
            style={{ height: 28 }}
            value={defaultBeatSec}
            onChange={(e) => setDefaultBeatSec(Number(e.target.value))}
          >
            <option value={25}>25 秒标准长镜（推荐 · Seedance 2.5）</option>
            <option value={30}>30 秒满格长镜（Seedance 2.5 上限）</option>
            <option value={15}>15 秒短镜（兼容旧模型）</option>
          </select>
        </label>
        <DialogueLanguageSelect value={dialogueLanguage} onChange={setDialogueLanguage} compact />
      </div>
      <button type="button" className="ot-btn ot-btn-primary" onClick={onSubmit}>
        <Sparkles size={13} /> {ctaLabel}
      </button>
    </div>
  );
}
