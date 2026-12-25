import { useEffect, useState } from "react";
import {
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  Star,
  Terminal,
} from "lucide-react";
import { useEditorUiStore } from "../../store/uiStore";
import { Wrench as ReworkWrenchIcon } from "lucide-react";
import { mediaStreamUrl, studioApi, subscribeStudioEvents } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type { GroupBinding, ProjectCanvasAuditReport, ProjectStageAllState, StudioVideoTake } from "../types";
import { StatusBadge } from "../components/StatusBadge";
import { ReworkQueuePanel } from "../components/ReworkQueuePanel";

const FALLBACK_VIDEO_MODELS: Array<{ model: string; displayName: string }> = [
  { model: "seedance_2.5", displayName: "即梦 Seedance 2.5" },
  { model: "seedance_2.0", displayName: "即梦 Seedance 2.0" },
  { model: "seedance_2.0_fast", displayName: "即梦 Seedance 2.0 Fast" },
];

function formatTakeError(errMsg: string | null): string | null {
  if (!errMsg) return null;
  const trimmed = errMsg.trim();
  if (!trimmed.startsWith("{")) return errMsg;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string };
      creditConfirmation?: { minimumCreditCeiling?: number; reason?: string };
    };
    const min = parsed.creditConfirmation?.minimumCreditCeiling;
    if (typeof min === "number" || parsed.creditConfirmation?.reason === "ceiling_too_low") {
      return `需积分确认：即梦报价 ${min ?? "高于上限"} 积分 > 当前单卡上限（未扣费，调高上限后即可续跑）`;
    }
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // ignore JSON parse failure
  }
  return errMsg;
}

