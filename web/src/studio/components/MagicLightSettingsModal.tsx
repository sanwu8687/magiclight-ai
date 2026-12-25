import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  ExternalLink,
  Keyboard,
  Plug,
  RefreshCw,
  Save,
  Settings2,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { isTauri, openUpdateReleases } from "../../lib/api";
import { useSettingsStore } from "../../store/settingsStore";
import { useEditorUiStore, type SettingsPaneId } from "../../store/uiStore";
import { useUpdateStore } from "../../store/updateStore";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import { isWindowsTauri, WindowControls } from "./WindowControls";
import type {
  CodexConfigInfo,
  EnvironmentDiagnosticsReport,
  McpClientTarget,
  McpConfigSnapshot,
  StudioGlobalSettings,
} from "../types";
import { UpdateSettingsControl } from "../../components/settings/UpdateDialog";
import {
  ALL_ASPECT_RATIOS,
  ensureModelList,
  formatResolutionLabel,
  getModelSupportedResolutions,
  normalizeResolutionKey,
  pickValidResolution,
  withSelectedModelOption,
} from "../utils/dreaminaModels";

type ModalTabId = "workflow" | "mcp" | "env" | "shortcuts" | "updates";

const GITHUB_RELEASES_WEB_URL = "https://github.com/sanwu8687/magiclight-ai/releases";

function mapPaneToModalTab(pane: SettingsPaneId): ModalTabId {
  if (pane === "mcp") return "mcp";
  if (pane === "shortcuts") return "shortcuts";
  if (pane === "about") return "updates";
  if (pane === "appearance" || pane === "import" || pane === "storage") return "env";
  return "workflow";
}

const SHORTCUT_GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: "预览与快捷操作",
    items: [
      ["播放 / 暂停", "Space"],
      ["撤销 / 重做", "Ctrl+Z / Ctrl+Shift+Z"],
      ["删除选中片段", "Delete / Backspace"],
      ["保存工程", "Ctrl+S"],
      ["新建独立工程", "Ctrl+N"],
    ],
  },
  {
    title: "工作区视图与布局",
    items: [
      ["显示 / 隐藏素材面板", "Ctrl+0"],
      ["显示 / 隐藏检查器", "Ctrl+Alt+0"],
      ["显示 / 隐藏 AI 面板", "Ctrl+Alt+A"],
      ["最大化当前聚焦面板", "`"],
      ["布局预设（默认 / 素材 / 竖屏）", "Ctrl+1 / 2 / 3"],
    ],
  },
];

