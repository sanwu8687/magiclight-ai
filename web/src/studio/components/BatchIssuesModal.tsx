import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileSearch,
  RefreshCw,
  Replace,
  Search,
  Sparkles,
  Tag,
  Wrench,
  X,
} from "lucide-react";
import { studioApi } from "../api";
import { useStudioStore, type IssuesModalTab } from "../store/useStudioStore";
import { describeIssueRootCauseAndFix } from "../utils/issueDiagnostics";
import type {
  BatchReplaceTextResult,
  IssueCategory,
  ProjectIssueItem,
  ProjectIssuesReport,
} from "../types";

const CATEGORY_LABELS: Record<IssueCategory, string> = {
  MISSING_ASSET: "缺失资产",
  UNBOUND_TAG: "未登记标签",
  DIALOGUE: "对白核对",
  TIMING: "时长/语速",
  PSEUDO_CUT: "伪切镜",
  BINDING_RANGE: "镜号区间",
  OTHER: "其他",
};

const CATEGORY_COLORS: Record<IssueCategory, { bg: string; fg: string; border: string }> = {
  MISSING_ASSET: { bg: "rgba(239,68,68,0.16)", fg: "#FCA5A5", border: "rgba(239,68,68,0.45)" },
  UNBOUND_TAG: { bg: "rgba(245,158,11,0.16)", fg: "#FCD34D", border: "rgba(245,158,11,0.45)" },
  DIALOGUE: { bg: "rgba(168,85,247,0.16)", fg: "#D8B4FE", border: "rgba(168,85,247,0.45)" },
  TIMING: { bg: "rgba(59,130,246,0.16)", fg: "#93C5FD", border: "rgba(59,130,246,0.45)" },
  PSEUDO_CUT: { bg: "rgba(249,115,22,0.16)", fg: "#FDBA74", border: "rgba(249,115,22,0.45)" },
  BINDING_RANGE: { bg: "rgba(236,72,153,0.16)", fg: "#F9A8D4", border: "rgba(236,72,153,0.45)" },
  OTHER: { bg: "rgba(148,163,184,0.14)", fg: "#CBD5E1", border: "rgba(148,163,184,0.35)" },
};

interface MissingFixDraftConfig {
  action: "map_asset" | "strip_tag" | "replace_text";
  assetUid: string;
  replacementText: string;
  ensureBinding: boolean;
}

interface UnboundFixDraftConfig {
  action: "add_binding" | "replace_tag" | "strip_at";
  assetUid: string;
}

function parseEpisodeRangeNums(expr: string): Set<number> {
  const nums = new Set<number>();
  for (const part of expr.split(/[\s,，]+/)) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = token.match(/^(\d+)\s*(?:-|~|到|\.\.)\s*(\d+)$/);
    if (rangeMatch) {
      let a = Number(rangeMatch[1]);
      let b = Number(rangeMatch[2]);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b && i <= a + 500; i += 1) nums.add(i);
    } else if (/^\d+$/.test(token)) {
      nums.add(Number(token));
    }
  }
  return nums;
}

