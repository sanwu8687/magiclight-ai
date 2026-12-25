import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  BookTemplate,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  FilePlus2,
  Film,
  FolderOpen,
  Layers,
  Mic,
  Play,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { isAsyncTaskResult, mediaStreamUrl, studioApi } from "../api";
import { CreativeProposalPool } from "../components/CreativeProposalPool";
import { DialogueLanguageSelect } from "../components/DialogueLanguageSelect";
import { MediaLightboxModal, type MediaLightboxItem } from "./MediaLightboxModal";
import { useStudioStore } from "../store/useStudioStore";
import type {
  DirectVideoChannel,
  ProjectVideoAnalysisItem,
  VideoAnalysisGroupStatus,
  VideoProxyPreset,
  VisionEngineMode,
} from "../types";

export interface VideoLibraryPanelProps {
  categoryId: string;
  selectedAssetUids: string[];
  assetSelectorNode?: ReactNode;
}

type StatusFilter = "ALL" | "PENDING" | "PREPROCESSED" | "ANALYZED" | "FAILED";
type DetailSubTab = "preprocess" | "blueprint";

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

function stripExt(name: string): string {
  return name.replace(/\.[^/.]+$/, "").trim() || name;
}

function statusBadgeMeta(status: VideoAnalysisGroupStatus): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  switch (status) {
    case "ANALYZED":
      return {
        label: "已反推就绪",
        color: "#34D399",
        bg: "rgba(16, 185, 129, 0.14)",
        border: "rgba(16, 185, 129, 0.38)",
      };
    case "ANALYZING":
      return {
        label: "AI 反推中",
        color: "#A78BFA",
        bg: "rgba(139, 92, 246, 0.16)",
        border: "rgba(139, 92, 246, 0.42)",
      };
    case "PREPROCESSED":
      return {
        label: "预处理就绪",
        color: "#60A5FA",
        bg: "rgba(59, 130, 246, 0.15)",
        border: "rgba(59, 130, 246, 0.4)",
      };
    case "PREPROCESSING":
      return {
        label: "本机预处理中",
        color: "#FBBF24",
        bg: "rgba(245, 158, 11, 0.15)",
        border: "rgba(245, 158, 11, 0.4)",
      };
    case "FAILED":
      return {
        label: "处理失败",
        color: "#FCA5A5",
        bg: "rgba(239, 68, 68, 0.15)",
        border: "rgba(239, 68, 68, 0.42)",
      };
    default:
      return {
        label: "待处理",
        color: "#CBD5E1",
        bg: "rgba(100, 116, 139, 0.18)",
        border: "rgba(100, 116, 139, 0.35)",
      };
  }
}

