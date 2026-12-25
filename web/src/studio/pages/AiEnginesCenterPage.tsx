import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Cloud,
  Cpu,
  Download,
  HardDrive,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  Trash2,
  Video,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { studioApi, subscribeStudioEvents } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type {
  AiEngineCostTier,
  AiEngineSafeItem,
  AiEngineType,
  EngineCenterOverview,
  EngineDeployJob,
  EngineDeployPreflight,
  EngineTestResult,
} from "../types";

const ENGINE_DOMAIN_META: Array<{
  type: AiEngineType;
  label: string;
  shortLabel: string;
  subtitle: string;
}> = [
  { type: "llm", label: "文本模型 (LLM)", shortLabel: "LLM 策划/提示词", subtitle: "剧本拆分、分镜编排与 Seedance 提示词生成" },
  { type: "vlm", label: "视觉反推 (VLM)", shortLabel: "VLM 看图拉片", subtitle: "参考视频三帧条图看图分析与运镜反推" },
  { type: "asr", label: "语音识别 (ASR)", shortLabel: "ASR 字幕提取", subtitle: "原片台词提取与镜头时间轴强对齐" },
  { type: "image", label: "图像生成 (IMAGE)", shortLabel: "生图与补齐", subtitle: "缺场景补图、定妆照二创与首帧站位图" },
  { type: "runtime", label: "运行时 (RUNTIME)", shortLabel: "视频与媒体引擎", subtitle: "即梦 CLI 生成与 FFmpeg 抽帧合片底层" },
];

type FilterMode = "split" | "local_only" | "cloud_only";