export function BatchIssuesModal() {
  const {
    activeProject,
    projectEpisodes,
    globalAssets,
    issuesModalOpen,
    issuesModalTab,
    issuesModalFilter,
    closeIssuesModal,
    jumpToEpisodeGroup,
    refreshActiveEpisode,
    refreshProjectEpisodes,
  } = useStudioStore();

  const [activeTab, setActiveTab] = useState<IssuesModalTab>(issuesModalTab);
  const [report, setReport] = useState<ProjectIssuesReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workingLabel, setWorkingLabel] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Tab 1 configs
  const [missingFilter, setMissingFilter] = useState("");
  const [missingConfigs, setMissingConfigs] = useState<Record<string, MissingFixDraftConfig>>({});
  const [unboundConfigs, setUnboundConfigs] = useState<Record<string, UnboundFixDraftConfig>>({});

  // Tab 2 filters & selection
  const [categoryFilter, setCategoryFilter] = useState<"ALL" | IssueCategory>("ALL");
  const [issueSearch, setIssueSearch] = useState("");
  const [selectedEpUids, setSelectedEpUids] = useState<Set<string>>(new Set());

  // Tab 3 Find & Replace state
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [isRegex, setIsRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [autoRecheckAfterReplace, setAutoRecheckAfterReplace] = useState(true);
  const [replaceScope, setReplaceScope] = useState<"prompts" | "storyboards" | "both">("prompts");
  const [epScopeMode, setEpScopeMode] = useState<"all" | "blocked" | "range">("all");
  const [epRangeExpr, setEpRangeExpr] = useState("");
  const [replaceResult, setReplaceResult] = useState<BatchReplaceTextResult | null>(null);

  const readyGlobalAssets = useMemo(
    () => globalAssets.filter((a) => a.status === "READY"),
    [globalAssets],
  );
  const readyGlobalAssetsRef = useRef(readyGlobalAssets);
  readyGlobalAssetsRef.current = readyGlobalAssets;

  const projectCodeValue = activeProject?.project_code;

  const loadIssues = useCallback(async () => {
    if (!projectCodeValue) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await studioApi.getProjectIssues(projectCodeValue);
      const readyAssets = readyGlobalAssetsRef.current;
      setReport(data);

      setMissingConfigs((prev) => {
        const next: Record<string, MissingFixDraftConfig> = {};
        for (const m of data.missing_asset_targets) {
          const existing = prev[m.target];
          if (existing) {
            next[m.target] = existing;
          } else {
            const suggested = m.suggested_global_assets[0];
            next[m.target] = {
              action: suggested ? "map_asset" : "strip_tag",
              assetUid: suggested?.asset_uid || readyAssets[0]?.asset_uid || "",
              replacementText: m.target,
              ensureBinding: true,
            };
          }
        }
        return next;
      });

      setUnboundConfigs((prev) => {
        const next: Record<string, UnboundFixDraftConfig> = {};
        for (const u of data.unbound_tag_targets) {
          const existing = prev[u.tag];
          if (existing) {
            next[u.tag] = existing;
          } else if (u.matched_global_asset) {
            next[u.tag] = {
              action: "add_binding",
              assetUid: u.matched_global_asset.asset_uid,
            };
          } else {
            next[u.tag] = {
              action: readyAssets.length > 0 ? "replace_tag" : "strip_at",
              assetUid: readyAssets[0]?.asset_uid || "",
            };
          }
        }
        return next;
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setLoadError(msg);
      setFeedback({ kind: "err", text: msg });
    } finally {
      setLoading(false);
    }
  }, [projectCodeValue]);

  useEffect(() => {
    if (!issuesModalOpen) return;
    setActiveTab(issuesModalTab);
    setMissingFilter(issuesModalTab === "missing_assets" ? issuesModalFilter : "");
    setIssueSearch(issuesModalTab === "all_issues" ? issuesModalFilter : "");
    setFeedback(null);
    setReplaceResult(null);
    void loadIssues();
  }, [issuesModalOpen, issuesModalTab, issuesModalFilter, loadIssues]);

  const syncProjectState = useCallback(async () => {
    await Promise.all([loadIssues(), refreshProjectEpisodes(), refreshActiveEpisode()]);
  }, [loadIssues, refreshProjectEpisodes, refreshActiveEpisode]);

  const filteredMissingTargets = useMemo(() => {
    if (!report) return [];
    const q = missingFilter.trim().toLowerCase();
    if (!q) return report.missing_asset_targets;
    return report.missing_asset_targets.filter(
      (m) =>
        m.target.toLowerCase().includes(q) ||
        m.episodes.some((e) => e.episode_id.toLowerCase().includes(q)),
    );
  }, [report, missingFilter]);

  const filteredUnboundTargets = useMemo(() => {
    if (!report) return [];
    const q = missingFilter.trim().toLowerCase();
    if (!q) return report.unbound_tag_targets;
    return report.unbound_tag_targets.filter(
      (u) =>
        u.tag.toLowerCase().includes(q) ||
        u.episodes.some((e) => e.episode_id.toLowerCase().includes(q)),
    );
  }, [report, missingFilter]);

  const filteredEpisodeIssues = useMemo(() => {
    if (!report) return [];
    const q = issueSearch.trim().toLowerCase();
    return report.episodes
      .map((ep) => {
        const matched = ep.issues.filter((iss) => {
          if (categoryFilter !== "ALL" && iss.category !== categoryFilter) return false;
          if (!q) return true;
          return (
            ep.episode_id.toLowerCase().includes(q) ||
            (iss.gid || "").toLowerCase().includes(q) ||
            (iss.target || "").toLowerCase().includes(q) ||
            iss.msg.toLowerCase().includes(q) ||
            (iss.snippet || "").toLowerCase().includes(q)
          );
        });
        return { ...ep, matchedIssues: matched };
      })
      .filter((ep) => ep.matchedIssues.length > 0);
  }, [report, categoryFilter, issueSearch]);

  if (!issuesModalOpen || !activeProject) return null;

  const projectCode = activeProject.project_code;
  const busy = Boolean(workingLabel);
  const blockedProjectEpisodes = projectEpisodes.filter((e) => (e.blocked_groups_count || 0) > 0);

  async function runAction(label: string, fn: () => Promise<string>) {
    setWorkingLabel(label);
    setFeedback(null);
    try {
      const msg = await fn();
      await syncProjectState();
      setFeedback({ kind: "ok", text: msg });
    } catch (e) {
      setFeedback({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setWorkingLabel(null);
    }
  }

  async function handleFixMissingOne(target: string) {
    const cfg = missingConfigs[target];
    if (!cfg) return;
    if (cfg.action === "map_asset" && !cfg.assetUid) {
      setFeedback({ kind: "err", text: `请先为「${target}」选择要映射的全局资产` });
      return;
    }
    await runAction(`正在批量修复缺失资产 [${target}]...`, async () => {
      const res = await studioApi.batchFixMissingAsset(projectCode, {
        target,
        action: cfg.action,
        target_asset_uid: cfg.action === "map_asset" ? cfg.assetUid : undefined,
        replacement_text: cfg.action === "replace_text" ? cfg.replacementText : undefined,
        ensure_binding: cfg.ensureBinding,
        run_check: true,
      });
      const cleared = res.results.filter((r) => r.before_blocked > 0 && r.after_blocked === 0).length;
      return `已批改 [${target}]：更新 ${res.updated_episodes} 集、替换 ${res.total_replacements} 处，${cleared} 集彻底解除阻塞`;
    });
  }

  async function handleFixAllMissing() {
    const targets = filteredMissingTargets.filter((m) => {
      const cfg = missingConfigs[m.target];
      return cfg && (cfg.action !== "map_asset" || Boolean(cfg.assetUid));
    });
    if (targets.length === 0) {
      setFeedback({ kind: "err", text: "没有可执行一键批改的缺失资产项（请检查映射资产是否已选择）" });
      return;
    }
    await runAction(`正在一键批改 ${targets.length} 项缺失资产...`, async () => {
      let totalEps = 0;
      let totalRepl = 0;
      for (const m of targets) {
        const cfg = missingConfigs[m.target];
        const res = await studioApi.batchFixMissingAsset(projectCode, {
          target: m.target,
          action: cfg.action,
          target_asset_uid: cfg.action === "map_asset" ? cfg.assetUid : undefined,
          replacement_text: cfg.action === "replace_text" ? cfg.replacementText : undefined,
          ensure_binding: cfg.ensureBinding,
          run_check: true,
        });
        totalEps += res.updated_episodes;
        totalRepl += res.total_replacements;
      }
      return `一键批改完成：共处理 ${targets.length} 种缺失资产，累计更新 ${totalEps} 集次、替换 ${totalRepl} 处`;
    });
  }

  async function handleFixUnboundOne(tag: string) {
    const cfg = unboundConfigs[tag];
    if (!cfg) return;
    if ((cfg.action === "add_binding" || cfg.action === "replace_tag") && !cfg.assetUid) {
      setFeedback({ kind: "err", text: `请先为 ${tag} 选择目标资产` });
      return;
    }
    await runAction(`正在批量处理未登记标签 ${tag}...`, async () => {
      const res = await studioApi.batchFixUnboundTag(projectCode, {
        tag,
        action: cfg.action,
        target_asset_uid: cfg.action === "strip_at" ? undefined : cfg.assetUid,
        run_check: true,
      });
      return `已处理标签 ${tag}：更新 ${res.updated_episodes} 集，修改 ${res.total_replacements} 处`;
    });
  }

  async function handleFixAllUnbound() {
    const targets = filteredUnboundTargets.filter((u) => {
      const cfg = unboundConfigs[u.tag];
      return cfg && (cfg.action === "strip_at" || Boolean(cfg.assetUid));
    });
    if (targets.length === 0) {
      setFeedback({ kind: "err", text: "没有可执行一键批改的未登记标签（请确认已选择目标资产）" });
      return;
    }
    await runAction(`正在一键批改 ${targets.length} 项未登记标签...`, async () => {
      let totalEps = 0;
      let totalRepl = 0;
      for (const u of targets) {
        const cfg = unboundConfigs[u.tag];
        const res = await studioApi.batchFixUnboundTag(projectCode, {
          tag: u.tag,
          action: cfg.action,
          target_asset_uid: cfg.action === "strip_at" ? undefined : cfg.assetUid,
          run_check: true,
        });
        totalEps += res.updated_episodes;
        totalRepl += res.total_replacements;
      }
      return `一键批改完成：共处理 ${targets.length} 个标签，累计更新 ${totalEps} 集次、修改 ${totalRepl} 处`;
    });
  }

  async function handleBatchAutoFix() {
    await runAction("正在执行一键全剧智能批修复（映射同名资产 + 补登绑定 + 全剧重检）...", async () => {
      const res = await studioApi.batchAutoFix(projectCode);
      const missingSummary =
        res.fixed_missing_assets.length > 0
          ? `映射缺失资产 ${res.fixed_missing_assets.map((m) => `${m.target}→${m.tag}(${m.updated_episodes}集)`).join("、")}`
          : "";
      const unboundSummary =
        res.fixed_unbound_tags.length > 0
          ? `补登参考绑定 ${res.fixed_unbound_tags.map((u) => `${u.tag}(${u.updated_episodes}集)`).join("、")}`
          : "";
      const parts = [missingSummary, unboundSummary, `重检 ${res.rechecked_episodes} 集`].filter(Boolean);
      return `智能批修复完成：${parts.join("；")}。报错剧集 ${res.before_blocked_episodes} → ${res.after_blocked_episodes} 集，阻塞组 ${res.before_blocked_groups} → ${res.after_blocked_groups} 组`;
    });
  }

  async function handleBatchRecheck(epUids?: string[]) {
    await runAction(
      epUids ? `正在重新体检 ${epUids.length} 集...` : "正在全剧重新体检与重建归因...",
      async () => {
        const res = await studioApi.batchRecheckProject(projectCode, {
          ep_uids: epUids,
        });
        return `体检完成：共检查 ${res.checked_episodes} 集，阻塞组数 ${res.before_total_blocked} → ${res.after_total_blocked}`;
      },
    );
  }

  async function handleBatchAiRepair(targetEps?: typeof filteredEpisodeIssues) {
    const selected = targetEps ?? filteredEpisodeIssues.filter((ep) => selectedEpUids.has(ep.ep_uid));
    if (selected.length === 0) return;

    const items = selected.map((ep) => {
      const hasEpisodeLevel = ep.matchedIssues.some((i: ProjectIssueItem) => !i.gid);
      const gids = hasEpisodeLevel
        ? undefined
        : Array.from(new Set(ep.matchedIssues.map((i: ProjectIssueItem) => i.gid!).filter(Boolean)));
      return { ep_uid: ep.ep_uid, gids };
    });

    await runAction(`正在调用 AI 定向修复 ${items.length} 集...`, async () => {
      const res = await studioApi.batchAiRepair(projectCode, { items });
      const failed = res.results.filter((r) => !r.ok);
      if (failed.length > 0) {
        return `AI 修复部分完成：成功 ${res.repaired_episodes}/${res.results.length} 集（失败：${failed
          .map((f) => `${f.episode_id}: ${f.error}`)
          .join("；")}）`;
      }
      const totalAfter = res.results.reduce((acc, r) => acc + r.after_blocked, 0);
      return `AI 定向修复完成：已处理 ${res.repaired_episodes} 集，当前剩余阻塞组 ${totalAfter} 个`;
    });
  }

  function resolveReplaceEpUids(): string[] | undefined {
    if (epScopeMode === "all") return undefined;
    if (epScopeMode === "blocked") {
      return blockedProjectEpisodes.map((e) => e.ep_uid);
    }
    const nums = parseEpisodeRangeNums(epRangeExpr);
    if (nums.size === 0) return [];
    return projectEpisodes.filter((e) => nums.has(e.episode_num)).map((e) => e.ep_uid);
  }

  async function handleReplacePreview(dryRun: boolean) {
    if (!findText) {
      setFeedback({ kind: "err", text: "请输入要查找的内容" });
      return;
    }
    const epUids = resolveReplaceEpUids();
    if (Array.isArray(epUids) && epUids.length === 0) {
      setFeedback({ kind: "err", text: "当前剧集筛选范围未匹配到任何剧集" });
      return;
    }
    setWorkingLabel(dryRun ? "正在全剧检索匹配..." : "正在批量替换并重新体检...");
    setFeedback(null);
    try {
      const res = await studioApi.batchReplaceText(projectCode, {
        find: findText,
        replace: replaceText,
        is_regex: isRegex,
        case_sensitive: caseSensitive,
        scope: replaceScope,
        ep_uids: epUids,
        dry_run: dryRun,
        run_check: autoRecheckAfterReplace,
      });
      setReplaceResult(res);
      if (!dryRun) {
        await syncProjectState();
        setFeedback({
          kind: "ok",
          text: `批量替换完成：共更新 ${res.matched_episodes} 集、替换 ${res.total_matches} 处`,
        });
      }
    } catch (e) {
      setFeedback({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setWorkingLabel(null);
    }
  }

  const summary = report?.summary;
  const tab1Count =
    (report?.missing_asset_targets.length ?? 0) + (report?.unbound_tag_targets.length ?? 0);

  return (
    <div className="ot-modal-backdrop" onClick={closeIssuesModal}>
      <div
        className="ot-panel"
        style={{
          width: "min(1120px, 96vw)",
          height: "min(860px, 92vh)",
          padding: 18,
          display: "flex",
          flexDirection: "column",
          gap: 12,
          overflow: "hidden",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700, display: "flex", alignItems: "center", gap: 8 }}>
                <Wrench size={17} color="#60A5FA" /> 全剧质检与批量修复中心
                <span style={{ fontSize: 12, color: "#9AA7BD", fontWeight: 500 }}>
                  《{activeProject.project_name}》
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
                <span className="ot-badge-err">
                  <AlertTriangle size={10} /> {summary?.total_episodes_with_issues ?? 0} 集报错
                </span>
                <span
                  style={{
                    fontSize: 11,
                    padding: "1px 8px",
                    borderRadius: 999,
                    background: "rgba(245,158,11,0.16)",
                    color: "#FCD34D",
                    border: "1px solid rgba(245,158,11,0.4)",
                  }}
                >
                  {summary?.total_blocked_groups ?? 0} 个阻塞组
                </span>
                <span style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                  共 {summary?.total_issues ?? 0} 条异常记录
                </span>
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="ot-btn ot-btn-amber"
              disabled={busy}
              onClick={() => void handleBatchAutoFix()}
              title="自动映射同名资产、补登【参考绑定】并用最新规则全剧重新体检"
            >
              <Sparkles size={13} /> 一键智能批修复
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              disabled={busy}
              onClick={() => void handleBatchRecheck()}
              title="用最新校验规则重跑全剧 draft.md 并精准归因到单组"
            >
              <RefreshCw size={13} /> 全剧重新体检
            </button>
            <button
              type="button"
              className="ot-btn"
              disabled={busy || loading}
              onClick={() => void loadIssues()}
            >
              <RefreshCw size={13} /> 刷新
            </button>
            <button
              type="button"
              className="ot-btn"
              style={{ width: 30, padding: 0 }}
              onClick={closeIssuesModal}
              aria-label="关闭"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        {/* Sub-Tab Strip */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            borderBottom: "1px solid #232C3D",
            paddingBottom: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className={`ot-btn${activeTab === "missing_assets" ? " ot-btn-primary" : ""}`}
              onClick={() => setActiveTab("missing_assets")}
            >
              <Tag size={13} /> 缺失资产与标签批改 ({tab1Count})
            </button>
            <button
              type="button"
              className={`ot-btn${activeTab === "all_issues" ? " ot-btn-primary" : ""}`}
              onClick={() => setActiveTab("all_issues")}
            >
              <FileSearch size={13} /> 全剧报错明细与快速定位 ({summary?.total_issues ?? 0})
            </button>
            <button
              type="button"
              className={`ot-btn${activeTab === "find_replace" ? " ot-btn-primary" : ""}`}
              onClick={() => setActiveTab("find_replace")}
            >
              <Replace size={13} /> 全剧批量查找与替换
            </button>
          </div>

          {workingLabel && (
            <span style={{ fontSize: 12, color: "#93C5FD", fontWeight: 600 }}>{workingLabel}</span>
          )}
        </div>

        {/* Feedback Banner */}
        {feedback && (
          <div
            style={{
              padding: "8px 12px",
              borderRadius: 7,
              fontSize: 12,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              background:
                feedback.kind === "ok" ? "rgba(16,185,129,0.14)" : "rgba(239,68,68,0.16)",
              border: `1px solid ${
                feedback.kind === "ok" ? "rgba(16,185,129,0.45)" : "rgba(239,68,68,0.45)"
              }`,
              color: feedback.kind === "ok" ? "#6EE7B7" : "#FCA5A5",
            }}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              className="ot-btn"
              style={{ height: 22, padding: "0 8px", fontSize: 11 }}
              onClick={() => setFeedback(null)}
            >
              关闭
            </button>
          </div>
        )}

        {/* Tab Body */}
        <div
          className="ot-studio-scroll"
          style={{ flex: 1, minHeight: 0, overflowY: "auto", paddingRight: 4 }}
        >
          {loading && !report ? (
            <div style={{ padding: 48, textAlign: "center", color: "#9AA7BD" }}>
              正在汇总全剧质检报告...
            </div>
          ) : loadError && !report && activeTab !== "find_replace" ? (
            <div className="ot-card is-blocked" style={{ padding: 32, textAlign: "center" }}>
              <AlertTriangle size={28} color="#F87171" style={{ marginBottom: 8 }} />
              <div style={{ fontSize: 14, fontWeight: 700, color: "#FCA5A5" }}>
                无法加载全剧质检报告：{loadError}
              </div>
              <div style={{ fontSize: 12, color: "#CBD5E1", marginTop: 8, lineHeight: 1.6 }}>
                {/not found|404/i.test(loadError)
                  ? "检测到本地 Sidecar 服务（127.0.0.1:17890）仍运行在旧版本，缺少批改接口。请重启 Sidecar 服务后点击下方「重新连接刷新」。"
                  : "请检查 Sidecar 服务是否正常运行后点击重试。"}
              </div>
              <div style={{ display: "flex", justifyContent: "center", gap: 8, marginTop: 14 }}>
                <button
                  type="button"
                  className="ot-btn ot-btn-primary"
                  disabled={loading}
                  onClick={() => void loadIssues()}
                >
                  <RefreshCw size={13} /> 重新连接刷新
                </button>
              </div>
            </div>
          ) : activeTab === "missing_assets" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {/* Search + Bulk Run */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ position: "relative", width: 280 }}>
                  <Search
                    size={12}
                    color="#647188"
                    style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)" }}
                  />
                  <input
                    className="ot-input"
                    style={{ width: "100%", paddingLeft: 26, height: 30 }}
                    placeholder="过滤角色/资产名或集号 (如 阿尔坎 / EP33)..."
                    value={missingFilter}
                    onChange={(e) => setMissingFilter(e.target.value)}
                  />
                </div>
                {filteredMissingTargets.length > 0 && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    disabled={busy}
                    onClick={() => void handleFixAllMissing()}
                  >
                    <Sparkles size={13} /> 一键批改全部缺失资产 ({filteredMissingTargets.length})
                  </button>
                )}
              </div>

              {filteredMissingTargets.length === 0 && filteredUnboundTargets.length === 0 ? (
                <div className="ot-card is-ready" style={{ padding: 36, textAlign: "center" }}>
                  <CheckCircle2 size={28} color="#34D399" style={{ marginBottom: 8 }} />
                  <div style={{ fontSize: 14, fontWeight: 700, color: "#EEF2F8" }}>
                    {missingFilter ? "未匹配到符合条件的缺失资产或未登记标签" : "全剧暂无 [MISSING_ASSET] 与未登记标签问题"}
                  </div>
                  <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 6, marginBottom: 14 }}>
                    你可以切换到其他标签页查看对白/时长/伪切镜问题，或进行全剧批量查找替换。
                  </div>
                  <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                    <button type="button" className="ot-btn" onClick={() => setActiveTab("all_issues")}>
                      查看全剧报错明细
                    </button>
                    <button type="button" className="ot-btn" onClick={() => setActiveTab("find_replace")}>
                      全剧查找替换
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Section A: [MISSING_ASSET: X] */}
              {filteredMissingTargets.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#FCA5A5" }}>
                    缺失资产标记（[MISSING_ASSET: 名称] · 共 {filteredMissingTargets.length} 种）
                  </div>
                  {filteredMissingTargets.map((m) => {
                    const cfg = missingConfigs[m.target] || {
                      action: "strip_tag" as const,
                      assetUid: readyGlobalAssets[0]?.asset_uid || "",
                      replacementText: m.target,
                      ensureBinding: true,
                    };
                    const suggestedIds = new Set(m.suggested_global_assets.map((s) => s.asset_uid));
                    const otherAssets = readyGlobalAssets.filter((a) => !suggestedIds.has(a.asset_uid));

                    return (
                      <div
                        key={m.target}
                        className="ot-card is-blocked"
                        style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontFamily: "monospace",
                                fontSize: 12.5,
                                fontWeight: 700,
                                padding: "2px 8px",
                                borderRadius: 5,
                                background: "rgba(239,68,68,0.22)",
                                color: "#FCA5A5",
                                border: "1px solid rgba(239,68,68,0.5)",
                              }}
                            >
                              [MISSING_ASSET: {m.target}]
                            </span>
                            <span style={{ fontSize: 12, color: "#CBD5E1" }}>
                              共 {m.occurrence_count} 处 · 涉及 {m.episodes.length} 集
                            </span>
                          </div>

                          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                            {m.episodes.map((ep) => (
                              <button
                                key={ep.ep_uid}
                                type="button"
                                className="ot-btn"
                                style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                                onClick={() => void jumpToEpisodeGroup(ep.ep_uid, ep.gids[0])}
                                title={`跳转到 ${ep.episode_id}${ep.gids.length ? ` (${ep.gids.join(", ")})` : ""}`}
                              >
                                {ep.episode_id}
                                {ep.gids.length > 0 ? `·${ep.gids.join(",")}` : ""} ({ep.count})
                              </button>
                            ))}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <select
                            className="ot-input"
                            style={{ height: 30 }}
                            value={cfg.action}
                            onChange={(e) => {
                              const action = e.target.value as MissingFixDraftConfig["action"];
                              setMissingConfigs((prev) => ({
                                ...prev,
                                [m.target]: { ...cfg, action },
                              }));
                            }}
                          >
                            <option value="map_asset">映射到已有资产 @标签</option>
                            <option value="strip_tag">转为纯文本（去除缺失标记）</option>
                            <option value="replace_text">替换为自定义文本</option>
                          </select>

                          {cfg.action === "map_asset" && (
                            <>
                              <select
                                className="ot-input"
                                style={{ height: 30, minWidth: 220 }}
                                value={cfg.assetUid}
                                onChange={(e) =>
                                  setMissingConfigs((prev) => ({
                                    ...prev,
                                    [m.target]: { ...cfg, assetUid: e.target.value },
                                  }))
                                }
                              >
                                <option value="">-- 选择全局资产 --</option>
                                {m.suggested_global_assets.map((s) => (
                                  <option key={s.asset_uid} value={s.asset_uid}>
                                    ★ 推荐: {s.tag_name} ({s.category})
                                  </option>
                                ))}
                                {otherAssets.map((a) => (
                                  <option key={a.asset_uid} value={a.asset_uid}>
                                    {a.tag_name} ({a.category})
                                  </option>
                                ))}
                              </select>
                              <label
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 5,
                                  fontSize: 11.5,
                                  color: "#CBD5E1",
                                  cursor: "pointer",
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={cfg.ensureBinding}
                                  onChange={(e) =>
                                    setMissingConfigs((prev) => ({
                                      ...prev,
                                      [m.target]: { ...cfg, ensureBinding: e.target.checked },
                                    }))
                                  }
                                />
                                同步绑定白名单与【参考绑定】
                              </label>
                            </>
                          )}

                          {cfg.action === "replace_text" && (
                            <input
                              className="ot-input"
                              style={{ height: 30, width: 220 }}
                              placeholder="输入替换文本..."
                              value={cfg.replacementText}
                              onChange={(e) =>
                                setMissingConfigs((prev) => ({
                                  ...prev,
                                  [m.target]: { ...cfg, replacementText: e.target.value },
                                }))
                              }
                            />
                          )}

                          <button
                            type="button"
                            className="ot-btn ot-btn-primary"
                            style={{ marginLeft: "auto" }}
                            disabled={busy}
                            onClick={() => void handleFixMissingOne(m.target)}
                          >
                            立即批改
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Section B: Unbound @tags */}
              {filteredUnboundTargets.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: "#FCD34D" }}>
                      未在【参考绑定】登记或未匹配资产的 @标签（共 {filteredUnboundTargets.length} 项）
                    </div>
                    <button
                      type="button"
                      className="ot-btn ot-btn-amber"
                      style={{ height: 26, fontSize: 11.5 }}
                      disabled={busy}
                      onClick={() => void handleFixAllUnbound()}
                    >
                      <Sparkles size={12} /> 一键批改全部未登记标签 ({filteredUnboundTargets.length})
                    </button>
                  </div>
                  {filteredUnboundTargets.map((u) => {
                    const cfg = unboundConfigs[u.tag] || {
                      action: u.matched_global_asset ? ("add_binding" as const) : ("strip_at" as const),
                      assetUid: u.matched_global_asset?.asset_uid || readyGlobalAssets[0]?.asset_uid || "",
                    };
                    return (
                      <div
                        key={u.tag}
                        className="ot-card is-dirty"
                        style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontFamily: "monospace",
                                fontSize: 12.5,
                                fontWeight: 700,
                                padding: "2px 8px",
                                borderRadius: 5,
                                background: "rgba(245,158,11,0.2)",
                                color: "#FCD34D",
                                border: "1px solid rgba(245,158,11,0.45)",
                              }}
                            >
                              {u.tag}
                            </span>
                            <span style={{ fontSize: 12, color: "#CBD5E1" }}>
                              {u.occurrence_count} 处 · {u.episodes.length} 集
                            </span>
                            <span
                              style={{
                                fontSize: 11,
                                color: u.matched_global_asset ? "#34D399" : "#9AA7BD",
                              }}
                            >
                              {u.matched_global_asset
                                ? `✓ 全本资产库已存在 ${u.matched_global_asset.tag_name}`
                                : "全本资产库暂无同名资产"}
                            </span>
                          </div>

                          <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                            {u.episodes.map((ep) => (
                              <button
                                key={ep.ep_uid}
                                type="button"
                                className="ot-btn"
                                style={{ height: 22, padding: "0 7px", fontSize: 11 }}
                                onClick={() => void jumpToEpisodeGroup(ep.ep_uid, ep.gids[0])}
                              >
                                {ep.episode_id}
                                {ep.gids.length > 0 ? `·${ep.gids.join(",")}` : ""}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <select
                            className="ot-input"
                            style={{ height: 30 }}
                            value={cfg.action}
                            onChange={(e) =>
                              setUnboundConfigs((prev) => ({
                                ...prev,
                                [u.tag]: {
                                  ...cfg,
                                  action: e.target.value as UnboundFixDraftConfig["action"],
                                },
                              }))
                            }
                          >
                            <option value="add_binding">自动补登【参考绑定】</option>
                            <option value="replace_tag">替换为已有资产 @标签</option>
                            <option value="strip_at">去掉 @ 转为纯文本</option>
                          </select>

                          {(cfg.action === "add_binding" || cfg.action === "replace_tag") && (
                            <select
                              className="ot-input"
                              style={{ height: 30, minWidth: 220 }}
                              value={cfg.assetUid}
                              onChange={(e) =>
                                setUnboundConfigs((prev) => ({
                                  ...prev,
                                  [u.tag]: { ...cfg, assetUid: e.target.value },
                                }))
                              }
                            >
                              <option value="">-- 选择全局资产 --</option>
                              {readyGlobalAssets.map((a) => (
                                <option key={a.asset_uid} value={a.asset_uid}>
                                  {a.tag_name} ({a.category})
                                </option>
                              ))}
                            </select>
                          )}

                          <button
                            type="button"
                            className="ot-btn ot-btn-primary"
                            style={{ marginLeft: "auto" }}
                            disabled={busy}
                            onClick={() => void handleFixUnboundOne(u.tag)}
                          >
                            立即批改
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : activeTab === "all_issues" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {/* Category Pills & Search */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className={`ot-btn${categoryFilter === "ALL" ? " ot-btn-primary" : ""}`}
                    style={{ height: 26, padding: "0 9px", fontSize: 11 }}
                    onClick={() => setCategoryFilter("ALL")}
                  >
                    全部 ({summary?.total_issues ?? 0})
                  </button>
                  {(Object.keys(CATEGORY_LABELS) as IssueCategory[]).map((cat) => {
                    const cnt = summary?.by_category[cat] ?? 0;
                    if (cnt === 0 && categoryFilter !== cat) return null;
                    return (
                      <button
                        key={cat}
                        type="button"
                        className={`ot-btn${categoryFilter === cat ? " ot-btn-primary" : ""}`}
                        style={{ height: 26, padding: "0 9px", fontSize: 11 }}
                        onClick={() => setCategoryFilter(cat)}
                      >
                        {CATEGORY_LABELS[cat]} ({cnt})
                      </button>
                    );
                  })}
                </div>

                <div style={{ position: "relative", width: 250 }}>
                  <Search
                    size={12}
                    color="#647188"
                    style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)" }}
                  />
                  <input
                    className="ot-input"
                    style={{ width: "100%", paddingLeft: 26, height: 28, fontSize: 11.5 }}
                    placeholder="搜索集号 / G组 / 错误关键词..."
                    value={issueSearch}
                    onChange={(e) => setIssueSearch(e.target.value)}
                  />
                </div>
              </div>

              {/* Bulk Toolbar */}
              <div
                className="ot-card"
                style={{
                  padding: "8px 12px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  flexWrap: "wrap",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() =>
                      setSelectedEpUids(new Set(filteredEpisodeIssues.map((e) => e.ep_uid)))
                    }
                  >
                    全选筛选结果 ({filteredEpisodeIssues.length})
                  </button>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, padding: "0 8px", fontSize: 11 }}
                    onClick={() => setSelectedEpUids(new Set())}
                  >
                    清空
                  </button>
                  <span style={{ fontSize: 11.5, color: "#9AA7BD" }}>
                    已选 {selectedEpUids.size} 集
                  </span>
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 26, fontSize: 11.5 }}
                    disabled={busy || selectedEpUids.size === 0}
                    onClick={() => void handleBatchRecheck(Array.from(selectedEpUids))}
                  >
                    <RefreshCw size={11} /> 批量重新体检 ({selectedEpUids.size}集)
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-amber"
                    style={{ height: 26, fontSize: 11.5 }}
                    disabled={busy || selectedEpUids.size === 0}
                    onClick={() => void handleBatchAiRepair()}
                    title="针对选中剧集的报错组（或全集）自动注入报错信息并调用大模型定向修复"
                  >
                    <Sparkles size={11} /> 批量 AI 修选中 ({selectedEpUids.size}集)
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    style={{ height: 26, fontSize: 11.5 }}
                    disabled={busy || filteredEpisodeIssues.length === 0}
                    onClick={() => void handleBatchAiRepair(filteredEpisodeIssues)}
                    title="对当前筛选出的全部报错剧集批量执行 AI 定向修复"
                  >
                    <Sparkles size={11} /> 一键 AI 批修全部筛选报错 ({filteredEpisodeIssues.length}集)
                  </button>
                </div>
              </div>

              {filteredEpisodeIssues.length === 0 ? (
                <div className="ot-card is-ready" style={{ padding: 36, textAlign: "center" }}>
                  <CheckCircle2 size={28} color="#34D399" style={{ marginBottom: 8 }} />
                  <div style={{ fontSize: 14, fontWeight: 700 }}>
                    {report?.episodes.length === 0 ? "全剧校验全部通过，未发现阻塞报错！" : "当前筛选条件下无匹配报错"}
                  </div>
                </div>
              ) : (
                filteredEpisodeIssues.map((ep) => {
                  const checked = selectedEpUids.has(ep.ep_uid);
                  const firstGid = ep.matchedIssues[0]?.gid;
                  return (
                    <div
                      key={ep.ep_uid}
                      className="ot-card"
                      style={{
                        padding: 12,
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                        borderColor: checked ? "#3B82F6" : "rgba(239,68,68,0.45)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <label
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 8,
                            cursor: "pointer",
                            fontSize: 13.5,
                            fontWeight: 700,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedEpUids((prev) => {
                                const next = new Set(prev);
                                if (next.has(ep.ep_uid)) next.delete(ep.ep_uid);
                                else next.add(ep.ep_uid);
                                return next;
                              })
                            }
                          />
                          <span>{ep.episode_id}</span>
                          <span className="ot-badge-err">阻塞 {ep.blocked_groups_count} 组</span>
                          <span style={{ fontSize: 11.5, color: "#9AA7BD", fontWeight: 400 }}>
                            匹配 {ep.matchedIssues.length} 条问题
                          </span>
                        </label>

                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 24, padding: "0 9px", fontSize: 11 }}
                          onClick={() => void jumpToEpisodeGroup(ep.ep_uid, firstGid)}
                        >
                          跳转本集 <ArrowRight size={11} />
                        </button>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {ep.matchedIssues.map((iss) => {
                          const style = CATEGORY_COLORS[iss.category];
                          const diag = describeIssueRootCauseAndFix(iss.msg, iss.category);
                          return (
                            <div
                              key={iss.id}
                              style={{
                                padding: "7px 10px",
                                borderRadius: 6,
                                background: "#10141D",
                                border: "1px solid #232C3D",
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "flex-start",
                                gap: 10,
                              }}
                            >
                              <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                  <span
                                    style={{
                                      fontSize: 10.5,
                                      fontWeight: 700,
                                      fontFamily: "monospace",
                                      padding: "1px 6px",
                                      borderRadius: 4,
                                      background: "#1B2230",
                                      color: "#E2E8F0",
                                    }}
                                  >
                                    {iss.gid || "全集"}
                                  </span>
                                  <span
                                    style={{
                                      fontSize: 10.5,
                                      fontWeight: 600,
                                      padding: "1px 6px",
                                      borderRadius: 4,
                                      background: style.bg,
                                      color: style.fg,
                                      border: `1px solid ${style.border}`,
                                    }}
                                  >
                                    {CATEGORY_LABELS[iss.category]}
                                  </span>
                                  <span style={{ fontSize: 12, color: "#EEF2F8", lineHeight: 1.45 }}>
                                    {iss.msg}
                                  </span>
                                </div>
                                <div style={{ fontSize: 11, color: "#FCA5A5", lineHeight: 1.4 }}>
                                  <strong>根源：</strong>{diag.rootCause}
                                </div>
                                <div style={{ fontSize: 11, color: "#6EE7B7", lineHeight: 1.4 }}>
                                  <strong>方案：</strong>{diag.fixGuide}
                                </div>
                                {iss.snippet && (
                                  <div
                                    style={{
                                      fontSize: 11,
                                      fontFamily: "monospace",
                                      color: "#9AA7BD",
                                      background: "#0B0E14",
                                      padding: "3px 7px",
                                      borderRadius: 4,
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                    title={iss.snippet}
                                  >
                                    {iss.snippet}
                                  </div>
                                )}
                              </div>

                              <button
                                type="button"
                                className="ot-btn"
                                style={{ height: 24, padding: "0 8px", fontSize: 11, flexShrink: 0 }}
                                onClick={() => void jumpToEpisodeGroup(iss.ep_uid, iss.gid)}
                              >
                                定位
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
            /* Tab 3: Find & Replace */
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="ot-card" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12, color: "#CBD5E1" }}>
                    <span>查找内容</span>
                    <input
                      className="ot-input"
                      placeholder="例如：[MISSING_ASSET: 阿尔坎] 或 错误词/台词片段"
                      value={findText}
                      onChange={(e) => setFindText(e.target.value)}
                    />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12, color: "#CBD5E1" }}>
                    <span>替换为（留空表示删除）</span>
                    <input
                      className="ot-input"
                      placeholder="例如：@阿尔坎"
                      value={replaceText}
                      onChange={(e) => setReplaceText(e.target.value)}
                    />
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", fontSize: 12, color: "#CBD5E1" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                    <input type="checkbox" checked={isRegex} onChange={(e) => setIsRegex(e.target.checked)} />
                    正则表达式
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={caseSensitive}
                      onChange={(e) => setCaseSensitive(e.target.checked)}
                    />
                    区分大小写
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={autoRecheckAfterReplace}
                      onChange={(e) => setAutoRecheckAfterReplace(e.target.checked)}
                    />
                    替换后自动重检提示词
                  </label>

                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <span>作用范围</span>
                    <select
                      className="ot-input"
                      style={{ height: 28 }}
                      value={replaceScope}
                      onChange={(e) =>
                        setReplaceScope(e.target.value as "prompts" | "storyboards" | "both")
                      }
                    >
                      <option value="prompts">提示词 (draft.md)</option>
                      <option value="storyboards">电影级分镜 (_storyboard.md)</option>
                      <option value="both">分镜与提示词</option>
                    </select>
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12 }}>
                  <span style={{ color: "#9AA7BD" }}>剧集范围：</span>
                  <button
                    type="button"
                    className={`ot-btn${epScopeMode === "all" ? " ot-btn-primary" : ""}`}
                    style={{ height: 26, padding: "0 9px", fontSize: 11.5 }}
                    onClick={() => setEpScopeMode("all")}
                  >
                    全部剧集 ({projectEpisodes.length})
                  </button>
                  <button
                    type="button"
                    className={`ot-btn${epScopeMode === "blocked" ? " ot-btn-primary" : ""}`}
                    style={{ height: 26, padding: "0 9px", fontSize: 11.5 }}
                    onClick={() => setEpScopeMode("blocked")}
                  >
                    仅报错集 ({blockedProjectEpisodes.length})
                  </button>
                  <button
                    type="button"
                    className={`ot-btn${epScopeMode === "range" ? " ot-btn-primary" : ""}`}
                    style={{ height: 26, padding: "0 9px", fontSize: 11.5 }}
                    onClick={() => setEpScopeMode("range")}
                  >
                    自定义集数区间
                  </button>
                  {epScopeMode === "range" && (
                    <input
                      className="ot-input"
                      style={{ height: 26, width: 160, fontSize: 11.5 }}
                      placeholder="如 1-20,33"
                      value={epRangeExpr}
                      onChange={(e) => setEpRangeExpr(e.target.value)}
                    />
                  )}

                  <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="ot-btn"
                      disabled={busy}
                      onClick={() => void handleReplacePreview(true)}
                    >
                      <Search size={13} /> 预览命中结果
                    </button>
                    <button
                      type="button"
                      className="ot-btn ot-btn-primary"
                      disabled={busy}
                      onClick={() => void handleReplacePreview(false)}
                    >
                      <Replace size={13} /> 确认执行批量替换
                    </button>
                  </div>
                </div>
              </div>

              {replaceResult && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#CBD5E1" }}>
                    {replaceResult.dry_run ? "预览结果" : "执行结果"}：共命中{" "}
                    <span style={{ color: "#60A5FA" }}>{replaceResult.matched_episodes}</span> 集、
                    <span style={{ color: "#34D399" }}>{replaceResult.total_matches}</span> 处
                  </div>
                  {replaceResult.previews.length === 0 ? (
                    <div className="ot-card" style={{ padding: 20, textAlign: "center", color: "#9AA7BD", fontSize: 12 }}>
                      未在所选范围内找到匹配文本。
                    </div>
                  ) : (
                    replaceResult.previews.map((pv, idx) => (
                      <div
                        key={`${pv.ep_uid}_${pv.file_kind}_${idx}`}
                        className="ot-card"
                        style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, fontWeight: 700 }}>
                            <span>{pv.episode_id}</span>
                            <span style={{ fontSize: 11, color: "#9AA7BD", fontWeight: 500 }}>
                              {pv.file_kind === "prompts" ? "draft.md" : "_storyboard.md"} · 命中 {pv.match_count} 处
                            </span>
                            {typeof pv.before_blocked === "number" && typeof pv.after_blocked === "number" && (
                              <span style={{ fontSize: 11, color: pv.after_blocked === 0 ? "#34D399" : "#FCD34D" }}>
                                阻塞组 {pv.before_blocked} → {pv.after_blocked}
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                            onClick={() => void jumpToEpisodeGroup(pv.ep_uid, null)}
                          >
                            查看本集
                          </button>
                        </div>
                        {pv.samples.map((smp) => (
                          <div key={smp.line_no} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                            <div style={{ fontSize: 10.5, color: "#647188" }}>第 {smp.line_no} 行</div>
                            <div className="ot-diff-before">- {smp.before}</div>
                            <div className="ot-diff-after">+ {smp.after}</div>
                          </div>
                        ))}
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