export function MagicLightSettingsModal() {
  const settingsPane = useEditorUiStore((s) => s.settingsPane);
  const setSettingsOpen = useEditorUiStore((s) => s.setSettingsOpen);

  const proxyPlaybackEnabled = useSettingsStore((s) => s.proxyPlaybackEnabled);
  const setProxyPlaybackEnabled = useSettingsStore((s) => s.setProxyPlaybackEnabled);
  const updatePhase = useUpdateStore((s) => s.phase);
  const updateError = useUpdateStore((s) => s.error);

  const {
    llmSnapshot,
    dreaminaModels,
    refreshLlmProviders,
    refreshDreaminaModels,
    selectLlmProvider,
    setError,
  } = useStudioStore();

  const [tab, setTab] = useState<ModalTabId>(() => mapPaneToModalTab(settingsPane));
  const [settings, setSettings] = useState<StudioGlobalSettings | null>(null);
  const [codexInfo, setCodexInfo] = useState<CodexConfigInfo | null>(null);
  const [diagnostics, setDiagnostics] = useState<EnvironmentDiagnosticsReport | null>(null);
  const [customCodexModel, setCustomCodexModel] = useState("gpt-5.6-sol");
  const [reasoningEffort, setReasoningEffort] = useState<"low" | "medium" | "high">("low");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sidecarError, setSidecarError] = useState<string | null>(null);
  const [mcpSnapshot, setMcpSnapshot] = useState<McpConfigSnapshot | null>(null);
  const [mcpBusyTarget, setMcpBusyTarget] = useState<McpClientTarget | "refresh" | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadMcpConfig = useCallback(async () => {
    setMcpBusyTarget("refresh");
    try {
      const snap = await studioApi.getMcpConfig();
      setMcpSnapshot(snap);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setMcpBusyTarget(null);
    }
  }, []);

  useEffect(() => {
    void loadMcpConfig();
  }, [loadMcpConfig]);

  async function handleInstallMcp(target: McpClientTarget) {
    setMcpBusyTarget(target);
    setNotice(null);
    setSidecarError(null);
    try {
      const res = await studioApi.installMcpConfig(target);
      setMcpSnapshot(res.snapshot);
      setNotice(
        `已写入 ${target === "antigravity" ? "Antigravity" : "Codex CLI"} MCP 配置（${res.configPath}），重启对应客户端后生效`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSidecarError(msg);
      setError(msg);
    } finally {
      setMcpBusyTarget(null);
    }
  }

  async function handleCopyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : "剪贴板写入失败，请手动选中复制");
    }
  }

  const panelRef = useRef<HTMLDivElement>(null);

  const closeModal = useCallback(() => {
    setSettingsOpen(false);
  }, [setSettingsOpen]);

  useEffect(() => {
    setTab(mapPaneToModalTab(settingsPane));
  }, [settingsPane]);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [closeModal]);

  const loadAll = useCallback(async () => {
    setBusy(true);
    setSidecarError(null);
    try {
      const diag = await studioApi.getSystemDiagnostics();
      setDiagnostics(diag);
      setSettings(diag.settings);
      setCodexInfo(diag.codexConfig);
      setCustomCodexModel(diag.codexConfig.model || diag.settings.codexModel || "gpt-5.6-sol");
      const eff = diag.codexConfig.reasoningEffort || diag.settings.codexReasoningEffort;
      if (eff === "low" || eff === "medium" || eff === "high") {
        setReasoningEffort(eff);
      }
      await Promise.all([refreshLlmProviders(false), refreshDreaminaModels(false)]);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [refreshLlmProviders]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveSettings(overridePatch?: Partial<StudioGlobalSettings>) {
    if (!settings) return;
    setBusy(true);
    setNotice(null);
    setSidecarError(null);
    try {
      const payload: Partial<StudioGlobalSettings> = {
        ...settings,
        codexModel: customCodexModel.trim() || settings.codexModel,
        codexReasoningEffort: reasoningEffort,
        ...(overridePatch || {}),
      };
      if (!payload.arkApiKey?.trim() && !payload.clearArkApiKey) {
        delete payload.arkApiKey;
      }
      const next = await studioApi.updateStudioSettings(payload);
      setSettings(next);
      setNotice("全局配置已保存生效");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setSidecarError(msg);
      setError(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyCodexModel() {
    if (!customCodexModel.trim()) return;
    setBusy(true);
    setNotice(null);
    setSidecarError(null);
    try {
      const nextCodex = await studioApi.updateCodexConfig({
        model: customCodexModel.trim(),
        reasoningEffort,
      });
      setCodexInfo(nextCodex);
      const updated = await studioApi.updateStudioSettings({
        defaultLlmProviderId: "codex",
        codexModel: nextCodex.model || customCodexModel.trim(),
        codexReasoningEffort: reasoningEffort,
      });
      setSettings(updated);
      await selectLlmProvider("codex");
      await loadAll();
      setNotice(`已切换 Codex 默认模型为 ${nextCodex.model} 并设为首选调度引擎`);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function handleOpenReleasesPage() {
    if (isTauri) {
      void openUpdateReleases().catch(() => {
        window.open(GITHUB_RELEASES_WEB_URL, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(GITHUB_RELEASES_WEB_URL, "_blank", "noopener,noreferrer");
    }
  }

  const navItems: Array<{ id: ModalTabId; label: string; desc: string; icon: typeof Settings2 }> = [
    { id: "workflow", label: "工作流与模型", desc: "Codex / 立项默认参数", icon: Sparkles },
    { id: "mcp", label: "智能体接入 (MCP)", desc: "Antigravity / Codex 一键接入", icon: Plug },
    { id: "env", label: "媒体与环境", desc: "预览性能 / CLI 路径 / 自检", icon: Wrench },
    { id: "shortcuts", label: "快捷键", desc: "工作区与预览快捷键", icon: Keyboard },
    { id: "updates", label: "版本更新", desc: `v${__APP_VERSION__} 检查升级`, icon: RefreshCw },
  ];

  const cardStyle: React.CSSProperties = {
    padding: 16,
    borderRadius: 10,
    border: "1px solid #232C3D",
    background: "#131822",
    display: "flex",
    flexDirection: "column",
    gap: 12,
  };

  const labelStyle: React.CSSProperties = {
    fontSize: 12,
    color: "#9AA7BD",
    display: "flex",
    flexDirection: "column",
    gap: 5,
  };

  return (
    <div
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "rgba(5, 8, 14, 0.72)",
        backdropFilter: "blur(10px)",
      }}
    >
      {isWindowsTauri() && (
        <div
          data-tauri-drag-region
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            height: 44,
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "stretch",
            paddingRight: 16,
            zIndex: 1001,
          }}
        >
          <WindowControls />
        </div>
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="魔光 AI 设置中心"
        tabIndex={-1}
        className="ot-studio-root"
        style={{
          width: "min(960px, 100%)",
          height: "min(650px, 100%)",
          borderRadius: 12,
          border: "1px solid #28344B",
          background: "#0B0E14",
          boxShadow: "0 28px 80px rgba(0, 0, 0, 0.65)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Top Modal Header */}
        <div
          style={{
            height: 52,
            flexShrink: 0,
            padding: "0 18px",
            background: "#0F131B",
            borderBottom: "1px solid #1E2738",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 28,
                height: 28,
                borderRadius: 7,
                background: "rgba(37, 99, 235, 0.16)",
                border: "1px solid rgba(96, 165, 250, 0.35)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Settings2 size={15} color="#60A5FA" />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#EEF2F8" }}>
                魔光 AI · 设置中心
              </div>
              <div style={{ fontSize: 11, color: "#647188" }}>MagicLight AI Studio Preferences</div>
            </div>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: 999,
                background: "#171D29",
                border: "1px solid #28344B",
                color: "#93C5FD",
              }}
            >
              v{__APP_VERSION__}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" className="ot-btn ot-btn-primary" style={{ height: 30, padding: "0 14px" }} onClick={closeModal}>
              完成
            </button>
            <button
              type="button"
              className="ot-btn"
              aria-label="关闭设置"
              style={{ width: 30, height: 30, padding: 0, justifyContent: "center" }}
              onClick={closeModal}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Body: Left Nav + Main Scroll Area */}
        <div style={{ flex: 1, minHeight: 0, display: "flex", overflow: "hidden" }}>
          <nav
            style={{
              width: 210,
              flexShrink: 0,
              background: "#0D1118",
              borderRight: "1px solid #1E2738",
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            {navItems.map((item) => {
              const IconComp = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "10px 12px",
                    borderRadius: 8,
                    border: `1px solid ${active ? "rgba(59, 130, 246, 0.5)" : "transparent"}`,
                    background: active ? "rgba(37, 99, 235, 0.16)" : "transparent",
                    color: active ? "#EEF2F8" : "#9AA7BD",
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 10,
                    transition: "all 0.12s ease",
                  }}
                >
                  <IconComp size={15} color={active ? "#60A5FA" : "#647188"} style={{ marginTop: 2, flexShrink: 0 }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: active ? 700 : 600 }}>{item.label}</div>
                    <div style={{ fontSize: 11, color: active ? "#93C5FD" : "#647188", marginTop: 1 }}>{item.desc}</div>
                  </div>
                </button>
              );
            })}
          </nav>

          <main className="ot-studio-scroll" style={{ flex: 1, minWidth: 0, overflowY: "auto", padding: 20 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              {sidecarError && (
                <div
                  style={{
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: "rgba(239, 68, 68, 0.14)",
                    border: "1px solid rgba(239, 68, 68, 0.4)",
                    fontSize: 12,
                    color: "#FCA5A5",
                  }}
                >
                  Sidecar 提示：{sidecarError}
                </div>
              )}

              {notice && (
                <div
                  style={{
                    padding: "8px 12px",
                    borderRadius: 8,
                    background: "rgba(16, 185, 129, 0.14)",
                    border: "1px solid rgba(16, 185, 129, 0.4)",
                    fontSize: 12,
                    color: "#6EE7B7",
                  }}
                >
                  {notice}
                </div>
              )}

              {tab === "workflow" && (
                <>
                  <div style={cardStyle}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8", display: "flex", alignItems: "center", gap: 6 }}>
                          <Sparkles size={14} color="#60A5FA" /> 剪辑与分镜 AI 调度 / Codex 模型
                        </div>
                        <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 2 }}>
                          当前调度后端：<strong style={{ color: "#60A5FA" }}>{llmSnapshot?.selectedId || settings?.defaultLlmProviderId || "codex"}</strong>
                          {codexInfo?.model && (
                            <span style={{ marginLeft: 10 }}>
                              · Codex 配置：<strong style={{ color: "#34D399" }}>{codexInfo.model}</strong> ({codexInfo.reasoningEffort || "low"})
                            </span>
                          )}
                        </div>
                      </div>
                      <button type="button" className="ot-btn" style={{ height: 28, padding: "0 10px" }} disabled={busy} onClick={() => void loadAll()}>
                        <RefreshCw size={12} /> {busy ? "刷新中..." : "刷新引擎"}
                      </button>
                    </div>

                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {(llmSnapshot?.providers || []).map((pv) => (
                        <button
                          key={pv.id}
                          type="button"
                          disabled={!pv.available || busy}
                          className={`ot-btn${llmSnapshot?.selectedId === pv.id ? " ot-btn-primary" : ""}`}
                          style={{ height: 28, padding: "0 10px", fontSize: 11.5, opacity: pv.available ? 1 : 0.42 }}
                          title={pv.reason}
                          onClick={async () => {
                            await selectLlmProvider(pv.id);
                            if (settings) {
                              const next = await studioApi.updateStudioSettings({ defaultLlmProviderId: pv.id });
                              setSettings(next);
                            }
                            setNotice(`已切换全局默认 AI 后端为 ${pv.label}`);
                          }}
                        >
                          <Cpu size={12} /> {pv.label}
                        </button>
                      ))}
                    </div>

                    <div style={{ height: 1, background: "#1E2738" }} />

                    <div style={{ display: "grid", gridTemplateColumns: "1.45fr 0.75fr auto", gap: 8, alignItems: "end" }}>
                      <label style={labelStyle}>
                        Codex 模型型号（预设或自定义写入 `~/.codex/config.toml`）
                        <div style={{ display: "flex", gap: 6 }}>
                          <select
                            className="ot-input"
                            style={{ width: 200 }}
                            value={(codexInfo?.presets || []).some((p) => p.id === customCodexModel) ? customCodexModel : "__custom__"}
                            onChange={(e) => {
                              if (e.target.value !== "__custom__") setCustomCodexModel(e.target.value);
                            }}
                          >
                            {(codexInfo?.presets || [
                              { id: "codex-6.3", label: "Codex 6.3（高阶剪辑推荐）" },
                              { id: "gpt-5.6-sol", label: "GPT-5.6-SOL（当前本机默认）" },
                              { id: "gpt-5.3-codex", label: "GPT-5.3-Codex（轻量高速）" },
                            ]).map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.label}
                              </option>
                            ))}
                            <option value="__custom__">自定义型号...</option>
                          </select>
                          <input
                            className="ot-input"
                            style={{ flex: 1 }}
                            value={customCodexModel}
                            onChange={(e) => setCustomCodexModel(e.target.value)}
                            placeholder="例如 codex-6.3"
                          />
                        </div>
                      </label>

                      <label style={labelStyle}>
                        推理强度
                        <select
                          className="ot-input"
                          value={reasoningEffort}
                          onChange={(e) => setReasoningEffort(e.target.value as "low" | "medium" | "high")}
                        >
                          <option value="low">low（快速）</option>
                          <option value="medium">medium（均衡）</option>
                          <option value="high">high（深度）</option>
                        </select>
                      </label>

                      <button
                        type="button"
                        className="ot-btn ot-btn-primary"
                        style={{ height: 32, padding: "0 12px" }}
                        disabled={busy || !customCodexModel.trim()}
                        onClick={() => void handleApplyCodexModel()}
                      >
                        写入 Codex 并启用
                      </button>
                    </div>
                  </div>

                  {settings && (
                    <div style={cardStyle}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>新项目默认立项与即梦生成参数</div>
                      <label style={labelStyle}>
                        默认项目与 NAS 存储根目录
                        <input
                          className="ot-input"
                          value={settings.defaultNasRoot}
                          onChange={(e) => setSettings({ ...settings, defaultNasRoot: e.target.value })}
                        />
                      </label>

                      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 8 }}>
                        <label style={labelStyle}>
                          默认画幅
                          <select
                            className="ot-input"
                            value={settings.defaultAspectRatio}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                defaultAspectRatio: e.target.value as StudioGlobalSettings["defaultAspectRatio"],
                              })
                            }
                          >
                            {ALL_ASPECT_RATIOS.map((r) => (
                              <option key={r.value} value={r.value}>
                                {r.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label style={labelStyle}>
                          默认容器时长
                          <select
                            className="ot-input"
                            value={settings.defaultCapacity}
                            onChange={(e) =>
                              setSettings({ ...settings, defaultCapacity: Number(e.target.value) === 15 ? 15 : 30 })
                            }
                          >
                            <option value={30}>30 秒（推荐）</option>
                            <option value={15}>15 秒</option>
                          </select>
                        </label>
                        <label style={labelStyle}>
                          默认视频模型
                          <select
                            className="ot-input"
                            value={settings.defaultVideoModel}
                            onChange={(e) => {
                              const nextModel = e.target.value;
                              const modelList = ensureModelList(dreaminaModels);
                              const nextRes = pickValidResolution(
                                modelList,
                                nextModel,
                                settings.defaultResolution,
                              ) as StudioGlobalSettings["defaultResolution"];
                              setSettings({
                                ...settings,
                                defaultVideoModel: nextModel,
                                defaultResolution: nextRes,
                              });
                            }}
                          >
                            {withSelectedModelOption(
                              ensureModelList(dreaminaModels),
                              settings.defaultVideoModel,
                            ).map((m) => (
                              <option key={m.model} value={m.model}>
                                {m.displayName || m.model}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label style={labelStyle}>
                          默认清晰度
                          <select
                            className="ot-input"
                            value={normalizeResolutionKey(settings.defaultResolution)}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                defaultResolution: e.target.value as StudioGlobalSettings["defaultResolution"],
                              })
                            }
                          >
                            {getModelSupportedResolutions(
                              ensureModelList(dreaminaModels),
                              settings.defaultVideoModel,
                            ).map((res) => (
                              <option key={res} value={res}>
                                {formatResolutionLabel(res)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, alignItems: "end" }}>
                        <label style={labelStyle}>
                          默认每组卡数
                          <input
                            type="number"
                            min={1}
                            max={4}
                            className="ot-input"
                            value={settings.defaultTakesPerGroup}
                            onChange={(e) => setSettings({ ...settings, defaultTakesPerGroup: Number(e.target.value) || 1 })}
                          />
                        </label>
                        <label style={labelStyle}>
                          单卡积分上限
                          <input
                            type="number"
                            min={50}
                            max={5000}
                            className="ot-input"
                            value={settings.creditCeilingPerTake}
                            onChange={(e) => setSettings({ ...settings, creditCeilingPerTake: Number(e.target.value) || 300 })}
                          />
                        </label>
                        <button
                          type="button"
                          className="ot-btn ot-btn-primary"
                          style={{ height: 32, padding: "0 14px" }}
                          disabled={busy}
                          onClick={() => void handleSaveSettings()}
                        >
                          <Save size={13} /> 保存默认参数
                        </button>
                      </div>
                    </div>
                  )}

                  {settings && (
                    <div style={cardStyle}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <div>
                          <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>
                            生图引擎配置（火山引擎方舟 Seedream API / 即梦画布 CLI）
                          </div>
                          <div style={{ fontSize: 11.5, color: "#8B97AD", marginTop: 2 }}>
                            第 3A 步生成缺失场景/站位图与资产二创优先走所选通道；走方舟 API 时直接落盘本地资产库，不污染即梦视频大画布
                          </div>
                        </div>
                        <button
                          type="button"
                          className="ot-btn ot-btn-primary"
                          style={{ height: 30, padding: "0 12px" }}
                          disabled={busy}
                          onClick={() => void handleSaveSettings()}
                        >
                          <Save size={13} /> 保存生图配置
                        </button>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                        <label style={labelStyle}>
                          生图路由模式
                          <select
                            className="ot-input"
                            value={settings.imageGenEngine}
                            onChange={(e) =>
                              setSettings({
                                ...settings,
                                imageGenEngine: e.target.value as StudioGlobalSettings["imageGenEngine"],
                              })
                            }
                          >
                            <option value="auto">自动（已填方舟 Key 优先走 Seedream API，未填走即梦 CLI）</option>
                            <option value="ark_seedream">强制火山引擎方舟 Seedream API</option>
                            <option value="dreamina_cli">强制即梦画布 CLI (seedream_5.5)</option>
                          </select>
                        </label>
                        <label style={labelStyle}>
                          方舟 Ark API Base URL
                          <input
                            className="ot-input"
                            value={settings.arkApiBaseUrl}
                            onChange={(e) => setSettings({ ...settings, arkApiBaseUrl: e.target.value })}
                            placeholder="https://ark.cn-beijing.volces.com/api/v3"
                          />
                        </label>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                        <label style={labelStyle}>
                          <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                            <span>方舟 ARK_API_KEY</span>
                            {settings.arkApiKeyConfigured && !settings.arkApiKey && (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 10.5, color: "#34D399" }}>
                                已安全配置 ({settings.arkApiKeyMasked || "已脱敏"})
                                <button
                                  type="button"
                                  className="ot-btn"
                                  style={{ height: 18, padding: "0 6px", fontSize: 10 }}
                                  onClick={() => void handleSaveSettings({ arkApiKey: "", clearArkApiKey: true })}
                                >
                                  清除
                                </button>
                              </span>
                            )}
                          </span>
                          <input
                            type="password"
                            className="ot-input"
                            value={settings.arkApiKey}
                            onChange={(e) => setSettings({ ...settings, arkApiKey: e.target.value })}
                            placeholder={
                              settings.arkApiKeyConfigured
                                ? `已保存密钥 (${settings.arkApiKeyMasked || "***"})，留空保持不变`
                                : "请输入火山方舟 API Key"
                            }
                            autoComplete="off"
                          />
                        </label>
                        <label style={labelStyle}>
                          Seedream 模型 ID / 接入点 (Endpoint ID)
                          <div style={{ display: "flex", gap: 6 }}>
                            <select
                              className="ot-input"
                              style={{ width: 170 }}
                              value={
                                ["doubao-seedream-4-0-250828", "doubao-seedream-3-0-t2i-250415"].includes(
                                  settings.arkImageModel,
                                )
                                  ? settings.arkImageModel
                                  : "__custom__"
                              }
                              onChange={(e) => {
                                if (e.target.value !== "__custom__") {
                                  setSettings({ ...settings, arkImageModel: e.target.value });
                                }
                              }}
                            >
                              <option value="doubao-seedream-4-0-250828">Seedream 4.0（推荐）</option>
                              <option value="doubao-seedream-3-0-t2i-250415">Seedream 3.0 T2I</option>
                              <option value="__custom__">自定义 Endpoint ID...</option>
                            </select>
                            <input
                              className="ot-input"
                              style={{ flex: 1 }}
                              value={settings.arkImageModel}
                              onChange={(e) => setSettings({ ...settings, arkImageModel: e.target.value })}
                              placeholder="doubao-seedream-4-0-250828 或 ep-..."
                            />
                          </div>
                        </label>
                      </div>
                    </div>
                  )}
                </>
              )}

              {tab === "env" && (
                <>
                  <div style={cardStyle}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>媒体预览性能与 CLI 路径</div>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "8px 10px",
                        borderRadius: 8,
                        background: "#0D1118",
                        border: "1px solid #232C3D",
                        fontSize: 12.5,
                        color: "#EEF2F8",
                        cursor: "pointer",
                      }}
                    >
                      <span>优先使用代理文件播放（大码率视频预览更流畅）</span>
                      <input
                        type="checkbox"
                        checked={proxyPlaybackEnabled}
                        onChange={(e) => setProxyPlaybackEnabled(e.target.checked)}
                      />
                    </label>

                    {settings && (
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 8, alignItems: "end" }}>
                        <label style={labelStyle}>
                          即梦 CLI 命令/路径
                          <input
                            className="ot-input"
                            value={settings.dreaminaCliPath}
                            onChange={(e) => setSettings({ ...settings, dreaminaCliPath: e.target.value })}
                          />
                        </label>
                        <label style={labelStyle}>
                          FFmpeg 命令/路径
                          <input
                            className="ot-input"
                            value={settings.ffmpegPath}
                            onChange={(e) => setSettings({ ...settings, ffmpegPath: e.target.value })}
                          />
                        </label>
                        <button
                          type="button"
                          className="ot-btn ot-btn-primary"
                          style={{ height: 32, padding: "0 14px" }}
                          disabled={busy}
                          onClick={() => void handleSaveSettings()}
                        >
                          <Save size={13} /> 保存路径
                        </button>
                      </div>
                    )}
                  </div>

                  <div style={cardStyle}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>本机工具链实时诊断</div>
                      <button type="button" className="ot-btn" style={{ height: 28, padding: "0 10px" }} disabled={busy} onClick={() => void loadAll()}>
                        <RefreshCw size={12} /> 重新检测
                      </button>
                    </div>
                    {diagnostics ? (
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                        {[diagnostics.sidecar, diagnostics.codex, diagnostics.dreamina, diagnostics.ffmpeg, diagnostics.node].map((item) => (
                          <div
                            key={item.id}
                            style={{
                              padding: "10px 12px",
                              borderRadius: 8,
                              border: "1px solid #232C3D",
                              background: "#0D1118",
                              display: "flex",
                              alignItems: "flex-start",
                              gap: 8,
                            }}
                          >
                            {item.available ? (
                              <CheckCircle2 size={14} color="#34D399" style={{ marginTop: 2, flexShrink: 0 }} />
                            ) : (
                              <XCircle size={14} color="#F87171" style={{ marginTop: 2, flexShrink: 0 }} />
                            )}
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 12.5, fontWeight: 600, color: "#EEF2F8" }}>{item.label}</div>
                              <div style={{ fontSize: 11.5, color: item.available ? "#34D399" : "#F87171", marginTop: 2 }}>
                                {item.versionOrStatus}
                              </div>
                              <div style={{ fontSize: 10.5, color: "#647188", marginTop: 2, wordBreak: "break-all" }}>
                                {item.detail}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div style={{ fontSize: 12, color: "#9AA7BD" }}>正在检查本机工具链...</div>
                    )}
                  </div>
                </>
              )}

              {tab === "mcp" && (
                <>
                  <div style={cardStyle}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>
                          <Bot size={15} color="#60A5FA" />
                          <span>外部智能体一键接入（MCP Stdio Server）</span>
                          {mcpSnapshot && (
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                padding: "2px 8px",
                                borderRadius: 999,
                                background: "rgba(37, 99, 235, 0.16)",
                                border: "1px solid rgba(96, 165, 250, 0.35)",
                                color: "#93C5FD",
                              }}
                            >
                              {mcpSnapshot.toolCount} 个全流程工具
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 4 }}>
                          自动绑定当前魔光 AI 安装包内置 Node 运行时与 MCP 入口，无需安装系统 Node 或源码仓库。默认保持零积分建壳止损。
                        </div>
                      </div>
                      <button
                        type="button"
                        className="ot-btn"
                        disabled={mcpBusyTarget !== null}
                        onClick={() => void loadMcpConfig()}
                      >
                        <RefreshCw size={12} /> 刷新状态
                      </button>
                    </div>

                    {mcpSnapshot ? (
                      <>
                        <div
                          style={{
                            padding: "10px 12px",
                            borderRadius: 8,
                            border: "1px solid #232C3D",
                            background: "#0D1118",
                            fontSize: 11.5,
                            color: "#9AA7BD",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                            <span>
                              当前运行时模式：
                              <strong style={{ color: mcpSnapshot.runtime.exists ? "#34D399" : "#FBBF24", marginLeft: 4 }}>
                                {mcpSnapshot.runtime.mode === "packaged"
                                  ? "安装包独立内置运行时"
                                  : mcpSnapshot.runtime.mode === "dev_bundle"
                                    ? "本地构建产物运行时"
                                    : "TSX 源码开发运行时"}
                              </strong>
                            </span>
                            <span style={{ color: "#647188" }}>Sidecar: {mcpSnapshot.sidecarUrl}</span>
                          </div>
                          <div style={{ wordBreak: "break-all", color: "#647188" }}>
                            Command: <code style={{ color: "#CBD5E1" }}>{mcpSnapshot.runtime.command}</code>
                          </div>
                          <div style={{ wordBreak: "break-all", color: "#647188" }}>
                            Entry: <code style={{ color: "#CBD5E1" }}>{mcpSnapshot.runtime.serverEntryPath}</code>
                          </div>
                        </div>

                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                          {/* Antigravity */}
                          <div
                            style={{
                              padding: 12,
                              borderRadius: 8,
                              border: "1px solid #232C3D",
                              background: "#0D1118",
                              display: "flex",
                              flexDirection: "column",
                              gap: 10,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: "#EEF2F8" }}>Antigravity</div>
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  color: mcpSnapshot.antigravity.installed ? "#34D399" : "#FBBF24",
                                }}
                              >
                                {mcpSnapshot.antigravity.installed ? "已配置" : "未写入"}
                              </span>
                            </div>
                            <div style={{ fontSize: 11, color: "#647188", wordBreak: "break-all" }}>
                              {mcpSnapshot.antigravity.configPath}
                            </div>
                            <div style={{ display: "flex", gap: 8 }}>
                              <button
                                type="button"
                                className="ot-btn ot-btn-primary"
                                style={{ flex: 1, justifyContent: "center" }}
                                disabled={mcpBusyTarget !== null}
                                onClick={() => void handleInstallMcp("antigravity")}
                              >
                                <Plug size={12} />
                                {mcpBusyTarget === "antigravity"
                                  ? "写入中..."
                                  : mcpSnapshot.antigravity.installed
                                    ? "更新 Antigravity 配置"
                                    : "一键写入 Antigravity"}
                              </button>
                              <button
                                type="button"
                                className="ot-btn"
                                onClick={() => void handleCopyText("antigravity", mcpSnapshot.antigravity.jsonSnippet)}
                              >
                                {copiedKey === "antigravity" ? <Check size={12} color="#34D399" /> : <Copy size={12} />}
                                {copiedKey === "antigravity" ? "已复制" : "复制 JSON"}
                              </button>
                            </div>
                            <pre
                              style={{
                                margin: 0,
                                padding: 10,
                                borderRadius: 6,
                                background: "#090C12",
                                border: "1px solid #1E2738",
                                color: "#CBD5E1",
                                fontSize: 10.5,
                                lineHeight: 1.45,
                                overflowX: "auto",
                                fontFamily: "var(--font-mono, Consolas, monospace)",
                              }}
                            >
                              {mcpSnapshot.antigravity.jsonSnippet}
                            </pre>
                          </div>

                          {/* Codex CLI */}
                          <div
                            style={{
                              padding: 12,
                              borderRadius: 8,
                              border: "1px solid #232C3D",
                              background: "#0D1118",
                              display: "flex",
                              flexDirection: "column",
                              gap: 10,
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                              <div style={{ fontSize: 13, fontWeight: 700, color: "#EEF2F8" }}>Codex CLI</div>
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
                                  color: mcpSnapshot.codex.installed ? "#34D399" : "#FBBF24",
                                }}
                              >
                                {mcpSnapshot.codex.installed ? "已配置" : "未写入"}
                              </span>
                            </div>
                            <div style={{ fontSize: 11, color: "#647188", wordBreak: "break-all" }}>
                              {mcpSnapshot.codex.configPath}
                            </div>
                            <div style={{ display: "flex", gap: 8 }}>
                              <button
                                type="button"
                                className="ot-btn ot-btn-primary"
                                style={{ flex: 1, justifyContent: "center" }}
                                disabled={mcpBusyTarget !== null}
                                onClick={() => void handleInstallMcp("codex")}
                              >
                                <Plug size={12} />
                                {mcpBusyTarget === "codex"
                                  ? "写入中..."
                                  : mcpSnapshot.codex.installed
                                    ? "更新 Codex 配置"
                                    : "一键写入 Codex"}
                              </button>
                              <button
                                type="button"
                                className="ot-btn"
                                onClick={() => void handleCopyText("codex", mcpSnapshot.codex.tomlSnippet)}
                              >
                                {copiedKey === "codex" ? <Check size={12} color="#34D399" /> : <Copy size={12} />}
                                {copiedKey === "codex" ? "已复制" : "复制 TOML"}
                              </button>
                            </div>
                            <pre
                              style={{
                                margin: 0,
                                padding: 10,
                                borderRadius: 6,
                                background: "#090C12",
                                border: "1px solid #1E2738",
                                color: "#CBD5E1",
                                fontSize: 10.5,
                                lineHeight: 1.45,
                                overflowX: "auto",
                                fontFamily: "var(--font-mono, Consolas, monospace)",
                              }}
                            >
                              {mcpSnapshot.codex.tomlSnippet}
                            </pre>
                          </div>
                        </div>
                      </>
                    ) : (
                      <div style={{ fontSize: 12, color: "#9AA7BD" }}>正在读取 MCP 运行时配置...</div>
                    )}
                  </div>

                  {mcpSnapshot && (
                    <>
                      <div style={cardStyle}>
                        <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>
                          开箱即用智能体指令模板（点击复制后发给 Antigravity / Codex）
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          {mcpSnapshot.promptExamples.map((ex) => (
                            <div
                              key={ex.id}
                              style={{
                                padding: "10px 12px",
                                borderRadius: 8,
                                border: "1px solid #232C3D",
                                background: "#0D1118",
                                display: "flex",
                                flexDirection: "column",
                                gap: 6,
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                  <span style={{ fontSize: 12.5, fontWeight: 600, color: "#EEF2F8" }}>{ex.title}</span>
                                  <span
                                    style={{
                                      fontSize: 10.5,
                                      padding: "1px 6px",
                                      borderRadius: 4,
                                      background: "#171D29",
                                      border: "1px solid #28344B",
                                      color: "#93C5FD",
                                    }}
                                  >
                                    {ex.workflow === "drama" ? "短剧全流程" : "创意复刻"}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="ot-btn"
                                  onClick={() => void handleCopyText(`prompt:${ex.id}`, ex.prompt)}
                                >
                                  {copiedKey === `prompt:${ex.id}` ? (
                                    <Check size={12} color="#34D399" />
                                  ) : (
                                    <Copy size={12} />
                                  )}
                                  {copiedKey === `prompt:${ex.id}` ? "已复制" : "复制指令"}
                                </button>
                              </div>
                              <div style={{ fontSize: 11.5, color: "#9AA7BD", lineHeight: 1.5 }}>{ex.prompt}</div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div style={cardStyle}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>
                            已暴露 MCP 工具目录（{mcpSnapshot.toolCount}）
                          </div>
                          <span style={{ fontSize: 11, color: "#647188" }}>Stdio JSON-RPC 2.0</span>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                          {mcpSnapshot.tools.map((tool) => (
                            <div
                              key={tool.name}
                              style={{
                                padding: "8px 10px",
                                borderRadius: 7,
                                border: "1px solid #232C3D",
                                background: "#0D1118",
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                                <code style={{ fontSize: 11.5, fontWeight: 700, color: "#93C5FD" }}>{tool.name}</code>
                                <span
                                  style={{
                                    fontSize: 10,
                                    padding: "1px 6px",
                                    borderRadius: 4,
                                    background: "#171D29",
                                    color: "#9AA7BD",
                                    flexShrink: 0,
                                  }}
                                >
                                  {tool.category}
                                </span>
                              </div>
                              <div style={{ fontSize: 11, color: "#9AA7BD", marginTop: 4, lineHeight: 1.45 }}>
                                {tool.description}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </>
                  )}
                </>
              )}

              {tab === "shortcuts" && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  {SHORTCUT_GROUPS.map((group) => (
                    <div key={group.title} style={cardStyle}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: "#EEF2F8" }}>{group.title}</div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {group.items.map(([label, keys]) => (
                          <div
                            key={label}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              padding: "7px 10px",
                              borderRadius: 7,
                              background: "#0D1118",
                              border: "1px solid #232C3D",
                              fontSize: 12,
                            }}
                          >
                            <span style={{ color: "#CBD5E1" }}>{label}</span>
                            <kbd
                              style={{
                                padding: "2px 7px",
                                borderRadius: 5,
                                background: "#171D29",
                                border: "1px solid #323F57",
                                color: "#93C5FD",
                                fontSize: 11,
                                fontFamily: "var(--font-mono, Consolas, monospace)",
                              }}
                            >
                              {keys}
                            </kbd>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {tab === "updates" && (
                <div style={cardStyle}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                    <div>
                      <div style={{ fontSize: 16, fontWeight: 700, color: "#EEF2F8" }}>
                        魔光 AI · MagicLight AI
                      </div>
                      <div style={{ fontSize: 12, color: "#9AA7BD", marginTop: 3 }}>
                        当前客户端版本：<strong style={{ color: "#60A5FA" }}>v{__APP_VERSION__}</strong> · 更新源：
                        <code style={{ marginLeft: 4, color: "#CBD5E1" }}>sanwu8687/magiclight-ai</code>
                      </div>
                    </div>
                    <button type="button" className="ot-btn" onClick={handleOpenReleasesPage}>
                      <ExternalLink size={12} /> GitHub Releases
                    </button>
                  </div>

                  {settings && (
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: "10px 12px",
                        borderRadius: 8,
                        background: "#0D1118",
                        border: "1px solid #232C3D",
                        fontSize: 12.5,
                        color: "#EEF2F8",
                        cursor: "pointer",
                      }}
                    >
                      <span>启动客户端时自动检查 GitHub Release 新版本</span>
                      <input
                        type="checkbox"
                        checked={settings.autoCheckUpdates}
                        onChange={(e) => {
                          const nextVal = e.target.checked;
                          setSettings({ ...settings, autoCheckUpdates: nextVal });
                          void handleSaveSettings({ autoCheckUpdates: nextVal });
                        }}
                      />
                    </label>
                  )}

                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: 8,
                      background: "#0D1118",
                      border: "1px solid #232C3D",
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <UpdateSettingsControl />
                    {!isTauri && (
                      <div style={{ fontSize: 11, color: "#647188" }}>
                        当前运行在浏览器开发预览模式；在线静默下载与 Minisign 校验安装将在打包后的桌面端生效。
                      </div>
                    )}
                    {updatePhase === "error" && updateError && (
                      <div style={{ fontSize: 11.5, color: "#FCA5A5" }}>检查更新失败：{updateError}</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}
