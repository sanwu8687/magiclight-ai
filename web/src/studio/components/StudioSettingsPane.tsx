import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Cpu, RefreshCw, Save, Sparkles, XCircle } from "lucide-react";
import { studioApi } from "../api";
import { useStudioStore } from "../store/useStudioStore";
import type {
  CodexConfigInfo,
  EnvironmentDiagnosticsReport,
  StudioGlobalSettings,
} from "../types";

export function StudioSettingsPane() {
  const { llmSnapshot, refreshLlmProviders, selectLlmProvider, setError } = useStudioStore();
  const [settings, setSettings] = useState<StudioGlobalSettings | null>(null);
  const [codexInfo, setCodexInfo] = useState<CodexConfigInfo | null>(null);
  const [diagnostics, setDiagnostics] = useState<EnvironmentDiagnosticsReport | null>(null);
  const [customCodexModel, setCustomCodexModel] = useState("gpt-5.6-sol");
  const [reasoningEffort, setReasoningEffort] = useState<"low" | "medium" | "high">("low");
  const [busy, setBusy] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [sidecarError, setSidecarError] = useState<string | null>(null);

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
      await refreshLlmProviders(false);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [refreshLlmProviders]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleSaveStudioSettings() {
    if (!settings) return;
    setBusy(true);
    setSavedNotice(null);
    try {
      const updated = await studioApi.updateStudioSettings({
        ...settings,
        codexModel: customCodexModel.trim() || settings.codexModel,
        codexReasoningEffort: reasoningEffort,
      });
      setSettings(updated);
      await loadAll();
      setSavedNotice("全工具默认设置与 Codex 配置已保存生效");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyCodexOnly() {
    setBusy(true);
    setSavedNotice(null);
    try {
      const nextCodex = await studioApi.updateCodexConfig({
        model: customCodexModel.trim(),
        reasoningEffort,
      });
      setCodexInfo(nextCodex);
      await studioApi.updateStudioSettings({
        defaultLlmProviderId: "codex",
        codexModel: nextCodex.model || customCodexModel.trim(),
        codexReasoningEffort: reasoningEffort,
      });
      await selectLlmProvider("codex");
      await loadAll();
      setSavedNotice(`已切换 Codex 默认模型为 ${nextCodex.model} 并设为当前调度后端`);
    } catch (e) {
      setSidecarError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const cardStyle: React.CSSProperties = {
    padding: 14,
    borderRadius: 8,
    border: "1px solid var(--border-subtle, #232C3D)",
    background: "var(--bg-surface, #131822)",
    display: "flex",
    flexDirection: "column",
    gap: 10,
  };

  const labelStyle: React.CSSProperties = {
    fontSize: 12,
    color: "var(--home-muted-foreground, #9AA7BD)",
    display: "flex",
    flexDirection: "column",
    gap: 4,
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 700 }}>魔光 AI 全流程全局设置 & 模型调度</div>
          <div style={{ fontSize: 11.5, color: "#9AA7BD", marginTop: 2 }}>
            统一管理短剧立项默认参数、即梦抽卡规范、Codex 剪辑大模型配置与本机工具链自检
          </div>
        </div>
        <button
          type="button"
          className="ot-btn"
          style={{ height: 28, padding: "0 10px", fontSize: 12 }}
          disabled={busy}
          onClick={() => void loadAll()}
        >
          <RefreshCw size={12} /> {busy ? "刷新中..." : "刷新检测"}
        </button>
      </div>

      {sidecarError && (
        <div style={{ padding: "8px 12px", borderRadius: 6, background: "rgba(239,68,68,0.14)", border: "1px solid rgba(239,68,68,0.4)", fontSize: 12, color: "#FCA5A5" }}>
          Sidecar 状态：{sidecarError}
        </div>
      )}

      {savedNotice && (
        <div style={{ padding: "8px 12px", borderRadius: 6, background: "rgba(16,185,129,0.14)", border: "1px solid rgba(16,185,129,0.4)", fontSize: 12, color: "#6EE7B7" }}>
          {savedNotice}
        </div>
      )}

      {/* 1. Codex Model & AI Backend Switcher */}
      <div style={cardStyle}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ fontSize: 13, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Sparkles size={14} color="#60A5FA" /> 剪辑与分镜 AI 调度 / Codex 模型配置
          </span>
          <span style={{ fontSize: 11, color: "#9AA7BD" }}>
            {codexInfo?.configPath || "~/.codex/config.toml"}
          </span>
        </div>

        <div style={{ fontSize: 11.5, color: "#9AA7BD" }}>
          当前 Sidecar 推理后端：
          <strong style={{ color: "#60A5FA", marginLeft: 4 }}>
            {llmSnapshot?.selectedId || settings?.defaultLlmProviderId || "codex"}
          </strong>
          {codexInfo?.model && (
            <span style={{ marginLeft: 10 }}>
              · Codex CLI 当前写入模型：<strong style={{ color: "#34D399" }}>{codexInfo.model}</strong>
            </span>
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {(llmSnapshot?.providers || []).map((pv) => (
            <button
              key={pv.id}
              type="button"
              disabled={!pv.available || busy}
              className={`ot-btn${llmSnapshot?.selectedId === pv.id ? " ot-btn-primary" : ""}`}
              style={{ height: 28, padding: "0 10px", fontSize: 11.5, opacity: pv.available ? 1 : 0.45 }}
              title={pv.reason}
              onClick={async () => {
                await selectLlmProvider(pv.id);
                if (settings) {
                  const next = await studioApi.updateStudioSettings({ defaultLlmProviderId: pv.id });
                  setSettings(next);
                }
                setSavedNotice(`已切换全局主推理后端为 ${pv.label}`);
              }}
            >
              <Cpu size={12} /> {pv.label}
            </button>
          ))}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1.4fr 0.8fr auto", gap: 8, alignItems: "end" }}>
          <label style={labelStyle}>
            Codex 模型名称（支持 presets 或手动填写最新代号，如 codex-6.3 / gpt-5.6-sol）
            <div style={{ display: "flex", gap: 6 }}>
              <select
                className="ot-input"
                style={{ width: 210 }}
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
            Codex 推理强度
            <select
              className="ot-input"
              value={reasoningEffort}
              onChange={(e) => setReasoningEffort(e.target.value as "low" | "medium" | "high")}
            >
              <option value="low">low（快速响应）</option>
              <option value="medium">medium（均衡推荐）</option>
              <option value="high">high（深度推理）</option>
            </select>
          </label>
          <button
            type="button"
            className="ot-btn ot-btn-primary"
            style={{ height: 32, padding: "0 12px" }}
            disabled={busy || !customCodexModel.trim()}
            onClick={() => void handleApplyCodexOnly()}
          >
            写入 Codex 并启用
          </button>
        </div>
      </div>

      {/* 2. Global Project Defaults */}
      {settings && (
        <div style={cardStyle}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>新剧目默认产线参数（立项大厅 / CLI 统一继承）</div>

          <label style={labelStyle}>
            默认短剧资产/工程根目录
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
                <option value="9:16">9:16 竖屏短剧</option>
                <option value="16:9">16:9 横屏</option>
                <option value="3:4">3:4</option>
                <option value="1:1">1:1</option>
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
                <option value={30}>30 秒 (Seedance 2.5)</option>
                <option value={15}>15 秒 (2.0/2.5)</option>
              </select>
            </label>

            <label style={labelStyle}>
              默认即梦视频模型
              <select
                className="ot-input"
                value={settings.defaultVideoModel}
                onChange={(e) => setSettings({ ...settings, defaultVideoModel: e.target.value })}
              >
                <option value="seedance_2.5">seedance_2.5</option>
                <option value="seedance_2.5_draft">seedance_2.5_draft</option>
                <option value="seedance_2.5_flash">seedance_2.5_flash</option>
                <option value="seedance_2.0_vip">seedance_2.0_vip</option>
              </select>
            </label>

            <label style={labelStyle}>
              默认分辨率
              <select
                className="ot-input"
                value={settings.defaultResolution}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    defaultResolution: e.target.value as StudioGlobalSettings["defaultResolution"],
                  })
                }
              >
                <option value="480P">480P（快速预览）</option>
                <option value="720P">720P（标准推荐）</option>
                <option value="1080P">1080P（高清输出）</option>
              </select>
            </label>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 8 }}>
            <label style={labelStyle}>
              每单元默认卡数
              <input
                type="number"
                min={1}
                max={4}
                className="ot-input"
                value={settings.defaultTakesPerGroup}
                onChange={(e) =>
                  setSettings({ ...settings, defaultTakesPerGroup: Number(e.target.value) || 1 })
                }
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
                onChange={(e) =>
                  setSettings({ ...settings, creditCeilingPerTake: Number(e.target.value) || 300 })
                }
              />
            </label>
            <label style={labelStyle}>
              即梦 CLI 路径/命令
              <input
                className="ot-input"
                value={settings.dreaminaCliPath}
                onChange={(e) => setSettings({ ...settings, dreaminaCliPath: e.target.value })}
              />
            </label>
            <label style={labelStyle}>
              FFmpeg 路径/命令
              <input
                className="ot-input"
                value={settings.ffmpegPath}
                onChange={(e) => setSettings({ ...settings, ffmpegPath: e.target.value })}
              />
            </label>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: 4 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={settings.autoCheckUpdates}
                onChange={(e) => setSettings({ ...settings, autoCheckUpdates: e.target.checked })}
              />
              启动时自动检查 魔光 AI GitHub Release 新版本更新
            </label>
            <button
              type="button"
              className="ot-btn ot-btn-primary"
              disabled={busy}
              style={{ height: 32, padding: "0 14px" }}
              onClick={() => void handleSaveStudioSettings()}
            >
              <Save size={13} /> 保存全部全局设置
            </button>
          </div>
        </div>
      )}

      {/* 3. Diagnostics */}
      {diagnostics && (
        <div style={cardStyle}>
          <div style={{ fontSize: 13, fontWeight: 700 }}>本机核心工具链诊断</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            {[diagnostics.sidecar, diagnostics.codex, diagnostics.dreamina, diagnostics.ffmpeg, diagnostics.node].map(
              (item) => (
                <div
                  key={item.id}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 6,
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
                    <div style={{ fontSize: 12, fontWeight: 600 }}>{item.label}</div>
                    <div style={{ fontSize: 11, color: item.available ? "#34D399" : "#F87171", marginTop: 1 }}>
                      {item.versionOrStatus}
                    </div>
                    <div style={{ fontSize: 10.5, color: "#647188", marginTop: 2, wordBreak: "break-all" }}>
                      {item.detail}
                    </div>
                  </div>
                </div>
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}