export function Tab3DrawMonitor() {
  const setAppView = useEditorUiStore((s) => s.setView);
  const pushToast = useEditorUiStore((s) => s.pushToast);

  const {
    episodeDetail,
    projectEpisodes,
    dreaminaStatus,
    telemetryLogs,
    tickets,
    tab3SubView,
    setTab3SubView,
    setActiveTab,
    setStudioShellActive,
    refreshActiveEpisode,
    refreshProjectEpisodes,
    setBusy,
    setError,
    openProject,
  } = useStudioStore();

  const [dryRunText, setDryRunText] = useState<string | null>(null);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [inlinePromptEdits, setInlinePromptEdits] = useState<Record<string, string>>({});
  const [modelOptions, setModelOptions] = useState(FALLBACK_VIDEO_MODELS);
  const [model, setModel] = useState("seedance_2.5");
  const [resolution, setResolution] = useState("720P");
  const [targetTakes, setTargetTakes] = useState(1);
  const [creditCeiling, setCreditCeiling] = useState(500);
  const [canvasVerify, setCanvasVerify] = useState<Awaited<ReturnType<typeof studioApi.verifyCanvas>> | null>(null);
  const [dreaminaCanvases, setDreaminaCanvases] = useState<
    Array<{ projectId: string; name: string; webUrl: string; updatedAt?: number }>
  >([]);
  const [selectedCanvasId, setSelectedCanvasId] = useState<string>("__CREATE_BATCH__");
  const [verifyingCanvas, setVerifyingCanvas] = useState(false);
  const [stageAllRun, setStageAllRun] = useState<ProjectStageAllState | null>(null);
  const [stageAllPanelDismissed, setStageAllPanelDismissed] = useState(false);
  const [auditReport, setAuditReport] = useState<ProjectCanvasAuditReport | null>(null);

  function loadDreaminaCanvases() {
    studioApi
      .listDreaminaCanvases()
      .then((res) => {
        if (Array.isArray(res?.items)) {
          setDreaminaCanvases(res.items);
        }
      })
      .catch(() => {});
  }

  useEffect(() => {
    loadDreaminaCanvases();
    studioApi
      .getDreaminaModels(false)
      .then((res) => {
        const rawItems = res?.data?.items;
        if (!Array.isArray(rawItems) || rawItems.length === 0) return;
        const map = new Map<string, string>();
        for (const f of FALLBACK_VIDEO_MODELS) map.set(f.model, f.displayName);
        for (const item of rawItems) {
          if (item?.model) {
            map.set(item.model, item.displayName || item.model);
          }
        }
        const sorted = [...map.entries()]
          .map(([m, dn]) => ({ model: m, displayName: dn }))
          .sort((a, b) => {
            const aSeed = a.model.startsWith("seedance") ? 0 : 1;
            const bSeed = b.model.startsWith("seedance") ? 0 : 1;
            if (aSeed !== bSeed) return aSeed - bSeed;
            return a.model.localeCompare(b.model);
          });
        setModelOptions(sorted);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!episodeDetail) return;
    const { project, groups } = episodeDetail;
    const firstGroup = groups[0];
    setModel(firstGroup?.model || project.default_model || "seedance_2.5");
    setResolution(firstGroup?.resolution || project.resolution || "720P");
    setTargetTakes(firstGroup?.target_takes || project.default_takes_per_group || 1);
    setCreditCeiling(project.credit_ceiling_per_take || 300);
  }, [
    episodeDetail?.episode.ep_uid,
    episodeDetail?.project.default_model,
    episodeDetail?.project.resolution,
    episodeDetail?.project.default_takes_per_group,
    episodeDetail?.project.credit_ceiling_per_take,
  ]);

  useEffect(() => {
    const epUid = episodeDetail?.episode.ep_uid;
    if (!epUid) {
      setCanvasVerify(null);
      return;
    }
    let cancelled = false;
    setVerifyingCanvas(true);
    studioApi
      .verifyCanvas(epUid)
      .then((v) => {
        if (!cancelled) {
          setCanvasVerify(v);
          void refreshActiveEpisode();
        }
      })
      .catch(() => {
        if (!cancelled) setCanvasVerify(null);
      })
      .finally(() => {
        if (!cancelled) setVerifyingCanvas(false);
      });
    return () => {
      cancelled = true;
    };
  }, [episodeDetail?.episode.ep_uid]);

  useEffect(() => {
    setSelectedCanvasId(canvasVerify?.canvasId || episodeDetail?.episode.dreamina_canvas_id || "__CREATE_BATCH__");
  }, [canvasVerify?.canvasId, episodeDetail?.episode.dreamina_canvas_id]);

  useEffect(() => {
    const projectCode = episodeDetail?.project.project_code;
    setAuditReport(null);
    if (!projectCode) {
      setStageAllRun(null);
      return;
    }
    let cancelled = false;
    studioApi
      .getStageAllBatchesStatus(projectCode)
      .then((res) => {
        if (!cancelled) {
          setStageAllRun(res.run || null);
        }
      })
      .catch(() => {});

    const unsub = subscribeStudioEvents((type, payload) => {
      if (type !== "draw:batch-all-progress" || !payload || typeof payload !== "object") return;
      const next = payload as ProjectStageAllState;
      if (next.projectCode === projectCode) {
        setStageAllRun(next);
        setStageAllPanelDismissed(false);
        if (next.status !== "RUNNING") {
          void runVerifyCanvas();
          loadDreaminaCanvases();
          void refreshProjectEpisodes();
        }
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [episodeDetail?.project.project_code]);

  useEffect(() => {
    const projectCode = episodeDetail?.project.project_code;
    if (!projectCode || stageAllRun?.status !== "RUNNING") return;
    const timer = setInterval(() => {
      studioApi
        .getStageAllBatchesStatus(projectCode)
        .then((res) => {
          if (res.run) {
            setStageAllRun(res.run);
            if (res.run.status !== "RUNNING") {
              void runVerifyCanvas();
              loadDreaminaCanvases();
              void refreshProjectEpisodes();
            }
          }
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [episodeDetail?.project.project_code, stageAllRun?.status]);

  if (!episodeDetail) {
    return <div style={{ padding: 36, color: "#9AA7BD" }}>请先选择一集。</div>;
  }

  const { episode, project, assets, groups, takes } = episodeDetail;
  const safeEpNum = Math.max(1, episode.episode_num || 1);
  const maxEpNum =
    projectEpisodes.length > 0 ? Math.max(...projectEpisodes.map((e) => e.episode_num || 1)) : safeEpNum;
  const batchStart = Math.floor((safeEpNum - 1) / 10) * 10 + 1;
  const batchEnd = Math.min(batchStart + 9, Math.max(safeEpNum, maxEpNum));
  const fallbackBatchLabel = batchStart === batchEnd ? `EP${batchStart}` : `EP${batchStart}-${batchEnd}`;
  const batchLabel = canvasVerify?.batchLabel || fallbackBatchLabel;
  const expectedCanvasName = canvasVerify?.canvasName || `${project.project_name}${batchLabel}`;
  const boundCanvasInfo = dreaminaCanvases.find((c) => c.projectId === (canvasVerify?.canvasId || episode.dreamina_canvas_id));
  const assetUrlMap = new Map(assets.map((a) => [a.tag_name, a.abs_path]));
  const takesByGroup = new Map<string, StudioVideoTake[]>();
  for (const t of takes) {
    const arr = takesByGroup.get(t.group_uid) || [];
    arr.push(t);
    takesByGroup.set(t.group_uid, arr);
  }

  const remoteNodeById = new Map((canvasVerify?.remoteNodes || []).map((n) => [n.nodeId, n]));
  const readyGroupSet = new Set(canvasVerify?.readyGroupUids || []);
  const readyCount = groups.filter((g) => g.status === "SYNCED" || readyGroupSet.has(g.group_uid)).length;
  const batchDrawReady = Boolean(canvasVerify?.allReady && groups.length > 0);

  async function runVerifyCanvas() {
    setVerifyingCanvas(true);
    try {
      const v = await studioApi.verifyCanvas(episode.ep_uid);
      setCanvasVerify(v);
      await refreshActiveEpisode();
      return v;
    } finally {
      setVerifyingCanvas(false);
    }
  }

  async function runBusy<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      setError(null);
      setBusy(label);
      const res = await fn();
      await refreshActiveEpisode();
      return res;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  async function handleBuildAndGoTimeline() {
    const res = await runBusy("正在自动装轨（V1主轨 + V2备选 + T1文字轨）...", () =>
      studioApi.buildTimeline(episode.ep_uid),
    );
    if (!res) return;
    setStudioShellActive(true);
    setActiveTab(4);
    try {
      const { openProjectPath } = await import("../../store/projectActions");
      await openProjectPath(res.bundlePath);
      setAppView("editor");
      pushToast(`已自动装轨 ${res.clips} 个片段（${res.totalSec}s）`);
    } catch (e) {
      setError(`工程已生成 (${res.bundlePath})，打开编辑器失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
      {/* Header */}
      <div style={{ padding: "14px 20px 10px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
            {episode.episode_id} 即梦官方 CLI 抽卡实时监控台
          </h2>
          <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 3 }}>
            基于 dreamina-canvas CLI 幂等提交（防重复扣积分）｜ 关联剧本：第{String(episode.episode_num).padStart(2, "0")}集_剧本.md
          </div>
        </div>

        <div
          style={{
            display: "inline-flex",
            background: "rgba(15, 23, 42, 0.78)",
            border: "1px solid rgba(148, 163, 184, 0.2)",
            borderRadius: 8,
            padding: 3,
            gap: 3,
          }}
        >
          <button
            type="button"
            className={`ot-btn${tab3SubView === "monitor" ? " ot-btn-primary" : ""}`}
            style={{ height: 28, padding: "0 12px", fontSize: 12, borderRadius: 6 }}
            onClick={() => setTab3SubView("monitor")}
          >
            常规抽卡监控
          </button>
          <button
            type="button"
            className={`ot-btn${tab3SubView === "rework" ? " ot-btn-amber" : ""}`}
            style={{ height: 28, padding: "0 12px", fontSize: 12, borderRadius: 6 }}
            onClick={() => setTab3SubView("rework")}
          >
            <ReworkWrenchIcon size={12} /> 返修重抽队列 (
            {tickets.filter((t) => t.ep_uid === episode.ep_uid && t.status === "OPEN").length})
          </button>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span
            className="ot-pill"
            style={{
              cursor: "default",
              borderColor: batchDrawReady ? "rgba(16,185,129,0.5)" : "rgba(245,158,11,0.45)",
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: batchDrawReady ? "#10B981" : "#F59E0B" }} />
            <span style={{ color: batchDrawReady ? "#6EE7B7" : "#FCD34D" }}>
              {dreaminaStatus?.ok ? "即梦在线" : "待授权"} ｜{" "}
              {verifyingCanvas
                ? "核验画布中..."
                : `画布核验：${readyCount}/${groups.length} 组就绪`}
            </span>
          </span>

          {canvasVerify?.webUrl && (
            <a
              href={canvasVerify.webUrl}
              target="_blank"
              rel="noreferrer"
              className="ot-btn"
              style={{ textDecoration: "none" }}
              title="在浏览器中打开即梦画布查看画面节点"
            >
              打开即梦画布
            </a>
          )}

          <button
            type="button"
            className="ot-btn"
            disabled={verifyingCanvas}
            onClick={() => void runBusy("正在向即梦服务端核验画布节点...", () => runVerifyCanvas())}
          >
            <RefreshCw size={12} /> 核验画布节点
          </button>

          <button
            type="button"
            className="ot-btn"
            onClick={async () => {
              const res = await runBusy("运行 Dry-Run 本地参数验证...", () =>
                studioApi.startDraw(episode.ep_uid, { dryRun: true }),
              );
              if (res) setDryRunText(JSON.stringify(res.results, null, 2));
            }}
          >
            Dry-Run 模拟检查
          </button>

          <button
            type="button"
            className="ot-btn"
            onClick={() =>
              void runBusy("正在搭建即梦画布节点并向服务端核验（不扣积分）...", async () => {
                await studioApi.startDraw(episode.ep_uid, { dryRun: false, stageOnly: true });
                await runVerifyCanvas();
              })
            }
            title="先上传参考图并在即梦画布创建所有节点，核验确认画布上存在节点后才解锁抽卡"
          >
            <Layers size={13} color="#60A5FA" /> ① 搭建画布（不扣费）
          </button>

          <button
            type="button"
            className="ot-btn ot-btn-primary"
            disabled={!batchDrawReady}
            title={
              batchDrawReady
                ? "本集全部节点已核验存在，点击批量启动输出"
                : "需先点击【① 搭建画布（不扣费）】并核验全集节点就绪后才可批量抽卡"
            }
            onClick={() =>
              void runBusy("正在复用已核验画布节点并批量启动输出...", async () => {
                await studioApi.startDraw(episode.ep_uid, { dryRun: false, stageOnly: false });
                await runVerifyCanvas();
              })
            }
          >
            <Play size={13} /> ② 确认无误 · 批量启动输出
          </button>
        </div>
      </div>

      {tab3SubView === "rework" ? (
        <ReworkQueuePanel
          runBusy={runBusy}
          runVerifyCanvas={runVerifyCanvas}
          onGoTimeline={handleBuildAndGoTimeline}
        />
      ) : (
        <>
          {/* Model, Batch Canvas & Parameter Settings Bar */}
      <div style={{ padding: "0 20px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
        <div
          className="ot-panel"
          style={{
            padding: "7px 12px",
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            fontSize: 12,
          }}
        >
          <span style={{ fontWeight: 700, color: "#6EE7B7", display: "inline-flex", alignItems: "center", gap: 5 }}>
            <Layers size={13} /> 10集共享画布 ({batchLabel})
          </span>

          <span style={{ color: "#CBD5E1" }}>
            批次画布：<strong style={{ color: "#E2E8F0" }}>{boundCanvasInfo?.name || expectedCanvasName}</strong>
            {" · "}资产图节点 <strong style={{ color: "#93C5FD" }}>{canvasVerify?.assetNodeCount ?? 0}</strong>
            {" / "}站位图 <strong style={{ color: "#FCD34D" }}>{canvasVerify?.stagingNodeCount ?? 0}</strong>
            {" / "}视频节点 <strong style={{ color: "#93C5FD" }}>{canvasVerify?.videoNodeCount ?? 0}</strong>
          </span>

          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
            <select
              className="ot-input"
              style={{ height: 28, minWidth: 230, maxWidth: 340 }}
              value={selectedCanvasId}
              onChange={(e) => setSelectedCanvasId(e.target.value)}
            >
              <option value="__CREATE_BATCH__">+ 新建批次画布 ({expectedCanvasName})</option>
              {dreaminaCanvases.map((c) => (
                <option key={c.projectId} value={c.projectId}>
                  {c.name} ({c.projectId.slice(0, 8)})
                </option>
              ))}
              {selectedCanvasId !== "__CREATE_BATCH__" &&
                !dreaminaCanvases.some((c) => c.projectId === selectedCanvasId) && (
                  <option value={selectedCanvasId}>当前绑定 ({selectedCanvasId.slice(0, 8)})</option>
                )}
            </select>

            <button
              type="button"
              className="ot-btn"
              style={{ height: 28 }}
              disabled={verifyingCanvas}
              onClick={() =>
                void runBusy(`正在为 ${batchLabel}（第${batchStart}-${batchEnd}集）绑定画布并核验节点...`, async () => {
                  const v = await studioApi.bindEpisodeCanvas(episode.ep_uid, selectedCanvasId);
                  setCanvasVerify(v);
                  loadDreaminaCanvases();
                  pushToast(`已为 ${batchLabel} 绑定画布（${v.canvasId?.slice(0, 8)}），资产节点 ${v.assetNodeCount} / 视频节点 ${v.videoNodeCount}`);
                })
              }
            >
              绑定此批次画布
            </button>

            <button
              type="button"
              className="ot-btn ot-btn-primary"
              style={{ height: 28 }}
              disabled={verifyingCanvas}
              title={`一次自动修复、预传共享资产并搭建第${batchStart}-${batchEnd}集全部节点到画布，不消耗视频积分`}
              onClick={() =>
                void runBusy(`正在一次自动修复并搭建 ${batchLabel}（第${batchStart}-${batchEnd}集）共享画布节点（不扣费）...`, async () => {
                  const res = await studioApi.stageBatchCanvas(episode.ep_uid, {
                    autoRepair: true,
                    autoLock: true,
                  });
                  await runVerifyCanvas();
                  loadDreaminaCanvases();
                  pushToast(
                    `已完成 ${res.batchLabel} 批量建布：新传资产 ${res.totalAssetsPreStaged}，搭建单元 ${res.totalGroupsStaged}，自愈 ${res.totalAutoRepaired}${
                      res.totalFailed > 0 ? `，待处理 ${res.totalFailed}` : ""
                    }（画布资产 ${res.assetNodeCount} / 视频 ${res.videoNodeCount}）`,
                  );
                })
              }
            >
              <Layers size={12} /> ① 一键搭建本批10集画布 ({batchLabel} · 不扣费)
            </button>

            <button
              type="button"
              className="ot-btn"
              style={{
                height: 28,
                borderColor: "rgba(96,165,250,0.45)",
                color: "#93C5FD",
              }}
              disabled={verifyingCanvas || stageAllRun?.status === "RUNNING"}
              title="按每10集一组自动创建全剧画布（末尾不足10集按实际集数命名），自动修复+搭建全集节点，不消耗视频积分"
              onClick={() =>
                void runBusy(`正在启动 ${project.project_name} 全集批量建布任务（10集/组 · 不扣费）...`, async () => {
                  const res = await studioApi.stageAllProjectBatches(project.project_code, {
                    autoRepair: true,
                    autoLock: true,
                  });
                  setStageAllRun(res.run);
                  setStageAllPanelDismissed(false);
                  pushToast(`已启动全集批量建布（共 ${res.run.totalBatches} 批画布，0 视频积分）`);
                })
              }
            >
              <Sparkles size={12} />{" "}
              {stageAllRun?.status === "RUNNING"
                ? `全集建布中 (${stageAllRun.completedBatches}/${stageAllRun.totalBatches})`
                : "一键建全集画布 (10集/组 · 不扣费)"}
            </button>

            <button
              type="button"
              className="ot-btn"
              style={{
                height: 28,
                borderColor: "rgba(245,158,11,0.45)",
                color: "#FCD34D",
              }}
              disabled={verifyingCanvas}
              title="向即梦服务端自检全部批次画布是否存在，并核查资产图、分集标题、站位图与视频节点是否齐全（0 积分）"
              onClick={() =>
                void runBusy("正在向即梦服务端执行全剧画布自检（检测被删画布与缺失节点）...", async () => {
                  const res = await studioApi.auditProjectCanvases(project.project_code, {
                    autoCleanDeleted: true,
                  });
                  setAuditReport(res.report);
                  await runVerifyCanvas();
                  loadDreaminaCanvases();
                  await refreshProjectEpisodes();
                  const s = res.report.summary;
                  pushToast(
                    `画布自检完成：完整 ${s.healthyBatches} 批，已删画布 ${s.deletedBatches} 批，未建画布 ${s.missingCanvasBatches} 批，节点缺失 ${s.incompleteBatches} 批`,
                  );
                })
              }
            >
              <Check size={12} /> 画布自检
            </button>
          </div>
        </div>

        {auditReport && (
          <div
            className="ot-panel"
            style={{
              padding: "9px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              borderColor:
                auditReport.summary.deletedBatches +
                  auditReport.summary.missingCanvasBatches +
                  auditReport.summary.incompleteBatches >
                0
                  ? "rgba(245,158,11,0.5)"
                  : "rgba(16,185,129,0.45)",
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <StatusBadge
                  status={
                    auditReport.summary.deletedBatches +
                      auditReport.summary.missingCanvasBatches +
                      auditReport.summary.incompleteBatches >
                    0
                      ? "AWAITING_APPROVAL"
                      : "SYNCED"
                  }
                  text={
                    auditReport.summary.deletedBatches +
                      auditReport.summary.missingCanvasBatches +
                      auditReport.summary.incompleteBatches >
                    0
                      ? "画布自检发现缺失"
                      : "全剧画布完整"
                  }
                />
                <strong style={{ color: "#E2E8F0" }}>
                  完整 {auditReport.summary.healthyBatches} 批 · 画布已删 {auditReport.summary.deletedBatches} 批 · 未建画布{" "}
                  {auditReport.summary.missingCanvasBatches} 批 · 节点缺失 {auditReport.summary.incompleteBatches} 批
                </strong>
                <span style={{ color: "#9AA7BD" }}>
                  缺资产 {auditReport.summary.totalMissingAssets} / 缺标题 {auditReport.summary.totalMissingHeaders} / 缺站位图{" "}
                  {auditReport.summary.totalMissingStaging} / 缺视频 {auditReport.summary.totalMissingVideos}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {auditReport.summary.deletedBatches +
                  auditReport.summary.missingCanvasBatches +
                  auditReport.summary.incompleteBatches >
                  0 && (
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    style={{ height: 24, fontSize: 11 }}
                    disabled={stageAllRun?.status === "RUNNING"}
                    onClick={() =>
                      void runBusy("正在一键补齐全部缺失画布与节点（不扣视频积分）...", async () => {
                        const res = await studioApi.stageAllProjectBatches(project.project_code, {
                          autoRepair: true,
                          autoLock: true,
                        });
                        setStageAllRun(res.run);
                        setStageAllPanelDismissed(false);
                        pushToast("已启动一键补齐全部缺失画布任务（0 视频积分）");
                      })
                    }
                  >
                    <Layers size={11} /> 一键补齐全部缺失（不扣费）
                  </button>
                )}
                <button
                  type="button"
                  className="ot-btn"
                  style={{ height: 24, fontSize: 11 }}
                  onClick={() => setAuditReport(null)}
                >
                  关闭
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(265px, 1fr))", gap: 6 }}>
              {auditReport.batches.map((b) => {
                const isOk = b.status === "HEALTHY";
                const isDeleted = b.status === "DELETED_CANVAS";
                const isNoPrompts = b.status === "NO_PROMPTS";
                const bg = isOk
                  ? "rgba(16,185,129,0.10)"
                  : isDeleted
                    ? "rgba(239,68,68,0.12)"
                    : isNoPrompts
                      ? "#10141D"
                      : "rgba(245,158,11,0.10)";
                const border = isOk
                  ? "rgba(16,185,129,0.35)"
                  : isDeleted
                    ? "rgba(239,68,68,0.45)"
                    : isNoPrompts
                      ? "#232C3D"
                      : "rgba(245,158,11,0.4)";
                const statusLabel =
                  b.status === "HEALTHY"
                    ? "完整就绪"
                    : b.status === "DELETED_CANVAS"
                      ? "画布已删(已自动解绑)"
                      : b.status === "MISSING_CANVAS"
                        ? "未建画布"
                        : b.status === "INCOMPLETE"
                          ? "节点缺失"
                          : "无提示词";
                const missingParts: string[] = [];
                if (b.missingAssetNames.length > 0) missingParts.push(`缺资产: ${b.missingAssetNames.slice(0, 2).join(", ")}`);
                if (b.missingStagingTitles.length > 0) missingParts.push(`缺站位图: ${b.missingStagingTitles.slice(0, 2).join(", ")}`);
                if (b.missingVideoTitles.length > 0) missingParts.push(`缺视频: ${b.missingVideoTitles.slice(0, 2).join(", ")}`);
                if (b.missingHeaderTitles.length > 0) missingParts.push(`缺标题: ${b.missingHeaderTitles.slice(0, 2).join(", ")}`);

                return (
                  <div
                    key={b.batchLabel}
                    style={{
                      background: bg,
                      border: `1px solid ${border}`,
                      borderRadius: 6,
                      padding: "6px 8px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ fontWeight: 700, fontSize: 11.5, color: "#E2E8F0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {b.canvasName}
                      </span>
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: isOk ? "#6EE7B7" : isDeleted ? "#FCA5A5" : "#FCD34D", flexShrink: 0 }}>
                        {statusLabel}
                      </span>
                    </div>
                    <div style={{ fontSize: 10.5, color: "#CBD5E1" }}>
                      资产 {b.assetsPresent}/{b.assetsExpected} · 标题 {b.headersPresent}/{b.headersExpected} · 站位图{" "}
                      {b.stagingPresent}/{b.stagingExpected} · 视频 {b.videosPresent}/{b.videosExpected}
                    </div>
                    {missingParts.length > 0 && (
                      <div style={{ fontSize: 10, color: "#FCA5A5", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {missingParts.slice(0, 2).join(" | ")}
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, marginTop: 2 }}>
                      {b.webUrl ? (
                        <a href={b.webUrl} target="_blank" rel="noreferrer" style={{ fontSize: 10.5, color: "#60A5FA", textDecoration: "none" }}>
                          打开画布
                        </a>
                      ) : (
                        <span style={{ fontSize: 10, color: "#647188" }}>暂无远端画布</span>
                      )}
                      {b.status !== "HEALTHY" && b.status !== "NO_PROMPTS" && (
                        <button
                          type="button"
                          className="ot-btn"
                          style={{ height: 22, fontSize: 10.5, padding: "0 8px" }}
                          onClick={() =>
                            void runBusy(`正在为 ${b.canvasName} 补建缺失画布与节点（不扣费）...`, async () => {
                              await studioApi.stageBatchCanvas(b.firstEpUid, {
                                autoRepair: true,
                                autoLock: true,
                              });
                              const fresh = await studioApi.auditProjectCanvases(project.project_code, {
                                autoCleanDeleted: true,
                              });
                              setAuditReport(fresh.report);
                              await runVerifyCanvas();
                              loadDreaminaCanvases();
                              pushToast(`${b.canvasName} 已补建并重新核验`);
                            })
                          }
                        >
                          补建此批（不扣费）
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {stageAllRun && (!stageAllPanelDismissed || stageAllRun.status === "RUNNING") && (
          <div
            className="ot-panel"
            style={{
              padding: "9px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              borderColor:
                stageAllRun.status === "RUNNING"
                  ? "rgba(59,130,246,0.45)"
                  : stageAllRun.status === "SUCCEEDED"
                    ? "rgba(16,185,129,0.45)"
                    : "rgba(245,158,11,0.45)",
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <StatusBadge status={stageAllRun.status === "RUNNING" ? "RUNNING" : stageAllRun.status === "SUCCEEDED" ? "SYNCED" : "AWAITING_APPROVAL"} text={stageAllRun.status === "RUNNING" ? "全集建布中" : stageAllRun.status === "SUCCEEDED" ? "全集建布完成" : stageAllRun.status === "CANCELLED" ? "已取消" : "部分待处理"} />
                <strong style={{ color: "#E2E8F0" }}>
                  已完成 {stageAllRun.completedBatches}/{stageAllRun.totalBatches} 批 · 搭建 {stageAllRun.totalGroupsStaged} 组 · 自愈 {stageAllRun.totalAutoRepaired} · 失败 {stageAllRun.totalFailed}
                </strong>
                <span style={{ color: "#9AA7BD" }}>{stageAllRun.currentMessage}</span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {stageAllRun.status === "RUNNING" ? (
                  <button
                    type="button"
                    className="ot-btn ot-btn-danger"
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() =>
                      void studioApi.cancelStageAllBatches(project.project_code).then((r) => setStageAllRun(r.run)).catch((e) => setError(String(e)))
                    }
                  >
                    取消任务
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ot-btn"
                    style={{ height: 24, fontSize: 11 }}
                    onClick={() => setStageAllPanelDismissed(true)}
                  >
                    关闭
                  </button>
                )}
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 6 }}>
              {stageAllRun.batches.map((b) => {
                const bg =
                  b.status === "SUCCEEDED"
                    ? "rgba(16,185,129,0.10)"
                    : b.status === "RUNNING"
                      ? "rgba(59,130,246,0.12)"
                      : b.status === "FAILED"
                        ? "rgba(239,68,68,0.12)"
                        : "#10141D";
                const border =
                  b.status === "SUCCEEDED"
                    ? "rgba(16,185,129,0.35)"
                    : b.status === "RUNNING"
                      ? "rgba(59,130,246,0.45)"
                      : b.status === "FAILED"
                        ? "rgba(239,68,68,0.4)"
                        : "#232C3D";
                return (
                  <div
                    key={b.batchLabel}
                    style={{
                      background: bg,
                      border: `1px solid ${border}`,
                      borderRadius: 6,
                      padding: "6px 8px",
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <span style={{ fontWeight: 700, fontSize: 11.5, color: "#E2E8F0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {b.canvasName}
                      </span>
                      {b.webUrl && (
                        <a
                          href={b.webUrl}
                          target="_blank"
                          rel="noreferrer"
                          style={{ fontSize: 10.5, color: "#60A5FA", textDecoration: "none", flexShrink: 0 }}
                        >
                          打开
                        </a>
                      )}
                    </div>
                    <div style={{ fontSize: 10.5, color: "#9AA7BD" }}>
                      {b.status === "SKIPPED"
                        ? "无分镜单元 (跳过)"
                        : b.status === "PENDING"
                          ? `等待中 (${b.episodesWithGroupsCount}/${b.episodeCount} 集有提示词)`
                          : b.status === "RUNNING"
                            ? "搭建资产与节点中..."
                            : b.totalGroups > 0
                              ? `${b.readyGroups}/${b.totalGroups} 组就绪 · 图 ${b.assetNodeCount}/视 ${b.videoNodeCount}`
                              : b.message || b.status}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div
          className="ot-panel"
          style={{
            padding: "8px 12px",
            display: "flex",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
            fontSize: 12,
          }}
        >
          <span style={{ fontWeight: 700, color: "#93C5FD", display: "inline-flex", alignItems: "center", gap: 5 }}>
            <Settings size={13} /> 抽卡模型与参数
          </span>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "#9AA7BD" }}>
            模型:
            <select
              className="ot-input"
              style={{ height: 28, minWidth: 165 }}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              {modelOptions.map((m) => (
                <option key={m.model} value={m.model}>
                  {m.displayName} ({m.model})
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "#9AA7BD" }}>
            清晰度:
            <select
              className="ot-input"
              style={{ height: 28 }}
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
            >
              <option value="480P">480P</option>
              <option value="720P">720P</option>
              <option value="1080P">1080P</option>
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "#9AA7BD" }}>
            每组卡数:
            <select
              className="ot-input"
              style={{ height: 28 }}
              value={targetTakes}
              onChange={(e) => setTargetTakes(Number(e.target.value))}
            >
              <option value={1}>1 卡</option>
              <option value={2}>2 卡</option>
              <option value={3}>3 卡</option>
              <option value={4}>4 卡</option>
            </select>
          </label>

          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "#9AA7BD" }}>
            单卡积分上限:
            <input
              type="number"
              min={50}
              max={5000}
              step={50}
              className="ot-input"
              style={{ width: 76, height: 28, fontFamily: "monospace" }}
              value={creditCeiling}
              onChange={(e) => setCreditCeiling(Math.max(50, Number(e.target.value) || 300))}
            />
          </label>

          <button
            type="button"
            className="ot-btn"
            style={{ height: 28, marginLeft: "auto" }}
            onClick={() =>
              void runBusy("应用抽卡参数并重新核验画布...", async () => {
                const res = await studioApi.updateEpisodeDrawSettings(episode.ep_uid, {
                  model,
                  resolution,
                  target_takes: targetTakes,
                  credit_ceiling_per_take: creditCeiling,
                });
                await runVerifyCanvas();
                pushToast(`已更新本集参数（${model} · ${resolution} · ${targetTakes}卡 · 上限 ${creditCeiling} 积分，同步 ${res.updatedGroupsCount} 组）`);
              })
            }
          >
            应用参数到本集
          </button>
        </div>
      </div>

      {dryRunText && (
        <div style={{ padding: "0 20px 10px" }}>
          <div className="ot-card is-running" style={{ padding: 10 }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4, fontSize: 12 }}>
              <span style={{ fontWeight: 700, color: "#60A5FA" }}>Dry-Run 参数校验输出（未消耗积分）</span>
              <button type="button" className="ot-btn" style={{ height: 22 }} onClick={() => setDryRunText(null)}>关闭</button>
            </div>
            <pre className="ot-studio-scroll ot-studio-selectable" style={{ margin: 0, maxHeight: 110, overflowY: "auto", fontSize: 11, color: "#CBD5E1" }}>
              {dryRunText}
            </pre>
          </div>
        </div>
      )}

      {/* 2-Column Monitoring Grid */}
      <div className="ot-studio-scroll" style={{ flex: 1, minHeight: 0, padding: "0 20px 12px", overflowY: "auto" }}>
        {groups.length === 0 ? (
          <div className="ot-panel" style={{ padding: 42, textAlign: "center", color: "#9AA7BD" }}>
            请先在【2. 分镜与提示词】生成并锁本放行抽卡单元。
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(430px, 1fr))", gap: 14, alignContent: "start" }}>
            {groups.map((g) => {
              const gTakes = takesByGroup.get(g.group_uid) || [];
              let bindings: GroupBinding[] = [];
              try {
                bindings = JSON.parse(g.bindings_json) as GroupBinding[];
              } catch {
                bindings = [];
              }

              const cardCls =
                g.status === "SYNCED"
                  ? "is-ready"
                  : g.status === "RUNNING"
                    ? "is-running"
                    : g.status === "BLOCKED"
                      ? "is-blocked"
                      : g.status === "AWAITING_APPROVAL" || g.status === "DIRTY"
                        ? "is-awaiting"
                        : "";

              const editedText = inlinePromptEdits[g.group_uid] ?? g.prompt_text;
              const verifiedTakes = gTakes.filter(
                (t) =>
                  t.take_num <= Math.max(1, g.target_takes || 1) &&
                  Boolean(t.dreamina_node_id && remoteNodeById.has(t.dreamina_node_id)),
              );
              const groupVerified = g.status === "SYNCED" || readyGroupSet.has(g.group_uid);
              const hasAnyCompleted = gTakes.some((t) => t.status === "COMPLETED");
              const stagingRemoteNode = (canvasVerify?.remoteNodes || []).find(
                (n) => n.type === "image" && n.title === `${episode.episode_id}_${g.gid}_站位图`,
              );

              return (
                <div key={g.group_uid} className={`ot-card ${cardCls}`} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {/* Card Top */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 14, fontWeight: 700 }}>{episode.episode_id}_{g.gid}</span>
                      <span style={{ fontSize: 11, padding: "1px 6px", borderRadius: 4, background: "#10141D", color: "#9AA7BD" }}>
                        {g.seconds}s
                      </span>
                      <span style={{ fontSize: 11, color: "#647188" }}>
                        {g.model} · {g.resolution}
                      </span>
                    </div>
                    <StatusBadge
                      status={g.status}
                      text={
                        g.status === "SYNCED"
                          ? "已落盘"
                          : g.status === "LOCKED"
                            ? g.human_locked === 1
                              ? groupVerified
                                ? "节点已核验"
                                : "待搭节点"
                              : "未锁本"
                            : undefined
                      }
                    />
                  </div>

                  {/* Verified Remote Canvas Node Status */}
                  <div
                    style={{
                      fontSize: 11,
                      padding: "6px 9px",
                      borderRadius: 6,
                      background: groupVerified ? "rgba(16,185,129,0.10)" : "rgba(245,158,11,0.10)",
                      border: `1px solid ${groupVerified ? "rgba(16,185,129,0.35)" : "rgba(245,158,11,0.35)"}`,
                      color: groupVerified ? "#6EE7B7" : "#FCD34D",
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                    }}
                  >
                    {g.status === "SYNCED" ? (
                      <span>✓ 本组已完成抽卡并落盘</span>
                    ) : groupVerified ? (
                      <>
                        <span>✓ 即梦画布节点已核验 ({verifiedTakes.length}/{Math.max(1, g.target_takes || 1)} 卡)：</span>
                        {verifiedTakes.map((vt) => {
                          const rn = remoteNodeById.get(vt.dreamina_node_id!);
                          return (
                            <span key={vt.take_uid} style={{ fontFamily: "monospace", fontSize: 10.5, color: "#CBD5E1" }}>
                              Take {vt.take_num}: {vt.dreamina_node_id} · {rn?.title || "-"} [{rn?.status || "unknown"}]
                            </span>
                          );
                        })}
                        {stagingRemoteNode && (
                          <span style={{ fontFamily: "monospace", fontSize: 10.5, color: "#FCD34D" }}>
                            含站位图 {stagingRemoteNode.nodeId} (
                            {stagingRemoteNode.status === "success" ? "已出图" : "空壳 · 抽视频时自动先出图"})
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <span>⚠ 尚未在即梦画布核验到节点（需先点【① 搭建本组节点】才可解锁抽卡）</span>
                        {stagingRemoteNode && (
                          <span style={{ fontFamily: "monospace", fontSize: 10.5, color: "#FCD34D" }}>
                            含站位图 {stagingRemoteNode.nodeId} (
                            {stagingRemoteNode.status === "success" ? "已出图" : "空壳 · 抽视频时自动先出图"})
                          </span>
                        )}
                      </>
                    )}
                  </div>

                  {/* Completed Takes Side-by-Side */}
                  {gTakes.length > 0 && (
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))", gap: 10 }}>
                      {gTakes.map((t) => (
                        <div
                          key={t.take_uid}
                          style={{
                            background: "#10141D",
                            border: `1px solid ${t.timeline_role === "MAIN_V1" ? "rgba(16,185,129,0.55)" : "#232C3D"}`,
                            borderRadius: 7,
                            padding: 7,
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: 4,
                                background: t.timeline_role === "MAIN_V1" ? "rgba(16,185,129,0.22)" : "#1E2636",
                                color: t.timeline_role === "MAIN_V1" ? "#34D399" : "#CBD5E1",
                                fontWeight: 700,
                              }}
                            >
                              Take {t.take_num} {t.timeline_role === "MAIN_V1" ? "(已选)" : ""}
                            </span>
                            <span style={{ color: "#9AA7BD" }}>
                              {t.actual_duration_sec ? `${t.actual_duration_sec.toFixed(1)}s` : t.status}
                            </span>
                          </div>

                          {t.abs_path && t.status === "COMPLETED" && (
                            <video
                              src={mediaStreamUrl(t.abs_path)}
                              controls
                              style={{ width: "100%", maxHeight: 150, borderRadius: 5, background: "#000" }}
                            />
                          )}

                          {t.status === "PENDING" && t.dreamina_node_id && (
                            <div
                              style={{
                                fontSize: 10.5,
                                color: "#34D399",
                                background: "rgba(16,185,129,0.12)",
                                padding: "4px 6px",
                                borderRadius: 4,
                              }}
                            >
                              ✓ 画布节点已搭建（{t.dreamina_node_id.slice(0, 12)}）· 待输出
                            </div>
                          )}

                          {t.status === "AWAITING_APPROVAL" && (
                            <button
                              type="button"
                              className="ot-btn ot-btn-amber"
                              onClick={() =>
                                void runBusy(`批准积分并续跑 ${t.take_uid}...`, () =>
                                  studioApi.approveTake(t.take_uid, Math.max(creditCeiling, g.credit_quote || 0)),
                                )
                              }
                            >
                              批准积分并续跑 {g.credit_quote ? `(${g.credit_quote})` : ""}
                            </button>
                          )}

                          {t.error_message && !(t.status === "PENDING" && t.dreamina_node_id) && (
                            <div style={{ fontSize: 10.5, color: t.status === "AWAITING_APPROVAL" ? "#FCD34D" : "#FCA5A5", lineHeight: 1.4, wordBreak: "break-word" }}>
                              {formatTakeError(t.error_message)}
                            </div>
                          )}

                          {t.status === "COMPLETED" && (
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ flex: 1, height: 24, fontSize: 10.5 }}
                                onClick={() =>
                                  void runBusy("更新推荐...", () =>
                                    studioApi.updateTake(t.take_uid, { is_recommended: t.is_recommended ? 0 : 1 }),
                                  )
                                }
                              >
                                <Star size={10} fill={t.is_recommended ? "#FBBF24" : "none"} color="#FBBF24" /> 推荐
                              </button>
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ flex: 1, height: 24, fontSize: 10.5 }}
                                onClick={() =>
                                  void runBusy("设为主用 V1...", () =>
                                    studioApi.updateTake(t.take_uid, { timeline_role: "MAIN_V1" }),
                                  )
                                }
                              >
                                <Check size={10} /> 主用
                              </button>
                              <button
                                type="button"
                                className="ot-btn"
                                style={{ width: "100%", height: 24, fontSize: 10.5, borderColor: "#06B6D4", color: "#67E8F9" }}
                                title="抽取当前成片末帧存为全局视频截帧资产（L3 派生资产），可用于下一镜续接首帧或原帧二创"
                                onClick={() =>
                                  void runBusy("截取成片关键帧并入库资产...", async () => {
                                    const harvested = await studioApi.harvestFrameFromTake(t.take_uid, {
                                      scope: "global",
                                      category: "video_frame",
                                    });
                                    await openProject(project.project_code, false);
                                    pushToast(
                                      `已截取 ${harvested.timecodeSec}s 帧存为资产：${harvested.asset.tag_name}`,
                                    );
                                  })
                                }
                              >
                                <Camera size={10} /> 截帧存资产
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Running Progress */}
                  {g.status === "RUNNING" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
                      <div style={{ color: "#34D399" }}>✓ 上传参考图并创建节点</div>
                      <div style={{ color: "#93C5FD" }}>⏳ 云端渲染等待中（已绑定幂等 submitId）</div>
                      <div style={{ height: 5, borderRadius: 99, background: "#0B0E14", overflow: "hidden" }}>
                        <div style={{ width: "65%", height: "100%", background: "linear-gradient(90deg, #2563EB, #60A5FA)" }} />
                      </div>
                    </div>
                  )}

                  {/* Blocked / Dirty Inline Recovery */}
                  {(g.status === "BLOCKED" || g.status === "DIRTY") && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {g.dirty_reason && (
                        <div style={{ fontSize: 11.5, color: g.status === "BLOCKED" ? "#FCA5A5" : "#FCD34D", background: g.status === "BLOCKED" ? "rgba(239,68,68,0.12)" : "rgba(245,158,11,0.12)", padding: "6px 8px", borderRadius: 6 }}>
                          {g.dirty_reason}
                        </div>
                      )}
                      <textarea
                        className="ot-input ot-studio-scroll"
                        style={{ height: 80, fontSize: 11, fontFamily: "monospace" }}
                        value={editedText}
                        onChange={(e) =>
                          setInlinePromptEdits({ ...inlinePromptEdits, [g.group_uid]: e.target.value })
                        }
                      />
                    </div>
                  )}

                  {/* Bound Asset Chips + Footer Actions */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: "auto" }}>
                    <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                      {bindings.slice(0, 4).map((b) => {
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
                              border: "1px solid #232C3D",
                              fontSize: 10.5,
                              color: "#9AA7BD",
                            }}
                          >
                            {abs && <img src={mediaStreamUrl(abs)} alt={b.tag} style={{ width: 12, height: 12, borderRadius: 2, objectFit: "cover" }} />}
                            {b.tag}
                          </span>
                        );
                      })}
                    </div>

                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {g.status === "BLOCKED" ? (
                        <>
                          <button
                            type="button"
                            className="ot-btn ot-btn-primary"
                            style={{ height: 26, fontSize: 11 }}
                            onClick={() =>
                              void runBusy(`正在自动诊断修复 ${g.gid} 并重建画布节点...`, async () => {
                                const rep = await studioApi.autoRepairGroup(g.group_uid);
                                if (!rep.repaired && rep.method === "llm_repair_failed") {
                                  throw new Error(`AI 自动修复未通过：${rep.error || "请检查提示词后重试"}`);
                                }
                                await studioApi.startDraw(episode.ep_uid, {
                                  groupUids: [g.group_uid],
                                  stageOnly: true,
                                });
                                await runVerifyCanvas();
                                pushToast(`${g.gid} 已自动修复并重新搭建节点 (${rep.method})`);
                              })
                            }
                          >
                            <Sparkles size={11} /> AI 自动修复并重搭
                          </button>
                          <button
                            type="button"
                            className="ot-btn ot-btn-danger"
                            style={{ height: 26, fontSize: 11 }}
                            onClick={() =>
                              void runBusy(`保存改词并重搭/重试 ${g.gid}...`, async () => {
                                if (editedText !== g.prompt_text) {
                                  await studioApi.updateGroup(g.group_uid, { prompt_text: editedText });
                                }
                                await studioApi.lockGroup(g.group_uid, true);
                                await studioApi.startDraw(episode.ep_uid, {
                                  groupUids: [g.group_uid],
                                  stageOnly: !groupVerified,
                                });
                                await runVerifyCanvas();
                              })
                            }
                          >
                            {groupVerified ? "仅重试此单元" : "保存并搭建节点"}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={`ot-btn${groupVerified ? "" : " ot-btn-primary"}`}
                            style={{ height: 26, fontSize: 11 }}
                            disabled={g.human_locked !== 1}
                            onClick={() =>
                              void runBusy(`正在搭建并核验 ${g.gid} 画布节点（不扣费）...`, async () => {
                                await studioApi.startDraw(episode.ep_uid, {
                                  groupUids: [g.group_uid],
                                  stageOnly: true,
                                });
                                await runVerifyCanvas();
                              })
                            }
                          >
                            <Layers size={11} /> ① 搭建本组节点
                          </button>
                          <button
                            type="button"
                            className={`ot-btn${groupVerified && g.status !== "SYNCED" ? " ot-btn-primary" : ""}`}
                            style={{ height: 26, fontSize: 11 }}
                            disabled={g.human_locked !== 1 || !groupVerified}
                            title={
                              groupVerified
                                ? "画布节点已核验，点击启动扣费抽卡"
                                : "请先点击【① 搭建本组节点】核验画面节点后再抽卡"
                            }
                            onClick={() =>
                              void runBusy(`抽卡 ${g.gid}...`, async () => {
                                await studioApi.startDraw(episode.ep_uid, { groupUids: [g.group_uid] });
                                await runVerifyCanvas();
                              })
                            }
                          >
                            <RefreshCw size={11} /> {hasAnyCompleted ? "重抽" : "② 启动抽卡"}
                          </button>
                          <button
                            type="button"
                            className="ot-btn"
                            style={{ height: 26, fontSize: 11 }}
                            disabled={g.human_locked !== 1 || !groupVerified}
                            onClick={() =>
                              void runBusy(`补抽 ${g.gid}...`, () => studioApi.drawExtraTake(g.group_uid))
                            }
                          >
                            <Plus size={11} /> 补抽 1 卡
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
          </div>
        </>
      )}

      {/* Bottom Telemetry Console + Enter Step 4 CTA */}
      <div
        style={{
          flexShrink: 0,
          background: "#0D1119",
          borderTop: "1px solid #232C3D",
          padding: "8px 20px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 16,
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, fontWeight: 700, color: "#9AA7BD", cursor: "pointer" }}
            onClick={() => setConsoleOpen((v) => !v)}
          >
            <Terminal size={12} color="#60A5FA" />
            <span>CLI 实时遥测流 (JSONL)</span>
            {consoleOpen ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </div>
          {consoleOpen && (
            <div
              className="ot-studio-scroll ot-studio-selectable"
              style={{
                marginTop: 4,
                maxHeight: 54,
                overflowY: "auto",
                fontFamily: "monospace",
                fontSize: 11,
                color: "#8F9BB0",
                lineHeight: 1.45,
              }}
            >
              {telemetryLogs.length === 0
                ? "等待即梦 CLI 任务遥测输出..."
                : telemetryLogs.slice(0, 6).map((l, i) => <div key={i}>{l}</div>)}
            </div>
          )}
        </div>

        <button
          type="button"
          className="ot-btn ot-btn-primary"
          style={{ height: 36, padding: "0 18px", flexShrink: 0 }}
          onClick={() => void handleBuildAndGoTimeline()}
        >
          <span>一键装轨进入粗剪时间线</span>
          <ArrowRight size={14} />
        </button>
      </div>
    </div>
  );
}