export function VideoLibraryPanel({
  categoryId,
  selectedAssetUids,
  assetSelectorNode,
}: VideoLibraryPanelProps) {
  const pushToast = useEditorUiStore((s) => s.pushToast);
  const {
    activeProject,
    activeEpisodeUid,
    projectEpisodes,
    videoAnalyses,
    localAiTools,
    llmSnapshot,
    taskCenterSnapshot,
    refreshVideoAnalyses,
    refreshTaskCenter,
    refreshProjectEpisodes,
    refreshActiveEpisode,
    refreshCreativeTemplates,
    openEpisode,
    setActiveTab,
    setError,
  } = useStudioStore();

  // Import inputs
  const [showPathImporter, setShowPathImporter] = useState(false);
  const [pathLinesInput, setPathLinesInput] = useState("");
  const [folderInput, setFolderInput] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [importing, setImporting] = useState(false);

  // Strategy & Hardware-smart engine defaults
  const [skipAsr, setSkipAsr] = useState(false);
  const [runLocalVision, setRunLocalVision] = useState(true);
  const [ollamaModel, setOllamaModel] = useState("");
  const [visionEngine, setVisionEngine] = useState<VisionEngineMode>("hybrid_local_ollama");
  const [videoProxyPreset, setVideoProxyPreset] = useState<VideoProxyPreset>("ultra_light");
  const [videoKeepAudio, setVideoKeepAudio] = useState<boolean>(true);
  const [directVideoChannel, setDirectVideoChannel] = useState<DirectVideoChannel>("auto");
  const [remixAngles, setRemixAngles] = useState<
    Array<"light_swap" | "hook_variant" | "twist_upgrade" | "deep_reimagine">
  >(["light_swap", "hook_variant", "twist_upgrade", "deep_reimagine"]);
  const [remixProposalCount, setRemixProposalCount] = useState<number>(4);
  const [remixDialogueLang, setRemixDialogueLang] = useState<string>("中文");
  const [extraInstruction, setExtraInstruction] = useState("");
  const [autoCreateEpisode, setAutoCreateEpisode] = useState(false);
  const [showAssetsStrip, setShowAssetsStrip] = useState(false);
  const [showEngineOptions, setShowEngineOptions] = useState(false);
  const visionEngineTouchedRef = useRef(false);
  const ollamaModelTouchedRef = useRef(false);

  // Table filter & selection
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [checkedVaUids, setCheckedVaUids] = useState<string[]>([]);
  const [selectedVaUid, setSelectedVaUid] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailSubTab>("preprocess");

  // Detail segment drafts & transcript toggle
  const [segmentDrafts, setSegmentDrafts] = useState<Record<number, { transcript: string; visual_caption: string }>>({});
  const [savingSegments, setSavingSegments] = useState(false);
  const [showFullTranscript, setShowFullTranscript] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<MediaLightboxItem | null>(null);

  const projectCode = activeProject?.project_code || "";
  const selectedProviderId = llmSnapshot?.selectedId;

  useEffect(() => {
    if (!projectCode) return;
    void refreshVideoAnalyses(projectCode);
  }, [projectCode, refreshVideoAnalyses]);

  // Hardware-aware default model & mode
  useEffect(() => {
    if (!localAiTools) return;
    if (!ollamaModelTouchedRef.current && localAiTools.ollama.defaultVisionModel) {
      setOllamaModel(localAiTools.ollama.defaultVisionModel);
    }
    if (!visionEngineTouchedRef.current) {
      const hasOllamaVlm = Boolean(
        localAiTools.ollama.running && localAiTools.ollama.visionModels.length > 0,
      );
      const hasAnyLlm = Boolean(
        localAiTools.cli.codexAvailable ||
          localAiTools.cli.antigravityAvailable ||
          (llmSnapshot?.providers || []).some((p) => p.available),
      );
      if (hasOllamaVlm) {
        setVisionEngine(hasAnyLlm ? "hybrid_local_ollama" : "ollama_local");
      } else {
        setVisionEngine("direct_video");
      }
    }
  }, [localAiTools, llmSnapshot?.providers]);

  // Keep selectedVaUid valid
  useEffect(() => {
    if (videoAnalyses.length === 0) {
      setSelectedVaUid(null);
      return;
    }
    if (!selectedVaUid || !videoAnalyses.some((v) => v.va_uid === selectedVaUid)) {
      setSelectedVaUid(videoAnalyses[0].va_uid);
    }
  }, [videoAnalyses, selectedVaUid]);

  const selectedItem: ProjectVideoAnalysisItem | null =
    videoAnalyses.find((v) => v.va_uid === selectedVaUid) || null;

  // Sync segment drafts when switching row or updating backend metadata
  useEffect(() => {
    const segs = selectedItem?.analysis_meta?.segments || [];
    const next: Record<number, { transcript: string; visual_caption: string }> = {};
    for (const seg of segs) {
      next[seg.index] = {
        transcript: seg.transcript || "",
        visual_caption: seg.visual_caption || "",
      };
    }
    setSegmentDrafts(next);
  }, [
    selectedItem?.va_uid,
    selectedItem?.updated_at,
    selectedItem?.analysis_meta?.asr_status,
    selectedItem?.analysis_meta?.local_vision_completed_count,
  ]);

  if (!activeProject) return null;

  const epByUid = new Map(projectEpisodes.map((e) => [e.ep_uid, e]));
  const tasksById = new Map((taskCenterSnapshot?.tasks || []).map((t) => [t.task_id, t]));
  const hasOllamaVlm = Boolean(
    localAiTools?.ollama.running && localAiTools.ollama.visionModels.length > 0,
  );

  const filteredItems = videoAnalyses.filter((item) => {
    if (statusFilter === "PENDING" && item.status !== "UPLOADED" && item.status !== "PREPROCESSING") {
      return false;
    }
    if (statusFilter === "PREPROCESSED" && item.status !== "PREPROCESSED") return false;
    if (statusFilter === "ANALYZED" && item.status !== "ANALYZED") return false;
    if (statusFilter === "FAILED" && item.status !== "FAILED") return false;
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      const hay = `${item.title} ${item.blueprint?.hook || ""} ${item.video_path}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const failedItems = videoAnalyses.filter((v) => v.status === "FAILED");
  const allVisibleChecked =
    filteredItems.length > 0 && filteredItems.every((v) => checkedVaUids.includes(v.va_uid));

  // Batch target computation
  const activeChecked = checkedVaUids.filter((id) => videoAnalyses.some((v) => v.va_uid === id));
  const batchPreprocessTargets =
    activeChecked.length > 0
      ? activeChecked
      : filteredItems
          .filter((v) => v.status === "UPLOADED" || v.status === "FAILED")
          .map((v) => v.va_uid);
  const batchAnalyzeTargets =
    activeChecked.length > 0
      ? activeChecked
      : filteredItems
          .filter((v) => v.status !== "ANALYZED" && v.status !== "ANALYZING")
          .map((v) => v.va_uid);
  const batchCreateTargets = (
    activeChecked.length > 0 ? activeChecked : filteredItems.map((v) => v.va_uid)
  ).filter((uid) => {
    const it = videoAnalyses.find((v) => v.va_uid === uid);
    if (!it || it.status !== "ANALYZED") return false;
    return activeChecked.length > 0 ? true : it.linked_ep_uids.length === 0;
  });

  async function handleImportBrowserFiles(files: FileList | File[]) {
    const arr = Array.from(files).filter(
      (f) => /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(f.name) || f.type.startsWith("video/"),
    );
    if (arr.length === 0) return;
    setImporting(true);
    setError(null);
    try {
      const items = [];
      for (const f of arr) {
        const base64Data = await readFileAsBase64(f);
        items.push({
          title: stripExt(f.name),
          base64Data,
          filename: f.name,
          categoryId,
        });
      }
      const res = await studioApi.importVideoAnalyses(projectCode, { items, categoryId });
      await refreshVideoAnalyses(projectCode);
      if (res.imported[0]) {
        setSelectedVaUid(res.imported[0].va_uid);
        setCheckedVaUids((prev) => [...new Set([...prev, ...res.imported.map((i) => i.va_uid)])]);
      }
      pushToast(
        `已入库 ${res.imported.length} 条参考视频${res.skippedDuplicates > 0 ? `（跳过 ${res.skippedDuplicates} 条重复）` : ""}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }

  async function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (files && files.length > 0) {
      await handleImportBrowserFiles(files);
    }
    e.target.value = "";
  }

  async function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleImportBrowserFiles(e.dataTransfer.files);
    }
  }

  async function handleImportPathsAndFolder() {
    const lines = pathLinesInput
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    const folderPath = folderInput.trim();
    if (lines.length === 0 && !folderPath) return;
    setImporting(true);
    setError(null);
    try {
      const res = await studioApi.importVideoAnalyses(projectCode, {
        items: lines.map((p) => ({ videoPath: p, categoryId })),
        folderPath: folderPath || undefined,
        categoryId,
      });
      setPathLinesInput("");
      setFolderInput("");
      await refreshVideoAnalyses(projectCode);
      if (res.imported[0]) {
        setSelectedVaUid(res.imported[0].va_uid);
        setCheckedVaUids((prev) => [...new Set([...prev, ...res.imported.map((i) => i.va_uid)])]);
      }
      pushToast(
        `已入库 ${res.imported.length} 条参考视频${res.skippedDuplicates > 0 ? `（跳过 ${res.skippedDuplicates} 条重复）` : ""}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }

  async function handleBatchQueue(action: "preprocess" | "analyze", overrideUids?: string[]) {
    const vaUids = overrideUids ?? (action === "preprocess" ? batchPreprocessTargets : batchAnalyzeTargets);
    if (vaUids.length === 0) return;
    setError(null);
    try {
      const res = await studioApi.batchQueueVideoAnalyses(projectCode, {
        vaUids,
        action,
        skipAsr,
        runLocalVision: visionEngine === "direct_video" ? false : runLocalVision,
        ollamaModel: ollamaModel || undefined,
        visionEngine,
        ...(visionEngine === "direct_video"
          ? { videoProxyPreset, videoKeepAudio, directVideoChannel }
          : {}),
        providerId: selectedProviderId,
        categoryId,
        extraInstruction: extraInstruction.trim() || undefined,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        autoCreateEpisode,
      });
      pushToast(
        `已批量挂入任务中心 ${res.queuedCount} 条（${action === "preprocess" ? "本机免费预处理" : "AI 反推"}，右上角可查看进度）`,
      );
      await Promise.all([refreshVideoAnalyses(projectCode), refreshTaskCenter(false)]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSinglePreprocess(vaUid: string) {
    setError(null);
    try {
      const res = await studioApi.preprocessVideoAnalysis(vaUid, {
        skipAsr,
        runLocalVision,
        ollamaModel: ollamaModel || undefined,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
      }
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSingleAnalyze(vaUid: string) {
    setError(null);
    try {
      const res = await studioApi.analyzeVideoAnalysis(vaUid, {
        categoryId,
        extraInstruction: extraInstruction.trim() || undefined,
        providerId: selectedProviderId,
        visionEngine,
        ...(visionEngine === "direct_video"
          ? { videoProxyPreset, videoKeepAudio, directVideoChannel }
          : {}),
        ollamaModel: ollamaModel || undefined,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        storyboardOnly: true,
        skipAsr,
        runLocalVision: visionEngine === "direct_video" ? false : runLocalVision,
        autoCreateEpisode,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
      }
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleBatchCreateEpisodes(overrideUids?: string[], openCreated = false) {
    const vaUids = overrideUids ?? batchCreateTargets;
    if (vaUids.length === 0) return;
    setError(null);
    try {
      const res = await studioApi.batchCreateEpisodesFromVideoAnalyses(projectCode, {
        vaUids,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        categoryId,
      });
      await Promise.all([refreshProjectEpisodes(), refreshVideoAnalyses(projectCode)]);
      pushToast(`已生成 ${res.createdEpisodes.length} 个创意单`);
      if (openCreated && res.createdEpisodes[0]) {
        await openEpisode(res.createdEpisodes[0].ep_uid, 3);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleApplyToCurrentEpisode(vaUid: string) {
    if (!activeEpisodeUid) return;
    setError(null);
    try {
      await studioApi.applyVideoAnalysisToEpisode(vaUid, {
        epUid: activeEpisodeUid,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
      });
      await Promise.all([refreshActiveEpisode(), refreshProjectEpisodes(), refreshVideoAnalyses(projectCode)]);
      pushToast("已将该视频反推组应用到当前创意单");
      setActiveTab(3);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSaveTemplate(item: ProjectVideoAnalysisItem) {
    setError(null);
    try {
      const res = await studioApi.saveTemplateFromVideoAnalysis(item.va_uid, {
        name: `${item.blueprint?.title || item.title} · 爆款模板`,
      });
      await refreshCreativeTemplates();
      pushToast(`已沉淀为爆款模板：《${res.template.name}》`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDeleteGroup(vaUid: string) {
    setError(null);
    try {
      await studioApi.deleteVideoAnalysis(vaUid);
      setCheckedVaUids((prev) => prev.filter((id) => id !== vaUid));
      await refreshVideoAnalyses(projectCode);
      pushToast("已删除视频反推组");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function toggleRemixAngle(ang: "light_swap" | "hook_variant" | "twist_upgrade" | "deep_reimagine") {
    setRemixAngles((prev) =>
      prev.includes(ang) ? (prev.length > 1 ? prev.filter((x) => x !== ang) : prev) : [...prev, ang],
    );
  }

  async function handleIdeateVideoProposals(vaUid: string) {
    setError(null);
    try {
      const res = await studioApi.ideateVideoAnalysisProposals(vaUid, {
        count: remixProposalCount,
        angles: remixAngles,
        categoryId,
        dialogueLanguage: remixDialogueLang,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        extraInstruction: extraInstruction.trim() || undefined,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
        return;
      }
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleDeleteVideoProposal(vaUid: string, proposalId: string) {
    setError(null);
    try {
      await studioApi.deleteVideoAnalysisProposal(vaUid, proposalId);
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleClearVideoProposals(vaUid: string) {
    setError(null);
    try {
      await studioApi.clearVideoAnalysisProposals(vaUid);
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleBatchExpandVideoProposals(vaUid: string, proposalIds: string[]) {
    if (proposalIds.length === 0) return;
    setError(null);
    try {
      const res = await studioApi.batchExpandVideoAnalysisProposals(vaUid, {
        proposalIds,
        selectedAssetUids: selectedAssetUids.length > 0 ? selectedAssetUids : undefined,
        categoryId,
        dialogueLanguage: remixDialogueLang,
        providerId: selectedProviderId,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已提交批量建单至任务中心：共 ${proposalIds.length} 套视频二创方案`);
        void refreshTaskCenter(false);
        return;
      }
      await Promise.all([refreshProjectEpisodes(), refreshVideoAnalyses(projectCode)]);
      pushToast(`已批量生成 ${res.createdEpisodes.length} 条视频二创创意单`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleRetranscribeSelected(sensitivity: "standard" | "high") {
    if (!selectedItem) return;
    setError(null);
    try {
      const res = await studioApi.retranscribeVideoAnalysis(selectedItem.va_uid, {
        sensitivity,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
      }
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleRecaptionSelected() {
    if (!selectedItem) return;
    setError(null);
    try {
      const res = await studioApi.recaptionVideoAnalysis(selectedItem.va_uid, {
        ollamaModel: ollamaModel || undefined,
        async: true,
      });
      if (isAsyncTaskResult(res)) {
        pushToast(`已加入任务中心：${res.task.title}`);
        void refreshTaskCenter(false);
      }
      await refreshVideoAnalyses(projectCode);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSaveSegmentEdits() {
    if (!selectedItem?.analysis_meta?.segments?.length) return;
    setSavingSegments(true);
    setError(null);
    try {
      const updates = selectedItem.analysis_meta.segments.map((seg) => ({
        index: seg.index,
        transcript: segmentDrafts[seg.index]?.transcript ?? (seg.transcript || ""),
        visual_caption: segmentDrafts[seg.index]?.visual_caption ?? (seg.visual_caption || ""),
      }));
      await studioApi.patchVideoAnalysisSegments(selectedItem.va_uid, { updates });
      await refreshVideoAnalyses(projectCode);
      pushToast("已保存该视频反推组的片段笔记与台词校正");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingSegments(false);
    }
  }

  const selectedMeta = selectedItem?.analysis_meta || null;
  const selectedSegments = selectedMeta?.segments || [];
  const hasSegmentEdits = selectedSegments.some((seg) => {
    const d = segmentDrafts[seg.index];
    if (!d) return false;
    return d.transcript !== (seg.transcript || "") || d.visual_caption !== (seg.visual_caption || "");
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* ================= Section 1: Sleek Single-Row Batch Import Strip ================= */}
      <div
        className="ot-panel"
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => void handleDrop(e)}
        style={{
          padding: "12px 16px",
          display: "flex",
          flexDirection: "column",
          gap: 10,
          borderStyle: dragOver ? "dashed" : "solid",
          borderColor: dragOver ? "#60A5FA" : undefined,
          background: dragOver ? "rgba(59, 130, 246, 0.08)" : undefined,
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: "#F1F5F9", display: "flex", alignItems: "center", gap: 6 }}>
              <Film size={15} color="#A78BFA" />
              批量视频反推库 ({videoAnalyses.length})
            </div>
            <span style={{ fontSize: 12, color: "#94A3B8" }}>
              拖拽视频入表排队预处理与反推，确认后再勾选建单
            </span>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-sm"
              onClick={() => setShowPathImporter((v) => !v)}
            >
              <FolderOpen size={12} /> {showPathImporter ? "收起路径导入" : "路径/文件夹导入"}
            </button>
            <label className="ot-btn ot-btn-subtle ot-btn-sm" style={{ cursor: importing ? "wait" : "pointer" }}>
              <Upload size={12} /> {importing ? "导入中..." : "多选视频入表"}
              <input type="file" accept="video/*" multiple hidden disabled={importing} onChange={(e) => void handleFileInputChange(e)} />
            </label>
          </div>
        </div>

        {showPathImporter && (
          <div
            style={{
              padding: 12,
              borderRadius: 9,
              background: "var(--st-inset)",
              border: "1px solid var(--st-border)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <textarea
              className="ot-input"
              rows={2}
              style={{ fontSize: 12, resize: "vertical" }}
              placeholder="每行粘贴一个本地视频路径，例如 F:\Videos\demo1.mp4"
              value={pathLinesInput}
              onChange={(e) => setPathLinesInput(e.target.value)}
            />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input
                className="ot-input"
                style={{ flex: 1, minWidth: 240, fontSize: 12 }}
                placeholder="或粘贴本地文件夹路径一键扫描全部 MP4/MOV（如 F:\爆款参考库）"
                value={folderInput}
                onChange={(e) => setFolderInput(e.target.value)}
              />
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-sm"
                disabled={importing || (!pathLinesInput.trim() && !folderInput.trim())}
                onClick={() => void handleImportPathsAndFolder()}
              >
                {importing ? "扫描导入中..." : "导入到反推组表格"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ================= Section 2: Strategy Bar & Batch Video Table ================= */}
      <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
            反推组调度列表（{videoAnalyses.length} 条 · 已勾选 {activeChecked.length} 条）
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs"
              onClick={() => void refreshVideoAnalyses(projectCode)}
            >
              <RefreshCw size={11} /> 刷新
            </button>
            {failedItems.length > 0 && (
              <button
                type="button"
                className="ot-btn ot-btn-danger ot-btn-xs"
                onClick={() => void handleBatchQueue("analyze", failedItems.map((f) => f.va_uid))}
              >
                <AlertTriangle size={11} /> 重试失败 ({failedItems.length})
              </button>
            )}
          </div>
        </div>

        {/* Engine 3-Mode Selector + Collapsible Advanced Parameters Drawer */}
        <div
          style={{
            padding: 12,
            borderRadius: 10,
            background: "var(--st-inset)",
            border: "1px solid var(--st-border)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
            {(
              [
                {
                  id: "hybrid_local_ollama" as VisionEngineMode,
                  label: "省算力混合模式（推荐 · 仅传文本）",
                  sub: "本机 Ollama + Whisper → 文本分镜，省 85%+ 算力",
                },
                {
                  id: "ollama_local" as VisionEngineMode,
                  label: "纯本机 Ollama（100% 离线）",
                  sub: "识图与分镜全程本机运行，0 云端消耗",
                },
                {
                  id: "direct_video" as VisionEngineMode,
                  label: "极简视频直发大模型（真动态反推）",
                  sub: "360p·1fps 极简 MP4 直发大模型，音画最准",
                },
              ]
            ).map((eng) => {
              const selected = visionEngine === eng.id;
              return (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => {
                    visionEngineTouchedRef.current = true;
                    setVisionEngine(eng.id);
                  }}
                  style={{
                    textAlign: "left",
                    padding: "9px 12px",
                    borderRadius: 8,
                    cursor: "pointer",
                    border: `1px solid ${selected ? "rgba(59,130,246,0.55)" : "var(--st-border)"}`,
                    background: selected ? "rgba(37,99,235,0.12)" : "rgba(255,255,255,0.02)",
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 700, color: selected ? "#F8FAFC" : "#CBD5E1" }}>
                    {eng.label}
                  </div>
                  <div style={{ fontSize: 11, color: "#94A3B8", marginTop: 2 }}>{eng.sub}</div>
                </button>
              );
            })}
          </div>

          {/* 1-Line Summary + Progressive Disclosure Toggle */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5, color: "#94A3B8" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>ASR {skipAsr ? "关" : "开"}</span>
              <span>·</span>
              <span>
                {visionEngine === "direct_video"
                  ? `直发通道: ${directVideoChannel} (${videoProxyPreset === "ultra_light" ? "360p·1fps" : "480p·2fps"})`
                  : `Ollama: ${ollamaModel || "qwen2.5vl:7b"}`}
              </span>
              {selectedAssetUids.length > 0 && (
                <>
                  <span>·</span>
                  <span style={{ color: "#93C5FD" }}>已绑 {selectedAssetUids.length} 项出镜资产</span>
                </>
              )}
              {extraInstruction.trim() && (
                <>
                  <span>·</span>
                  <span style={{ color: "#DDD6FE" }}>含自定义二创要求</span>
                </>
              )}
            </div>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs"
              onClick={() => setShowEngineOptions((v) => !v)}
            >
              <SlidersHorizontal size={11} /> 反推参数与资产绑定 ({selectedAssetUids.length})
              {showEngineOptions ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          </div>

          {showEngineOptions && (
            <div style={{ paddingTop: 10, borderTop: "1px solid var(--st-border)", display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", fontSize: 12, color: "#CBD5E1" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input type="checkbox" checked={!skipAsr} onChange={(e) => setSkipAsr(!e.target.checked)} />
                  本机 ASR 转写
                </label>
                {visionEngine === "direct_video" ? (
                  <>
                    <select
                      className="ot-input"
                      style={{ width: 230, height: 28, fontSize: 11.5 }}
                      value={directVideoChannel}
                      onChange={(e) => setDirectVideoChannel(e.target.value as DirectVideoChannel)}
                      title="选择极简 MP4 视频直发通道"
                    >
                      <option value="auto">
                        自动择优 ({localAiTools?.cli.antigravityAvailable ? "agy 在线 · 直看直听" : "云端API / 兜底"})
                      </option>
                      <option value="antigravity">
                        Antigravity 直看直听 ({localAiTools?.cli.antigravityAvailable ? "已登录" : "未登录"})
                      </option>
                      <option value="antigravity_codex">双引擎 (Antigravity 看视频 + Codex 精编)</option>
                      <option value="cloud_api">云端视频 API (方舟 / Gemini / 百炼)</option>
                      <option value="codex_frames">仅发压缩帧图给 Codex CLI</option>
                    </select>
                    <select
                      className="ot-input"
                      style={{ width: 175, height: 28, fontSize: 11.5 }}
                      value={videoProxyPreset}
                      onChange={(e) => setVideoProxyPreset(e.target.value as VideoProxyPreset)}
                      title="控制发给大模型的最小视频分辨率与帧率"
                    >
                      <option value="ultra_light">极省算力 (360p · 1fps · ~0.5MB)</option>
                      <option value="balanced">细节增强 (480p · 2fps · ~1.5MB)</option>
                    </select>
                    <label
                      style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}
                      title="开启后压制 16kHz/24kbps 极简人声音轨，让 Antigravity / Gemini 同步听懂对白与音效；若仅靠本机 Whisper 可关闭再省约 30% Token"
                    >
                      <input
                        type="checkbox"
                        checked={videoKeepAudio}
                        onChange={(e) => setVideoKeepAudio(e.target.checked)}
                      />
                      保留极简音轨(同步听声)
                    </label>
                  </>
                ) : (
                  <>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                      <input type="checkbox" checked={runLocalVision} onChange={(e) => setRunLocalVision(e.target.checked)} />
                      本机 Ollama 逐段识图
                    </label>
                    <select
                      className="ot-input"
                      style={{ width: 185, height: 28, fontSize: 11.5 }}
                      value={ollamaModel}
                      onChange={(e) => {
                        ollamaModelTouchedRef.current = true;
                        setOllamaModel(e.target.value);
                      }}
                    >
                      {(localAiTools?.ollama.visionModels.length
                        ? localAiTools.ollama.visionModels
                        : ["qwen2.5vl:7b", "qwen2.5vl:3b"]
                      ).map((m) => (
                        <option key={m} value={m}>
                          Ollama: {m}
                        </option>
                      ))}
                    </select>
                  </>
                )}
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={autoCreateEpisode}
                    onChange={(e) => setAutoCreateEpisode(e.target.checked)}
                  />
                  反推完自动建单
                </label>
                {assetSelectorNode && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-sm"
                    onClick={() => setShowAssetsStrip((v) => !v)}
                  >
                    <Layers size={11} /> 绑定出镜资产 ({selectedAssetUids.length})
                  </button>
                )}
              </div>

              <input
                className="ot-input"
                style={{ width: "100%", height: 30, fontSize: 12 }}
                placeholder="可选统一二创要求（如：人物替换为 @玛丽莎，保留快节奏前3秒钩子）"
                value={extraInstruction}
                onChange={(e) => setExtraInstruction(e.target.value)}
              />

              {localAiTools?.ollama.recommendedReason && (
                <div style={{ fontSize: 11, color: "#64748B", display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <span>{localAiTools.ollama.recommendedReason}</span>
                  {localAiTools.asr.cachedModels && localAiTools.asr.cachedModels.length > 0 && (
                    <span style={{ color: "#34D399" }}>
                      语音离线模型：{localAiTools.asr.recommendedModelSize || localAiTools.asr.cachedModels[0]}
                    </span>
                  )}
                </div>
              )}

              {showAssetsStrip && assetSelectorNode && (
                <div style={{ paddingTop: 6, borderTop: "1px dashed var(--st-border)" }}>{assetSelectorNode}</div>
              )}
            </div>
          )}
        </div>

        {/* Filter Segmented Control + Batch Action Buttons */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <div className="ot-segmented">
              {(
                [
                  ["ALL", `全部 (${videoAnalyses.length})`],
                  ["PENDING", "待处理"],
                  ["PREPROCESSED", "已预处理"],
                  ["ANALYZED", "已反推"],
                  ["FAILED", "失败"],
                ] as Array<[StatusFilter, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`ot-segmented-item${statusFilter === id ? " is-active" : ""}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setStatusFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              className="ot-input"
              style={{ width: 168, height: 30, fontSize: 12 }}
              placeholder="搜索视频名/Hook..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-sm"
              disabled={batchPreprocessTargets.length === 0}
              onClick={() => void handleBatchQueue("preprocess")}
              title="将视频批量挂入任务中心，仅跑 FFmpeg + 本机 ASR + 本机 Ollama 识图（0 云端费用）"
            >
              批量本机预处理 ({batchPreprocessTargets.length})
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-primary ot-btn-sm"
              disabled={batchAnalyzeTargets.length === 0}
              onClick={() => void handleBatchQueue("analyze")}
              title="自动串联本机预处理与 AI 反推，并统一进入任务中心后台排队（已完成预处理的自动跳过）"
            >
              <Sparkles size={12} /> 批量一键反推 ({batchAnalyzeTargets.length})
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-subtle ot-btn-sm"
              disabled={batchCreateTargets.length === 0}
              onClick={() => void handleBatchCreateEpisodes(undefined, true)}
              title="把已反推就绪的视频批量生成左侧 CRxx 创意单"
            >
              <FilePlus2 size={12} /> 批量生成创意单 ({batchCreateTargets.length})
            </button>
          </div>
        </div>

        {/* Video Analysis Groups Data Table */}
        {filteredItems.length === 0 ? (
          <div style={{ padding: 24, textAlign: "center", color: "#8C9AB0", fontSize: 12, borderRadius: 8, background: "#0B0E14", border: "1px dashed #222D40" }}>
            {videoAnalyses.length === 0
              ? "当前项目还没有视频反推组。请在上方拖拽上传多个视频，或扫描本地文件夹批量入表。"
              : "当前筛选条件下无匹配的视频反推组。"}
          </div>
        ) : (
          <div style={{ overflowX: "auto", borderRadius: 8, border: "1px solid #1E293B", background: "#0B0E14" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.5 }}>
              <thead>
                <tr style={{ background: "#111827", color: "#94A3B8", textAlign: "left", borderBottom: "1px solid #1E293B" }}>
                  <th style={{ padding: "8px 10px", width: 32 }}>
                    <input
                      type="checkbox"
                      checked={allVisibleChecked}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setCheckedVaUids([...new Set([...checkedVaUids, ...filteredItems.map((i) => i.va_uid)])]);
                        } else {
                          const vis = new Set(filteredItems.map((i) => i.va_uid));
                          setCheckedVaUids((prev) => prev.filter((id) => !vis.has(id)));
                        }
                      }}
                    />
                  </th>
                  <th style={{ padding: "8px 10px" }}>封面与视频名称</th>
                  <th style={{ padding: "8px 10px" }}>本机预处理状态</th>
                  <th style={{ padding: "8px 10px" }}>AI 反推结果 / Hook 摘要</th>
                  <th style={{ padding: "8px 10px" }}>已关联创意单</th>
                  <th style={{ padding: "8px 10px", textAlign: "right" }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const checked = checkedVaUids.includes(item.va_uid);
                  const activeRow = selectedItem?.va_uid === item.va_uid;
                  const meta = item.analysis_meta;
                  const segsCount = meta?.segments?.length || 0;
                  const sm = statusBadgeMeta(item.status);
                  const liveTask = item.last_job_id ? tasksById.get(item.last_job_id) : undefined;
                  const coverUrl = mediaStreamUrl(item.cover_frame_path || meta?.segments[0]?.start_frame_path, { thumb: true });

                  return (
                    <tr
                      key={item.va_uid}
                      onClick={() => setSelectedVaUid(item.va_uid)}
                      style={{
                        cursor: "pointer",
                        borderBottom: "1px solid #162032",
                        background: activeRow ? "rgba(59, 130, 246, 0.12)" : "transparent",
                      }}
                    >
                      <td style={{ padding: "8px 10px" }} onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setCheckedVaUids((prev) =>
                              e.target.checked
                                ? [...prev, item.va_uid]
                                : prev.filter((id) => id !== item.va_uid),
                            );
                          }}
                        />
                      </td>
                      <td
                        style={{ padding: "8px 10px", minWidth: 210 }}
                        title="双击预览原视频"
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          const vUrl = mediaStreamUrl(item.video_path);
                          if (vUrl) {
                            setLightboxItem({
                              kind: "video",
                              url: vUrl,
                              title: item.title,
                              subtitle: `${item.duration_sec > 0 ? `${item.duration_sec.toFixed(1)}s` : ""}${item.resolution ? ` · ${item.resolution}` : ""}`,
                            });
                          }
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <div
                            style={{
                              position: "relative",
                              width: 56,
                              height: 36,
                              borderRadius: 4,
                              overflow: "hidden",
                              background: "#05070B",
                              border: "1px solid #222D40",
                              flexShrink: 0,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            {coverUrl ? (
                              <img src={coverUrl} alt={item.title} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                            ) : (
                              <Film size={14} color="#64748B" />
                            )}
                            <span
                              style={{
                                position: "absolute",
                                right: 2,
                                bottom: 2,
                                width: 15,
                                height: 15,
                                borderRadius: "50%",
                                background: "rgba(5, 7, 11, 0.78)",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Play size={8} color="#E2E8F0" fill="#E2E8F0" />
                            </span>
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 700, color: "#EEF2F8", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 210 }}>
                              {item.title}
                            </div>
                            <div style={{ fontSize: 10.5, color: "#8C9AB0", marginTop: 2 }}>
                              {item.duration_sec > 0 ? `${item.duration_sec.toFixed(1)}s` : "--"}
                              {item.resolution ? ` · ${item.resolution}` : ""}
                              <span style={{ marginLeft: 6, color: "#64748B" }}>· 双击播放</span>
                            </div>
                          </div>
                        </div>
                      </td>

                      <td style={{ padding: "8px 10px", minWidth: 165 }}>
                        {segsCount > 0 ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                            <span style={{ color: "#CBD5E1" }}>
                              {segsCount} 段三帧 ·{" "}
                              <span style={{ color: meta?.asr_status === "ok" ? "#34D399" : meta?.asr_status === "failed" ? "#FBBF24" : "#94A3B8" }}>
                                {meta?.asr_status === "ok" ? `ASR(${meta.asr_language || "ok"})` : meta?.asr_status === "failed" ? "ASR失败" : "ASR未跑"}
                              </span>
                            </span>
                            <span style={{ fontSize: 10.5, color: meta?.local_vision_status === "ok" ? "#34D399" : "#94A3B8" }}>
                              本机识图 {meta?.local_vision_completed_count ?? 0}/{segsCount}
                              {meta?.local_vision_model ? ` (${meta.local_vision_model})` : ""}
                            </span>
                            {meta?.ai_proxy_size_bytes ? (
                              <span style={{ fontSize: 10, color: "#60A5FA" }}>
                                极简MP4 {(meta.ai_proxy_size_bytes / 1024).toFixed(0)}KB ({meta.ai_proxy_resolution || "360p"}·{meta.ai_proxy_fps || 1}fps)
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span style={{ color: "#64748B" }}>尚未拉片预处理</span>
                        )}
                      </td>

                      <td style={{ padding: "8px 10px", minWidth: 220, maxWidth: 320 }}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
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
                            {item.blueprint?.beats?.length ? (
                              <span style={{ fontSize: 10.5, color: "#93C5FD" }}>
                                {item.blueprint.beats.length} 镜
                              </span>
                            ) : null}
                          </div>
                          {liveTask && (liveTask.effective_status === "RUNNING" || liveTask.effective_status === "QUEUED") ? (
                            <div style={{ fontSize: 10.5, color: "#93C5FD" }}>
                              {liveTask.progress_pct}% · {liveTask.stage_detail}
                            </div>
                          ) : item.status === "FAILED" && item.last_error ? (
                            <div style={{ fontSize: 10.5, color: "#FCA5A5", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={item.last_error}>
                              {item.last_error}
                            </div>
                          ) : item.blueprint?.hook ? (
                            <div style={{ fontSize: 10.5, color: "#9AA7BD", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={item.blueprint.hook}>
                              Hook: {item.blueprint.hook}
                            </div>
                          ) : null}
                        </div>
                      </td>

                      <td style={{ padding: "8px 10px" }} onClick={(e) => e.stopPropagation()}>
                        {item.linked_ep_uids.length === 0 ? (
                          <span style={{ color: "#64748B" }}>未建单</span>
                        ) : (
                          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                            {item.linked_ep_uids.map((epUid) => {
                              const epRow = epByUid.get(epUid);
                              return (
                                <button
                                  key={epUid}
                                  type="button"
                                  className="ot-btn"
                                  style={{ height: 21, padding: "0 6px", fontSize: 10.5, color: "#93C5FD" }}
                                  onClick={() => void openEpisode(epUid, 3)}
                                  title={epRow ? `打开创意单 ${epRow.episode_id}` : epUid}
                                >
                                  {epRow?.episode_id || epUid.slice(0, 8)}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </td>

                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                        <div style={{ display: "inline-flex", gap: 2, alignItems: "center" }}>
                          <button
                            type="button"
                            className="ot-btn ot-btn-ghost ot-btn-xs"
                            onClick={() => void handleSinglePreprocess(item.va_uid)}
                            title="本机预处理（拉片+ASR+识图）"
                          >
                            预处理
                          </button>
                          <button
                            type="button"
                            className="ot-btn ot-btn-subtle ot-btn-xs"
                            onClick={() => void handleSingleAnalyze(item.va_uid)}
                            title="执行 AI 反推分镜"
                          >
                            反推
                          </button>
                          {item.status === "ANALYZED" && (
                            <button
                              type="button"
                              className="ot-btn ot-btn-ghost ot-btn-xs"
                              style={{ color: "#6EE7B7" }}
                              onClick={() => void handleBatchCreateEpisodes([item.va_uid], true)}
                              title="基于此反推组创建新创意单并进入第3步"
                            >
                              建单
                            </button>
                          )}
                          <button
                            type="button"
                            className="ot-btn ot-btn-ghost ot-btn-xs ot-hover-reveal"
                            style={{ color: "#FCA5A5", padding: "0 5px" }}
                            onClick={() => void handleDeleteGroup(item.va_uid)}
                            title="删除此反推组"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ================= Section 3: Selected Video Group Details ================= */}
      {selectedItem && (
        <div className="ot-panel" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: "#F1F5F9" }}>
                反推组详情：{selectedItem.title}
              </span>
              <div className="ot-segmented">
                <button
                  type="button"
                  className={`ot-segmented-item${detailTab === "preprocess" ? " is-active" : ""}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setDetailTab("preprocess")}
                >
                  拉片条带 ({selectedSegments.length} 段)
                </button>
                <button
                  type="button"
                  className={`ot-segmented-item${detailTab === "blueprint" ? " is-active" : ""}`}
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => setDetailTab("blueprint")}
                >
                  分镜蓝图与多方案 ({selectedItem.blueprint?.beats?.length || 0} 镜)
                </button>
              </div>
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {selectedItem.blueprint?.beats?.length ? (
                <button
                  type="button"
                  className="ot-btn ot-btn-ghost ot-btn-sm"
                  onClick={() => void handleSaveTemplate(selectedItem)}
                >
                  <BookTemplate size={12} color="#C084FC" /> 存为模板
                </button>
              ) : null}
              {activeEpisodeUid && selectedItem.blueprint?.beats?.length ? (
                <button
                  type="button"
                  className="ot-btn ot-btn-ghost ot-btn-sm"
                  onClick={() => void handleApplyToCurrentEpisode(selectedItem.va_uid)}
                >
                  <CheckCircle2 size={12} /> 应用到当前单
                </button>
              ) : null}
              {selectedItem.blueprint?.beats?.length ? (
                <button
                  type="button"
                  className="ot-btn ot-btn-primary ot-btn-sm"
                  onClick={() => void handleBatchCreateEpisodes([selectedItem.va_uid], true)}
                >
                  以此反推组新建创意单 <ArrowRight size={12} />
                </button>
              ) : null}
            </div>
          </div>

          {detailTab === "preprocess" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {selectedSegments.length === 0 ? (
                <div style={{ padding: 20, textAlign: "center", color: "#94A3B8", fontSize: 12, background: "#0B0E14", borderRadius: 8 }}>
                  该视频尚未完成物理拉片，请点击右侧或列表中「预处理」完成抽帧、语音识别与本机看图。
                  <div style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="ot-btn ot-btn-primary"
                      onClick={() => void handleSinglePreprocess(selectedItem.va_uid)}
                    >
                      立即执行本机预处理
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 11 }}>
                      <span style={{ color: selectedMeta?.asr_status === "ok" ? "#34D399" : "#FBBF24" }}>
                        ASR:{" "}
                        {selectedMeta?.asr_status === "ok"
                          ? `已识别${selectedMeta.asr_language ? ` (${selectedMeta.asr_language})` : ""} · ${selectedMeta.asr_engine || "faster-whisper"}`
                          : selectedMeta?.asr_error || selectedMeta?.asr_status || "未识别"}
                      </span>
                      <span style={{ color: selectedMeta?.local_vision_status === "ok" ? "#34D399" : "#94A3B8" }}>
                        本机视觉: {selectedMeta?.local_vision_completed_count ?? 0}/{selectedSegments.length} 段
                        {selectedMeta?.local_vision_model ? ` (${selectedMeta.local_vision_model})` : ""}
                      </span>
                      {selectedMeta?.ai_proxy_size_bytes ? (
                        <span style={{ color: "#60A5FA" }}>
                          极简直发版: {(selectedMeta.ai_proxy_size_bytes / 1024).toFixed(0)}KB ({selectedMeta.ai_proxy_resolution || "360p"}·{selectedMeta.ai_proxy_fps || 1}fps{selectedMeta.ai_proxy_has_audio === false ? " 无音轨" : " 含音轨"})
                        </span>
                      ) : null}
                    </div>
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="ot-btn ot-btn-ghost ot-btn-xs"
                        onClick={() => void handleRetranscribeSelected("standard")}
                      >
                        <Mic size={11} /> 重新识别语音
                      </button>
                      <button
                        type="button"
                        className="ot-btn ot-btn-ghost ot-btn-xs"
                        onClick={() => void handleRetranscribeSelected("high")}
                      >
                        <Mic size={11} /> 强提取对白
                      </button>
                      <button
                        type="button"
                        className="ot-btn ot-btn-ghost ot-btn-xs"
                        disabled={!hasOllamaVlm}
                        onClick={() => void handleRecaptionSelected()}
                      >
                        <Eye size={11} /> 逐段识图
                      </button>
                      <button
                        type="button"
                        className={`ot-btn ot-btn-xs${hasSegmentEdits ? " ot-btn-primary" : " ot-btn-subtle"}`}
                        disabled={savingSegments}
                        onClick={() => void handleSaveSegmentEdits()}
                      >
                        <Save size={11} /> {savingSegments ? "保存中..." : hasSegmentEdits ? "保存校正*" : "保存校正"}
                      </button>
                      {selectedMeta?.full_transcript && (
                        <button
                          type="button"
                          className="ot-btn ot-btn-ghost ot-btn-xs"
                          onClick={() => setShowFullTranscript((v) => !v)}
                        >
                          {showFullTranscript ? "收起ASR原文" : "ASR原文"}
                        </button>
                      )}
                    </div>
                  </div>

                  {showFullTranscript && selectedMeta?.full_transcript && (
                    <div style={{ padding: 10, borderRadius: 6, background: "#0B0E14", border: "1px solid #1E293B", fontSize: 11.5, color: "#CBD5E1", whiteSpace: "pre-wrap" }}>
                      {selectedMeta.full_transcript}
                    </div>
                  )}

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(305px, 1fr))", gap: 10 }}>
                    {selectedSegments.map((seg) => {
                      const stripUrl = mediaStreamUrl(seg.storyboard_strip_path || seg.start_frame_path);
                      const draft = segmentDrafts[seg.index] || {
                        transcript: seg.transcript || "",
                        visual_caption: seg.visual_caption || "",
                      };
                      return (
                        <div
                          key={seg.index}
                          style={{
                            padding: 10,
                            borderRadius: 8,
                            background: "#0E131D",
                            border: "1px solid #222D40",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5 }}>
                            <span style={{ fontWeight: 700, color: "#93C5FD" }}>片段 #{seg.index}（起 / 中 / 尾）</span>
                            <span style={{ fontFamily: "monospace", color: "#94A3B8" }}>
                              {seg.start_sec.toFixed(1)}s - {seg.end_sec.toFixed(1)}s ({seg.duration_sec.toFixed(1)}s)
                            </span>
                          </div>
                          {stripUrl && (
                            <img
                              src={stripUrl}
                              alt={`seg-${seg.index}`}
                              title="双击查看大图"
                              onDoubleClick={() =>
                                setLightboxItem({
                                  kind: "image",
                                  url: stripUrl,
                                  title: `${selectedItem.title} · 片段 #${seg.index}`,
                                  subtitle: `${seg.start_sec.toFixed(1)}s - ${seg.end_sec.toFixed(1)}s`,
                                })
                              }
                              style={{
                                width: "100%",
                                height: 105,
                                objectFit: "cover",
                                borderRadius: 5,
                                background: "#05070B",
                                cursor: "zoom-in",
                              }}
                            />
                          )}
                          <textarea
                            className="ot-input"
                            rows={3}
                            style={{ fontSize: 11, lineHeight: 1.45, resize: "vertical", padding: "5px 7px" }}
                            placeholder="本机视觉笔记（可手动修改或点「本机逐段识图」）..."
                            value={draft.visual_caption}
                            onChange={(e) =>
                              setSegmentDrafts((prev) => ({
                                ...prev,
                                [seg.index]: { ...draft, visual_caption: e.target.value },
                              }))
                            }
                          />
                          <textarea
                            className="ot-input"
                            rows={2}
                            style={{ fontSize: 11, lineHeight: 1.45, resize: "vertical", padding: "5px 7px" }}
                            placeholder="语音对白 / 口播（可手动补写）..."
                            value={draft.transcript}
                            onChange={(e) =>
                              setSegmentDrafts((prev) => ({
                                ...prev,
                                [seg.index]: { ...draft, transcript: e.target.value },
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {detailTab === "blueprint" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {(selectedSegments.length > 0 || (selectedItem.blueprint?.beats?.length || 0) > 0) && (
                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: "#0D1320",
                    border: "1px solid #25324B",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: "#DDD6FE" }}>
                      基于此原片视听骨架 · 纯文本发散多套二创方案（0 额外视频 Token）
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <select
                        className="ot-input"
                        style={{ height: 25, fontSize: 11 }}
                        value={remixProposalCount}
                        onChange={(e) => setRemixProposalCount(Number(e.target.value))}
                      >
                        {[2, 3, 4, 6].map((n) => (
                          <option key={n} value={n}>
                            发散 {n} 套二创方案
                          </option>
                        ))}
                      </select>
                      <DialogueLanguageSelect
                        value={remixDialogueLang}
                        onChange={setRemixDialogueLang}
                        compact
                      />
                      <button
                        type="button"
                        className="ot-btn"
                        style={{ height: 26, fontSize: 11.5, borderColor: "#8B5CF6", color: "#DDD6FE", background: "rgba(139,92,246,0.16)" }}
                        onClick={() => void handleIdeateVideoProposals(selectedItem.va_uid)}
                      >
                        <Sparkles size={11} /> AI 发散 {remixProposalCount} 套二创方案
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap", fontSize: 11.5, color: "#CBD5E1" }}>
                    {(
                      [
                        ["light_swap", "轻度换壳复刻"],
                        ["hook_variant", "前3秒换Hook测试"],
                        ["twist_upgrade", "中度反转升级"],
                        ["deep_reimagine", "深度跨题材重构"],
                      ] as const
                    ).map(([id, label]) => (
                      <label key={id} style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={remixAngles.includes(id)}
                          onChange={() => toggleRemixAngle(id)}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  {(selectedItem.blueprint?.proposals?.length || 0) > 0 && (
                    <CreativeProposalPool
                      proposals={selectedItem.blueprint?.proposals || []}
                      heading="视频二创多方案池"
                      defaultTargetSeconds={Math.max(25, Math.round(selectedItem.duration_sec || 30))}
                      onDeleteProposal={(pid) => void handleDeleteVideoProposal(selectedItem.va_uid, pid)}
                      onClearAll={() => void handleClearVideoProposals(selectedItem.va_uid)}
                      onBatchExpand={(ids) => void handleBatchExpandVideoProposals(selectedItem.va_uid, ids)}
                    />
                  )}
                </div>
              )}

              {!selectedItem.blueprint || selectedItem.blueprint.beats.length === 0 ? (
                <div style={{ padding: 20, textAlign: "center", color: "#94A3B8", fontSize: 12, background: "#0B0E14", borderRadius: 8 }}>
                  该视频反推组尚未生成 AI 分镜蓝图。点击下方按钮将根据第②步本机预处理结果执行反推。
                  <div style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="ot-btn ot-btn-primary"
                      onClick={() => void handleSingleAnalyze(selectedItem.va_uid)}
                    >
                      <Sparkles size={12} /> 立即 AI 反推分镜脚本
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ padding: 10, borderRadius: 8, background: "#0B0E14", border: "1px solid #1E293B", display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
                    <div style={{ color: "#EEF2F8" }}>
                      <strong>Hook 钩子：</strong>
                      {selectedItem.blueprint.hook || "未提取"}
                    </div>
                    <div style={{ color: "#CBD5E1" }}>
                      <strong>视觉风格 DNA：</strong>
                      {selectedItem.blueprint.style_dna || "未提取"}
                    </div>
                    {selectedItem.blueprint.replaceable_slots && selectedItem.blueprint.replaceable_slots.length > 0 && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <strong style={{ color: "#94A3B8" }}>可替换槽位：</strong>
                        {selectedItem.blueprint.replaceable_slots.map((s, idx) => (
                          <span
                            key={`${s.slot}_${idx}`}
                            style={{ padding: "1px 7px", borderRadius: 999, background: "#162033", border: "1px solid #283652", color: "#93C5FD", fontSize: 11 }}
                          >
                            [{s.slot}] {s.role}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(305px, 1fr))", gap: 8 }}>
                    {selectedItem.blueprint.beats.map((b) => (
                      <div
                        key={b.gid}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          background: "#0E131D",
                          border: "1px solid #222D40",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                          fontSize: 11.5,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, color: "#93C5FD" }}>
                          <span>
                            {b.gid} · {b.title}
                          </span>
                          <span>{b.seconds}s</span>
                        </div>
                        <div style={{ color: "#E2E8F0", lineHeight: 1.45 }}>{b.visual_desc}</div>
                        <div style={{ color: "#94A3B8", fontSize: 11 }}>运镜：{b.camera_move}</div>
                        {b.audio_narration && (
                          <div style={{ color: "#34D399", fontSize: 11 }}>台词/音频：{b.audio_narration}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <MediaLightboxModal item={lightboxItem} onClose={() => setLightboxItem(null)} />
    </div>
  );
}
