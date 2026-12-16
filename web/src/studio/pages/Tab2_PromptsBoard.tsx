import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Clock,
  Edit3,
  FileCode2,
  Layers,
  Lock,
  Network,
  List,
  RefreshCw,
  Save,
  Sparkles,
  Square,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { mediaStreamUrl, studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { BatchMode, ContextSignal, GroupBinding, ParsedShot, StudioDrawGroup } from "../types";
import { BatchGenerateModal } from "../components/BatchGenerateModal";
import { StatusBadge } from "../components/StatusBadge";
import {
  describeIssueRootCauseAndFix,
  diagnoseGroupIssues,
} from "../utils/issueDiagnostics";

const DEFAULT_DIRECTOR_PROMPT =
  "注重情绪表达、事件冲突和人物表演，要有电影感的运镜和视听语言设计，严格基于已绑定的本地资产白名单生成高完成度分镜与 Seedance 提示词。";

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
    globalAssets,
    batchRun,
    busyLabel,
    llmStreamText,
    llmStreamChars,
    focusGroupGid,
    clearLlmStream,
    clearFocusGroupGid,
    openIssuesModal,
    setActiveTab,
    openEpisode,
    refreshActiveEpisode,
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
    setStageMode(episodeDetail.groups.length === 0 && !episodeDetail.draft_text.trim() ? "storyboard" : "prompts");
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

  const { episode } = episodeDetail;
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
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
              {episode.episode_id} 分镜脚本与提示词编排台
            </h2>
            <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 3 }}>
              先撰写/导入电影级分镜，再基于分镜与白名单编译 Seedance 提示词（15s / 30s 上限）
            </div>
          </div>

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
              全集锁本移交抽卡 <ArrowRight size={13} />
            </button>
          </div>
        )}
      </div>

      {/* Director / Storyboard Extra Instruction Bar */}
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
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>本集尚未生成提示词</div>
            <div style={{ fontSize: 12, color: "#647188", marginBottom: 16 }}>
              {episodeDetail.storyboard_text.trim()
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
            {visibleGroups.map((g) => (
              <ListGroupEditor
                key={g.group_uid}
                group={g}
                cardRef={(el) => {
                  unitRefs.current[g.group_uid] = el;
                }}
                highlighted={highlightedGroupUid === g.group_uid}
                onSave={(text, sec) =>
                  runBusy(`保存 ${g.gid}...`, () =>
                    studioApi.updateGroup(g.group_uid, { prompt_text: text, seconds: sec }),
                  )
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
            ))}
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
  cardRef,
  highlighted,
  onSave,
  onRetime,
  onOpenEdit,
  onOpenIssues,
  onRegen,
  onLock,
}: {
  group: StudioDrawGroup;
  cardRef?: (el: HTMLDivElement | null) => void;
  highlighted?: boolean;
  onSave: (text: string, sec: number) => Promise<void>;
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

  return (
    <div
      ref={cardRef}
      className={`ot-card ${group.status === "DIRTY" ? "is-dirty" : group.status === "BLOCKED" ? "is-blocked" : group.human_locked === 1 ? "is-ready" : ""}${highlighted ? " is-highlighted" : ""}`}
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontWeight: 700, fontSize: 14 }}>{group.gid}</span>
          <input
            type="number"
            min={4}
            max={30}
            className="ot-input"
            style={{ width: 60, height: 24 }}
            value={sec}
            onChange={(e) => setSec(Number(e.target.value))}
          />
          <span style={{ fontSize: 11, color: "#9AA7BD" }}>秒 · {group.aspect}</span>
          <StatusBadge status={group.status} />
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="ot-btn" onClick={() => void onSave(text, sec)}>保存并重检</button>
          <button type="button" className="ot-btn" onClick={onOpenEdit}><Edit3 size={11} /> 诊断编辑</button>
          <button type="button" className="ot-btn" onClick={onRetime}><Clock size={11} /> 调时</button>
          <button type="button" className="ot-btn" onClick={() => void onRegen()}>重生成此组</button>
          <button
            type="button"
            className={`ot-btn${group.human_locked === 1 ? "" : " ot-btn-primary"}`}
            onClick={() => void onLock(group.human_locked !== 1)}
          >
            <Lock size={11} /> {group.human_locked === 1 ? "已锁本" : "锁本"}
          </button>
        </div>
      </div>
      <GroupIssueAlert
        group={group}
        onRetime={onRetime}
        onOpenEdit={onOpenEdit}
        onOpenIssues={onOpenIssues}
      />
      <textarea
        className="ot-input ot-studio-scroll"
        style={{ height: 150, fontFamily: "monospace", lineHeight: 1.5 }}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}