function formatMb(mb?: number | null): string {
  if (mb === null || mb === undefined) return "未知";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb} MB`;
}

function renderStatusBadge(e: AiEngineSafeItem) {
  if (e.is_active) {
    return (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "2px 8px",
          borderRadius: 999,
          fontSize: 11,
          fontWeight: 700,
          background: "rgba(16, 185, 129, 0.18)",
          border: "1px solid rgba(16, 185, 129, 0.45)",
          color: "#6EE7B7",
        }}
      >
        <CheckCircle2 size={10} /> 已激活
      </span>
    );
  }
  if (e.status === "ERROR") {
    return (
      <span className="ot-badge-err" style={{ fontSize: 11 }}>
        异常
      </span>
    );
  }
  if (e.detected_available) {
    return (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          padding: "2px 8px",
          borderRadius: 999,
          fontSize: 11,
          background: "rgba(59, 130, 246, 0.15)",
          border: "1px solid rgba(59, 130, 246, 0.4)",
          color: "#93C5FD",
        }}
      >
        {e.status === "ONLINE" ? "已测通" : "就绪"}
      </span>
    );
  }
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 8px",
        borderRadius: 999,
        fontSize: 11,
        background: "#131A26",
        border: "1px solid #263145",
        color: "#8C9AB0",
      }}
    >
      待配置
    </span>
  );
}

export function AiEnginesCenterPage() {
  const { activeProject, setStudioPage, refreshLlmProviders, refreshLocalAiTools, setError } = useStudioStore();

  const [overview, setOverview] = useState<EngineCenterOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [activeDomain, setActiveDomain] = useState<AiEngineType>("llm");
  const [filterMode, setFilterMode] = useState<FilterMode>("split");
  const [testingId, setTestingId] = useState<string | null>(null);
  const [activatingId, setActivatingId] = useState<string | null>(null);
  const [testFeedback, setTestFeedback] = useState<Record<string, EngineTestResult>>({});

  // Config edit modal
  const [editingEngine, setEditingEngine] = useState<AiEngineSafeItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editBaseUrl, setEditBaseUrl] = useState("");
  const [editModel, setEditModel] = useState("");
  const [editApiKey, setEditApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  // Add custom cloud modal
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [newEngineType, setNewEngineType] = useState<AiEngineType>("llm");
  const [newProtocol, setNewProtocol] = useState("openai-compatible");
  const [newName, setNewName] = useState("");
  const [newBaseUrl, setNewBaseUrl] = useState("https://api.deepseek.com/v1");
  const [newModel, setNewModel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [creatingCustom, setCreatingCustom] = useState(false);

  // Deploy preflight / live job modal
  const [deployEngine, setDeployEngine] = useState<AiEngineSafeItem | null>(null);
  const [deployMirror, setDeployMirror] = useState<"cn" | "official">("cn");
  const [preflight, setPreflight] = useState<EngineDeployPreflight | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [deployJob, setDeployJob] = useState<EngineDeployJob | null>(null);

  async function loadOverview(force = false) {
    if (force) setRefreshing(true);
    else if (!overview) setLoading(true);
    try {
      const data = await studioApi.getEnginesOverview(force);
      setOverview(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void loadOverview(false);
  }, []);

  useEffect(() => {
    const unsub = subscribeStudioEvents((type, payload) => {
      if (type === "engines:updated") {
        void loadOverview(false);
      } else if (type === "engine-deploy:updated") {
        const job = payload as EngineDeployJob | null;
        if (!job) return;
        setDeployJob((prev) => {
          if (!prev || prev.job_id === job.job_id || deployEngine?.id === job.engine_id) {
            return job;
          }
          return prev;
        });
        if (job.status === "SUCCEEDED") {
          void loadOverview(true);
        }
      }
    });
    return unsub;
  }, [deployEngine?.id]);

  const domainEngines = useMemo(() => {
    if (!overview) return [];
    return overview.engines.filter((e) => e.engine_type === activeDomain);
  }, [overview, activeDomain]);

  const localEngines = useMemo(() => domainEngines.filter((e) => e.is_local), [domainEngines]);
  const cloudEngines = useMemo(() => domainEngines.filter((e) => !e.is_local), [domainEngines]);

  async function handleTestEngine(engine: AiEngineSafeItem) {
    setTestingId(engine.id);
    try {
      const res = await studioApi.testAiEngine(engine.id);
      setTestFeedback((prev) => ({ ...prev, [engine.id]: res }));
      await loadOverview(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTestingId(null);
    }
  }

  async function handleActivate(engine: AiEngineSafeItem) {
    setActivatingId(engine.id);
    try {
      setError(null);
      await studioApi.activateAiEngine(engine.id);
      await Promise.all([loadOverview(false), refreshLlmProviders(), refreshLocalAiTools()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActivatingId(null);
    }
  }

  function openConfigModal(engine: AiEngineSafeItem) {
    setEditingEngine(engine);
    setEditName(engine.name);
    setEditBaseUrl(engine.base_url);
    setEditModel(engine.model_name);
    setEditApiKey("");
    setClearApiKey(false);
  }

  async function handleSaveConfig() {
    if (!editingEngine) return;
    setSavingConfig(true);
    try {
      setError(null);
      await studioApi.updateEngineConfig(editingEngine.id, {
        name: editName.trim() || undefined,
        base_url: editBaseUrl.trim(),
        model_name: editModel.trim(),
        api_key: editApiKey.trim() || undefined,
        clearApiKey,
      });
      setEditingEngine(null);
      await Promise.all([loadOverview(false), refreshLlmProviders()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleCreateCustom() {
    if (!newName.trim() || !newModel.trim()) {
      setError("请填写引擎名称与模型标识");
      return;
    }
    setCreatingCustom(true);
    try {
      setError(null);
      await studioApi.createCustomEngine({
        engine_type: newEngineType,
        name: newName.trim(),
        protocol: newProtocol,
        base_url: newBaseUrl.trim(),
        model_name: newModel.trim(),
        api_key: newApiKey.trim(),
        cost_tier: "paid" as AiEngineCostTier,
      });
      setAddModalOpen(false);
      setActiveDomain(newEngineType);
      setNewName("");
      setNewModel("");
      setNewApiKey("");
      await loadOverview(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreatingCustom(false);
    }
  }

  async function handleDeleteCustom(engine: AiEngineSafeItem) {
    try {
      setError(null);
      await studioApi.deleteCustomEngine(engine.id);
      await loadOverview(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function openDeployDrawer(engine: AiEngineSafeItem, mirror: "cn" | "official" = "cn") {
    setDeployEngine(engine);
    setDeployMirror(mirror);
    setDeployJob(null);
    setPreflightLoading(true);
    try {
      const pf = await studioApi.preflightEngineDeploy(engine.id, mirror);
      setPreflight(pf);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setDeployEngine(null);
    } finally {
      setPreflightLoading(false);
    }
  }

  async function handleStartDeploy() {
    if (!deployEngine) return;
    try {
      setError(null);
      const job = await studioApi.startEngineDeploy(deployEngine.id, { mirror: deployMirror });
      setDeployJob(job);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCancelDeploy() {
    if (!deployJob) return;
    try {
      const updated = await studioApi.cancelEngineDeployJob(deployJob.job_id);
      setDeployJob(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const hw = overview?.hardware;

  function renderEngineRow(e: AiEngineSafeItem) {
    const deployable = Boolean(e.extra_config?.deploy_id);
    const fb = testFeedback[e.id];

    return (
      <tr key={e.id} style={{ borderBottom: "1px solid var(--st-border)" }}>
        <td style={{ padding: "11px 12px", verticalAlign: "top", width: 92, whiteSpace: "nowrap" }}>
          {renderStatusBadge(e)}
        </td>
        <td style={{ padding: "11px 12px", verticalAlign: "top", minWidth: 210 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: "#F1F5F9" }}>{e.name}</span>
            {e.is_local ? (
              <span
                style={{
                  fontSize: 10.5,
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: "rgba(139, 92, 246, 0.14)",
                  color: "#DDD6FE",
                }}
              >
                {e.cost_tier === "free" ? "本地免费" : "本机订阅/工具"}
              </span>
            ) : (
              <span
                style={{
                  fontSize: 10.5,
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: "rgba(14, 165, 233, 0.12)",
                  color: "#7DD3FC",
                }}
              >
                云端 API
              </span>
            )}
          </div>
          {typeof e.extra_config?.description === "string" && (
            <div style={{ fontSize: 11.5, color: "#94A3B8", marginTop: 3, lineHeight: 1.45 }}>
              {e.extra_config.description}
            </div>
          )}
          {typeof e.extra_config?.pricing === "string" && (
            <div style={{ fontSize: 11, color: "#6EE7B7", marginTop: 2 }}>{e.extra_config.pricing}</div>
          )}
        </td>

        <td style={{ padding: "11px 12px", verticalAlign: "top", minWidth: 175, maxWidth: 240 }}>
          <div style={{ fontSize: 12, color: "#E2E8F0", fontFamily: "ui-monospace, monospace", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title={e.model_name || "-"}>
            {e.model_name || "-"}
          </div>
          <div style={{ fontSize: 10.5, color: "#64748B", marginTop: 2, overflowWrap: "anywhere", lineHeight: 1.35 }}>
            {e.protocol}
            {e.base_url ? ` · ${e.base_url}` : ""}
          </div>
        </td>

        <td style={{ padding: "11px 12px", verticalAlign: "top", width: 145, whiteSpace: "nowrap" }}>
          {e.is_local ? (
            <span
              style={{
                fontSize: 11,
                padding: "2px 7px",
                borderRadius: 5,
                background:
                  e.vram_fit === "fit"
                    ? "rgba(16,185,129,0.14)"
                    : e.vram_fit === "tight"
                      ? "rgba(245,158,11,0.16)"
                      : "rgba(239,68,68,0.14)",
                color:
                  e.vram_fit === "fit" ? "#6EE7B7" : e.vram_fit === "tight" ? "#FCD34D" : "#FCA5A5",
              }}
            >
              {e.extra_config?.vram_req_mb
                ? `需 ${formatMb(Number(e.extra_config.vram_req_mb))} · ${
                    e.vram_fit === "fit" ? "硬件适配" : e.vram_fit === "tight" ? "显存偏紧" : "显存不足"
                  }`
                : "轻量化 / 免显存"}
            </span>
          ) : (
            <span style={{ fontSize: 11, color: "#94A3B8" }}>云端算力 (免显存)</span>
          )}
        </td>

        <td style={{ padding: "11px 12px", verticalAlign: "top", minWidth: 190 }}>
          <div
            style={{
              fontSize: 11.5,
              color: fb ? (fb.ok ? "#6EE7B7" : "#FCA5A5") : e.detected_available ? "#CBD5E1" : "#FCD34D",
              lineHeight: 1.45,
            }}
          >
            {fb ? `${fb.ok ? "✓" : "✕"} ${fb.message} (${fb.latency_ms}ms)` : e.detected_reason}
          </div>
          {e.has_api_key && (
            <div style={{ fontSize: 10.5, color: "#6EE7B7", marginTop: 2 }}>密钥：{e.api_key_masked}</div>
          )}
        </td>

        <td style={{ padding: "11px 12px", verticalAlign: "top", textAlign: "right", whiteSpace: "nowrap" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "nowrap", justifyContent: "flex-end" }}>
            {deployable && (
              <button
                type="button"
                className="ot-btn ot-btn-subtle ot-btn-xs"
                onClick={() => void openDeployDrawer(e, "cn")}
              >
                <Download size={11} /> 一键部署
              </button>
            )}
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs"
              disabled={testingId === e.id}
              onClick={() => void handleTestEngine(e)}
            >
              <Activity size={11} /> {testingId === e.id ? "检测中..." : "测连通"}
            </button>
            <button
              type="button"
              className="ot-btn ot-btn-ghost ot-btn-xs"
              onClick={() => openConfigModal(e)}
            >
              {e.is_local ? <Settings2 size={11} /> : <KeyRound size={11} />} 配置
            </button>
            {!e.is_active && (
              <button
                type="button"
                className="ot-btn ot-btn-primary ot-btn-xs"
                disabled={activatingId === e.id}
                onClick={() => void handleActivate(e)}
              >
                <Zap size={11} /> {activatingId === e.id ? "切换中..." : "激活"}
              </button>
            )}
            {!e.is_builtin && !e.is_active && (
              <button
                type="button"
                className="ot-btn ot-btn-ghost ot-btn-xs"
                style={{ color: "#FCA5A5", padding: "0 5px" }}
                onClick={() => void handleDeleteCustom(e)}
                title="删除自定义引擎"
              >
                <Trash2 size={11} />
              </button>
            )}
          </div>
        </td>
      </tr>
    );
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column", background: "var(--st-bg)", color: "var(--st-text)" }}>
      {/* Unified Header */}
      <header className="ot-page-header">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <button
            type="button"
            className="ot-btn ot-btn-sm"
            onClick={() => setStudioPage(activeProject ? "workspace" : "hub")}
          >
            <ArrowLeft size={13} /> {activeProject ? "返回工作台" : "返回项目大厅"}
          </button>
          <div>
            <div className="ot-page-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Cpu size={17} color="#60A5FA" /> 魔光 AI 引擎中心
            </div>
            <div className="ot-page-sub">
              统一检测与管理本机 AI 工具（Codex / Claude / Antigravity / Ollama / Faster-Whisper / 即梦 CLI）与云端大模型 API
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {hw && (
            <div
              style={{
                padding: "5px 11px",
                borderRadius: 8,
                background: "var(--st-inset)",
                border: "1px solid var(--st-border)",
                fontSize: 11.5,
                color: "#CBD5E1",
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <HardDrive size={13} color="#60A5FA" />
              <span>
                {hw.gpu_name
                  ? `GPU: ${hw.gpu_name} · 显存 ${formatMb(hw.vram_total_mb)}`
                  : "未检测到 NVIDIA 独显"}
              </span>
              <span style={{ color: "#475569" }}>|</span>
              <span>内存 {formatMb(hw.ram_free_mb)} / {formatMb(hw.ram_total_mb)}</span>
              {hw.disk_free_mb !== null && (
                <>
                  <span style={{ color: "#475569" }}>|</span>
                  <span>磁盘剩余 {formatMb(hw.disk_free_mb)}</span>
                </>
              )}
            </div>
          )}

          <button
            type="button"
            className="ot-btn ot-btn-ghost ot-btn-sm"
            disabled={refreshing}
            onClick={() => void loadOverview(true)}
          >
            <RefreshCw size={12} /> {refreshing ? "正在探测..." : "重检本机能力"}
          </button>
          <button
            type="button"
            className="ot-btn ot-btn-primary ot-btn-sm"
            onClick={() => {
              setNewEngineType(activeDomain === "runtime" ? "llm" : activeDomain);
              setAddModalOpen(true);
            }}
          >
            <Plus size={13} /> 添加云端自定义模型
          </button>
        </div>
      </header>

      {/* Scrollable Body (ot-page-body prevents child vertical flex squashing) */}
      <div className="ot-page-body ot-studio-scroll">
        {hw?.recommended_vlm_note && (
          <div
            style={{
              padding: "9px 14px",
              borderRadius: 9,
              background: "rgba(37, 99, 235, 0.09)",
              border: "1px solid rgba(59, 130, 246, 0.25)",
              fontSize: 12,
              color: "#BFDBFE",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Wrench size={13} />
            <span>硬件适配建议：{hw.recommended_vlm_note}</span>
          </div>
        )}

        {/* 5 Capability Domain Summary Cards */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(195px, 1fr))", gap: 10 }}>
          {ENGINE_DOMAIN_META.map((dom) => {
            const activeItem = overview?.active_by_type?.[dom.type] || null;
            const counts = overview?.counts_by_type?.[dom.type] || { local: 0, cloud: 0, ready: 0 };
            const selected = activeDomain === dom.type;

            return (
              <button
                key={dom.type}
                type="button"
                className="ot-panel"
                onClick={() => setActiveDomain(dom.type)}
                style={{
                  textAlign: "left",
                  padding: "12px 13px",
                  borderColor: selected ? "rgba(59, 130, 246, 0.58)" : undefined,
                  background: selected ? "rgba(37, 99, 235, 0.12)" : undefined,
                  cursor: "pointer",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  color: "#F1F5F9",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: selected ? "#93C5FD" : "#CBD5E1" }}>
                    {dom.label}
                  </span>
                  <span
                    style={{
                      fontSize: 10.5,
                      padding: "1px 6px",
                      borderRadius: 4,
                      background: activeItem?.is_local ? "rgba(139,92,246,0.16)" : "rgba(14,165,233,0.14)",
                      color: activeItem?.is_local ? "#DDD6FE" : "#7DD3FC",
                    }}
                  >
                    {activeItem ? (activeItem.is_local ? "本机" : "云端") : "未选"}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 700,
                    color: activeItem?.detected_available ? "#6EE7B7" : "#FCD34D",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {activeItem?.name || "待选择激活"}
                </div>
                <div style={{ fontSize: 11, color: "#64748B" }}>
                  本地 {counts.local} / 云端 {counts.cloud} · 就绪 {counts.ready}
                </div>
              </button>
            );
          })}
        </div>

        {/* Filter Bar */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="ot-segmented">
            {[
              { id: "split" as FilterMode, label: "分组对比（推荐）" },
              { id: "local_only" as FilterMode, label: `仅本地与免费工具 (${localEngines.length})` },
              { id: "cloud_only" as FilterMode, label: `仅云端 API (${cloudEngines.length})` },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                className={`ot-segmented-item${filterMode === f.id ? " is-active" : ""}`}
                onClick={() => setFilterMode(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
          <div style={{ fontSize: 12, color: "#94A3B8" }}>
            {ENGINE_DOMAIN_META.find((d) => d.type === activeDomain)?.subtitle}
          </div>
        </div>

        {loading ? (
          <div className="ot-panel" style={{ padding: 36, textAlign: "center", color: "#94A3B8" }}>
            正在探测本机 AI CLI、Ollama 模型与显卡能力...
          </div>
        ) : (
          <>
            {/* Local & Free Section */}
            {filterMode !== "cloud_only" && (
              <div className="ot-panel" style={{ flexShrink: 0, overflow: "hidden" }}>
                <div
                  style={{
                    padding: "11px 14px",
                    borderBottom: "1px solid var(--st-border)",
                    background: "rgba(255,255,255,0.02)",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 700, color: "#DDD6FE" }}>
                    <Server size={14} color="#A855F7" />
                    本地模型与本机 CLI 工具（{localEngines.length}）
                  </div>
                  <span style={{ fontSize: 11.5, color: "#64748B" }}>
                    自动检测本机已安装工具，支持 ModelScope / hf-mirror 国内一键部署
                  </span>
                </div>
                {localEngines.length === 0 ? (
                  <div style={{ padding: 20, fontSize: 12, color: "#94A3B8" }}>该能力域暂无本地模型条目</div>
                ) : (
                  <div className="ot-studio-scroll" style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--st-inset)", borderBottom: "1px solid var(--st-border)", fontSize: 11.5, color: "#64748B", textAlign: "left" }}>
                          <th style={{ padding: "9px 12px" }}>状态</th>
                          <th style={{ padding: "9px 12px" }}>引擎名称</th>
                          <th style={{ padding: "9px 12px" }}>协议与模型名</th>
                          <th style={{ padding: "9px 12px" }}>显存/硬件适配</th>
                          <th style={{ padding: "9px 12px" }}>实时探测诊断</th>
                          <th style={{ padding: "9px 12px", textAlign: "right" }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>{localEngines.map(renderEngineRow)}</tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* Cloud API Section */}
            {filterMode !== "local_only" && (
              <div className="ot-panel" style={{ flexShrink: 0, overflow: "hidden" }}>
                <div
                  style={{
                    padding: "11px 14px",
                    borderBottom: "1px solid var(--st-border)",
                    background: "rgba(255,255,255,0.02)",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 700, color: "#7DD3FC" }}>
                    <Cloud size={14} color="#38BDF8" />
                    云端 API 引擎（{cloudEngines.length}）
                  </div>
                  <span style={{ fontSize: 11.5, color: "#64748B" }}>
                    支持任何 OpenAI / Anthropic / 方舟兼容接口，密钥本地脱敏存储
                  </span>
                </div>
                {cloudEngines.length === 0 ? (
                  <div style={{ padding: 20, fontSize: 12, color: "#94A3B8" }}>
                    该能力域暂无云端 API 引擎，可点击右上角「+ 添加云端自定义模型」接入
                  </div>
                ) : (
                  <div className="ot-studio-scroll" style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr style={{ background: "var(--st-inset)", borderBottom: "1px solid var(--st-border)", fontSize: 11.5, color: "#64748B", textAlign: "left" }}>
                          <th style={{ padding: "9px 12px" }}>状态</th>
                          <th style={{ padding: "9px 12px" }}>引擎名称</th>
                          <th style={{ padding: "9px 12px" }}>协议与端点/模型</th>
                          <th style={{ padding: "9px 12px" }}>算力方式</th>
                          <th style={{ padding: "9px 12px" }}>密钥与连通状态</th>
                          <th style={{ padding: "9px 12px", textAlign: "right" }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>{cloudEngines.map(renderEngineRow)}</tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Config Engine Modal */}
      {editingEngine && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 90,
            background: "rgba(5,8,13,0.78)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={() => setEditingEngine(null)}
        >
          <div
            className="ot-card"
            style={{ width: 520, maxWidth: "94vw", display: "flex", flexDirection: "column", gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>配置引擎：{editingEngine.name}</span>
              <button type="button" className="ot-btn" onClick={() => setEditingEngine(null)}>
                <X size={13} />
              </button>
            </div>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              显示名称
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} value={editName} onChange={(e) => setEditName(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              接口 Base URL（本地 CLI 可留空）
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} value={editBaseUrl} onChange={(e) => setEditBaseUrl(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              模型标识 (model_name)
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} value={editModel} onChange={(e) => setEditModel(e.target.value)} />
            </label>
            {!editingEngine.is_local && (
              <div>
                <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                  API Key（留空表示保留现有密钥{editingEngine.has_api_key ? ` ${editingEngine.api_key_masked}` : ""}）
                  <input
                    type="password"
                    className="ot-input"
                    style={{ width: "100%", marginTop: 4 }}
                    placeholder={editingEngine.has_api_key ? `已配置 ${editingEngine.api_key_masked}，输入新 Key 将覆盖` : "请输入 API Key"}
                    value={editApiKey}
                    onChange={(e) => {
                      setEditApiKey(e.target.value);
                      if (e.target.value) setClearApiKey(false);
                    }}
                  />
                </label>
                {editingEngine.has_api_key && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 6, fontSize: 11.5, color: "#FCA5A5", cursor: "pointer" }}>
                    <input type="checkbox" checked={clearApiKey} onChange={(e) => setClearApiKey(e.target.checked)} />
                    清除已保存的密钥
                  </label>
                )}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
              <button type="button" className="ot-btn" onClick={() => setEditingEngine(null)}>
                取消
              </button>
              <button type="button" className="ot-btn ot-btn-primary" disabled={savingConfig} onClick={() => void handleSaveConfig()}>
                {savingConfig ? "保存中..." : "保存配置"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Custom Cloud Modal */}
      {addModalOpen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 90,
            background: "rgba(5,8,13,0.78)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={() => setAddModalOpen(false)}
        >
          <div
            className="ot-card"
            style={{ width: 540, maxWidth: "94vw", display: "flex", flexDirection: "column", gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>添加自定义云端 AI 引擎</span>
              <button type="button" className="ot-btn" onClick={() => setAddModalOpen(false)}>
                <X size={13} />
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                能力域
                <select className="ot-input" style={{ width: "100%", marginTop: 4 }} value={newEngineType} onChange={(e) => setNewEngineType(e.target.value as AiEngineType)}>
                  <option value="llm">文本模型 (LLM)</option>
                  <option value="vlm">视觉反推 (VLM)</option>
                  <option value="asr">语音识别 (ASR)</option>
                  <option value="image">图像生成 (IMAGE)</option>
                </select>
              </label>
              <label style={{ fontSize: 12, color: "#CBD5E1" }}>
                接口协议
                <select className="ot-input" style={{ width: "100%", marginTop: 4 }} value={newProtocol} onChange={(e) => setNewProtocol(e.target.value)}>
                  <option value="openai-compatible">OpenAI Compatible (/chat/completions)</option>
                  <option value="anthropic">Anthropic (/v1/messages)</option>
                  <option value="ark-images">火山方舟 Images API</option>
                  <option value="openai-whisper">OpenAI Whisper Audio API</option>
                </select>
              </label>
            </div>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              自定义名称
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} placeholder="例如：硅基流动 Qwen3 / 公司中转网关" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              Base URL
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} placeholder="https://api.siliconflow.cn/v1" value={newBaseUrl} onChange={(e) => setNewBaseUrl(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              模型标识 (model_name)
              <input className="ot-input" style={{ width: "100%", marginTop: 4 }} placeholder="例如：Qwen/Qwen2.5-72B-Instruct" value={newModel} onChange={(e) => setNewModel(e.target.value)} />
            </label>
            <label style={{ fontSize: 12, color: "#CBD5E1" }}>
              API Key
              <input type="password" className="ot-input" style={{ width: "100%", marginTop: 4 }} placeholder="sk-..." value={newApiKey} onChange={(e) => setNewApiKey(e.target.value)} />
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="ot-btn" onClick={() => setAddModalOpen(false)}>
                取消
              </button>
              <button type="button" className="ot-btn ot-btn-primary" disabled={creatingCustom} onClick={() => void handleCreateCustom()}>
                <Layers size={12} /> {creatingCustom ? "创建中..." : "创建并保存"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* One-Click Mirror Deploy Modal */}
      {deployEngine && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 92,
            background: "rgba(5,8,13,0.82)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={() => {
            if (deployJob?.status !== "RUNNING") setDeployEngine(null);
          }}
        >
          <div
            className="ot-card"
            style={{ width: 640, maxWidth: "95vw", display: "flex", flexDirection: "column", gap: 12 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 700 }}>
                <Download size={15} color="#A855F7" /> 本地模型一键镜像部署：{deployEngine.name}
              </div>
              <button
                type="button"
                className="ot-btn"
                disabled={deployJob?.status === "RUNNING"}
                onClick={() => setDeployEngine(null)}
              >
                <X size={13} />
              </button>
            </div>

            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                className={`ot-btn${deployMirror === "cn" ? " ot-btn-primary" : ""}`}
                disabled={deployJob?.status === "RUNNING"}
                onClick={() => void openDeployDrawer(deployEngine, "cn")}
              >
                国内高速镜像（ModelScope / hf-mirror · 推荐）
              </button>
              <button
                type="button"
                className={`ot-btn${deployMirror === "official" ? " ot-btn-primary" : ""}`}
                disabled={deployJob?.status === "RUNNING"}
                onClick={() => void openDeployDrawer(deployEngine, "official")}
              >
                官方源（需通畅国际网络）
              </button>
            </div>

            {preflightLoading ? (
              <div style={{ padding: 16, fontSize: 12, color: "#9AA7BD" }}>正在检查磁盘与显卡资源...</div>
            ) : (
              preflight && (
                <div style={{ padding: 10, borderRadius: 7, background: "#0F1522", border: "1px solid #222B3B", display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
                  <div style={{ color: "#CBD5E1" }}>
                    预计占用空间：{formatMb(preflight.estimated_disk_mb)} · 推荐显存：{formatMb(preflight.recommended_vram_mb)} · 镜像：{preflight.mirror_url}
                  </div>
                  <div style={{ fontFamily: "ui-monospace, monospace", fontSize: 11, color: "#93C5FD", wordBreak: "break-all" }}>
                    {preflight.deploy_command}
                  </div>
                  {preflight.warnings.map((w, i) => (
                    <div key={i} style={{ color: "#FCD34D", fontSize: 11.5 }}>
                      ⚠ {w}
                    </div>
                  ))}
                  {preflight.blockers.map((b, i) => (
                    <div key={i} style={{ color: "#FCA5A5", fontSize: 11.5 }}>
                      ✕ 阻塞：{b}
                    </div>
                  ))}
                </div>
              )
            )}

            {deployJob && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                  <span style={{ color: deployJob.status === "SUCCEEDED" ? "#6EE7B7" : deployJob.status === "FAILED" ? "#FCA5A5" : "#93C5FD" }}>
                    {deployJob.stage_detail} ({deployJob.status})
                  </span>
                  <span>{deployJob.progress_pct}%</span>
                </div>
                <div style={{ height: 6, borderRadius: 999, background: "#182133", overflow: "hidden" }}>
                  <div
                    style={{
                      width: `${deployJob.progress_pct}%`,
                      height: "100%",
                      background: deployJob.status === "SUCCEEDED" ? "#10B981" : deployJob.status === "FAILED" ? "#EF4444" : "#3B82F6",
                      transition: "width 0.25s ease",
                    }}
                  />
                </div>
                <pre
                  className="ot-studio-scroll"
                  style={{
                    margin: 0,
                    padding: 10,
                    borderRadius: 7,
                    background: "#070B12",
                    border: "1px solid #1E2738",
                    color: "#9AA7BD",
                    fontSize: 11,
                    maxHeight: 190,
                    overflowY: "auto",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {deployJob.logs.join("\n") || "等待输出..."}
                </pre>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              {deployJob?.status === "RUNNING" ? (
                <button type="button" className="ot-btn ot-btn-danger" onClick={() => void handleCancelDeploy()}>
                  终止部署
                </button>
              ) : (
                <>
                  <button type="button" className="ot-btn" onClick={() => setDeployEngine(null)}>
                    关闭
                  </button>
                  <button
                    type="button"
                    className="ot-btn ot-btn-primary"
                    disabled={!preflight?.can_deploy || preflightLoading}
                    onClick={() => void handleStartDeploy()}
                  >
                    <Video size={12} style={{ display: "none" }} />
                    <Download size={12} /> {deployJob ? "重新执行部署" : "开始一键部署"}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
