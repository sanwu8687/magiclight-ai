import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getDreaminaAccountStatus } from "../workers/dreamina-worker.js";
import { getStudioDataDir, resolveFfmpegBinary } from "./db.js";
import {
  discoverLlmProviders,
  getLlmSnapshot,
  selectLlmProvider,
  type LlmDiscoverySnapshot,
} from "./llm-discovery.js";

export { getStudioDataDir };

const execFileAsync = promisify(execFile);

export type StudioAspectRatio = "9:16" | "16:9" | "3:4" | "4:3" | "1:1" | "21:9";
export type StudioResolution = "480P" | "720P" | "1080P" | "2K" | "4K";

export function normalizeStudioResolution(raw?: string | null): StudioResolution | null {
  const upper = (raw || "").trim().toUpperCase();
  if (upper === "480P" || upper === "720P" || upper === "1080P" || upper === "2K" || upper === "4K") {
    return upper;
  }
  return null;
}

export interface StudioGlobalSettings {
  defaultNasRoot: string;
  defaultAspectRatio: StudioAspectRatio;
  defaultCapacity: 15 | 30;
  defaultVideoModel: string;
  defaultResolution: StudioResolution;
  defaultTakesPerGroup: number;
  creditCeilingPerTake: number;
  defaultLlmProviderId: string;
  codexModel: string;
  codexReasoningEffort: "low" | "medium" | "high";
  dreaminaCliPath: string;
  ffmpegPath: string;
  imageGenEngine: "auto" | "ark_seedream" | "dreamina_cli";
  arkApiBaseUrl: string;
  arkApiKey: string;
  arkApiKeyConfigured?: boolean;
  arkApiKeyMasked?: string;
  arkImageModel: string;
  themeMode: "magiclight-dark";
  autoCheckUpdates: boolean;
  updatedAt: string;
}

export interface CodexPresetOption {
  id: string;
  label: string;
  note: string;
}

export interface CodexConfigInfo {
  exists: boolean;
  configPath: string;
  model: string | null;
  reasoningEffort: string | null;
  sandboxMode: string | null;
  rawSnippet: string;
  presets: CodexPresetOption[];
}

export interface EnvironmentDiagnosticItem {
  id: "node" | "codex" | "dreamina" | "ffmpeg" | "sidecar";
  label: string;
  available: boolean;
  versionOrStatus: string;
  detail: string;
  path?: string;
}

export interface EnvironmentDiagnosticsReport {
  checkedAt: string;
  platform: string;
  arch: string;
  node: EnvironmentDiagnosticItem;
  codex: EnvironmentDiagnosticItem;
  dreamina: EnvironmentDiagnosticItem;
  ffmpeg: EnvironmentDiagnosticItem;
  sidecar: EnvironmentDiagnosticItem;
  llm: LlmDiscoverySnapshot;
  codexConfig: CodexConfigInfo;
  settings: StudioGlobalSettings;
}

export const CODEX_MODEL_PRESETS: CodexPresetOption[] = [
  { id: "codex-6.3", label: "Codex 6.3（官方高阶编排推荐）", note: "适合复杂创意策划、多集联动拆解与剧本深层调度" },
  { id: "gpt-5.6-sol", label: "GPT-5.6-SOL（当前本机常用）", note: "均衡速度与推理深度，适合日常编排与返修" },
  { id: "gpt-5.3-codex", label: "GPT-5.3-Codex（轻量高速）", note: "延迟低，适合单句提示词微调与脚本校对" },
  { id: "gpt-5.4", label: "GPT-5.4（长文本多集统筹）", note: "适合超长剧本文本切集与全集审核" },
];

export function getStudioSettingsPath(overridePath?: string): string {
  if (overridePath?.trim()) return path.resolve(overridePath);
  return path.join(getStudioDataDir(), "studio-settings.json");
}

export function getCodexConfigPath(overridePath?: string): string {
  if (overridePath?.trim()) return path.resolve(overridePath);
  if (process.env.CODEX_HOME?.trim()) {
    return path.join(path.resolve(process.env.CODEX_HOME), "config.toml");
  }
  return path.join(os.homedir(), ".codex", "config.toml");
}

export function sanitizeStudioSettingsForApi(settings: StudioGlobalSettings): StudioGlobalSettings {
  const rawKey = typeof settings.arkApiKey === "string" ? settings.arkApiKey.trim() : "";
  const configured = rawKey.length > 0;
  let masked = "";
  if (configured) {
    masked =
      rawKey.length <= 8
        ? "*".repeat(rawKey.length)
        : `${rawKey.slice(0, 4)}...${rawKey.slice(-4)}`;
  }
  return {
    ...settings,
    arkApiKey: "",
    arkApiKeyConfigured: configured,
    arkApiKeyMasked: masked,
  };
}

export function buildDefaultStudioSettings(): StudioGlobalSettings {
  const docsDir = path.join(os.homedir(), "Documents");
  const defaultLocalRoot = fs.existsSync(docsDir)
    ? path.join(docsDir, "MagicLightProjects")
    : path.join(os.homedir(), "MagicLightProjects");
  const fallbackRoot = process.env.OPENTAKE_DEFAULT_NAS_ROOT?.trim() || defaultLocalRoot;
  return {
    defaultNasRoot: fallbackRoot,
    defaultAspectRatio: "9:16",
    defaultCapacity: 30,
    defaultVideoModel: "dreamina_happywan",
    defaultResolution: "480P",
    defaultTakesPerGroup: 1,
    creditCeilingPerTake: 300,
    defaultLlmProviderId: "codex",
    codexModel: "gpt-5.6-sol",
    codexReasoningEffort: "low",
    dreaminaCliPath: process.env.DREAMINA_CLI_PATH?.trim() || "dreamina-canvas",
    ffmpegPath: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
    imageGenEngine: "auto",
    arkApiBaseUrl: process.env.ARK_API_BASE_URL?.trim() || "https://ark.cn-beijing.volces.com/api/v3",
    arkApiKey: process.env.ARK_API_KEY?.trim() || "",
    arkImageModel: process.env.ARK_IMAGE_MODEL?.trim() || "doubao-seedream-4-0-250828",
    themeMode: "magiclight-dark",
    autoCheckUpdates: true,
    updatedAt: new Date().toISOString(),
  };
}

function readTopLevelTomlString(raw: string, key: string): string | null {
  const lines = raw.split(/\r?\n/);
  const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']\\s*(?:#.*)?$`);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break;
    const m = trimmed.match(re);
    if (m) return m[1];
  }
  return null;
}

function upsertTopLevelTomlString(raw: string, key: string, value: string): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw ? raw.split(/\r?\n/) : [];
  const keyRe = new RegExp(`^\\s*${key}\\s*=`);
  const formattedLine = `${key} = "${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

  let firstTableIdx = lines.findIndex((l) => l.trim().startsWith("["));
  if (firstTableIdx < 0) firstTableIdx = lines.length;

  let replaced = false;
  for (let i = 0; i < firstTableIdx; i += 1) {
    if (keyRe.test(lines[i])) {
      lines[i] = formattedLine;
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    lines.splice(firstTableIdx, 0, formattedLine);
  }
  return lines.join(eol);
}

export function readCodexModelsCache(codexConfigPath?: string): Array<{
  slug: string;
  displayName: string;
  visibility: string;
}> {
  const cfgDir = path.dirname(getCodexConfigPath(codexConfigPath));
  const cachePath = path.join(cfgDir, "models_cache.json");
  if (!fs.existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as {
      models?: Array<{ slug?: string; display_name?: string; visibility?: string }>;
    };
    if (!Array.isArray(parsed.models)) return [];
    return parsed.models
      .filter((m) => typeof m?.slug === "string" && m.slug.trim())
      .map((m) => ({
        slug: m.slug!.trim(),
        displayName: (m.display_name || m.slug || "").trim(),
        visibility: (m.visibility || "list").trim(),
      }));
  } catch {
    return [];
  }
}

export function resolveEffectiveCodexModel(
  codexConfigPath?: string,
  excludeModel?: string | null,
): {
  configuredModel: string | null;
  overrideModel: string | null;
  availableListSlugs: string[];
} {
  const cfg = readCodexConfig(codexConfigPath);
  const configuredModel = cfg.model;
  const cached = readCodexModelsCache(codexConfigPath);
  const allSlugs = new Set(cached.map((m) => m.slug));
  const availableListSlugs = cached.filter((m) => m.visibility === "list").map((m) => m.slug);

  let overrideModel: string | null = null;
  if (excludeModel) {
    overrideModel =
      availableListSlugs.find((s) => s !== excludeModel) ||
      cached.find((m) => m.slug !== excludeModel)?.slug ||
      null;
  } else if (availableListSlugs.length > 0 && configuredModel && !allSlugs.has(configuredModel)) {
    overrideModel =
      availableListSlugs.find((s) => /5\.6/i.test(s)) ||
      availableListSlugs.find((s) => /luna/i.test(s)) ||
      availableListSlugs[0];
  }

  return {
    configuredModel,
    overrideModel,
    availableListSlugs,
  };
}

export function readCodexConfig(overridePath?: string): CodexConfigInfo {
  const configPath = getCodexConfigPath(overridePath);
  const cachedModels = readCodexModelsCache(overridePath);
  const mergedPresets: CodexPresetOption[] = [];
  const seenIds = new Set<string>();
  for (const m of cachedModels) {
    if (m.visibility !== "list" || seenIds.has(m.slug)) continue;
    seenIds.add(m.slug);
    mergedPresets.push({
      id: m.slug,
      label: `${m.displayName || m.slug}（本机可用）`,
      note: "来自本机 Codex CLI models_cache.json 实时可用列表",
    });
  }
  for (const preset of CODEX_MODEL_PRESETS) {
    if (seenIds.has(preset.id)) continue;
    seenIds.add(preset.id);
    mergedPresets.push(preset);
  }

  if (!fs.existsSync(configPath)) {
    return {
      exists: false,
      configPath,
      model: null,
      reasoningEffort: null,
      sandboxMode: null,
      rawSnippet: "",
      presets: mergedPresets,
    };
  }
  const raw = fs.readFileSync(configPath, "utf-8");
  return {
    exists: true,
    configPath,
    model: readTopLevelTomlString(raw, "model"),
    reasoningEffort: readTopLevelTomlString(raw, "model_reasoning_effort"),
    sandboxMode: readTopLevelTomlString(raw, "sandbox_mode"),
    rawSnippet: raw.split(/\r?\n/).slice(0, 40).join("\n"),
    presets: mergedPresets,
  };
}

export function updateCodexModel(
  input: { model?: string; reasoningEffort?: "low" | "medium" | "high" },
  opts?: { codexConfigPath?: string; studioSettingsPath?: string },
): CodexConfigInfo {
  const configPath = getCodexConfigPath(opts?.codexConfigPath);
  const cleanModel = input.model?.trim();
  if (cleanModel !== undefined) {
    if (!cleanModel || !/^[A-Za-z0-9._:/-]+$/.test(cleanModel)) {
      throw new Error("无效的 Codex 模型名称，仅支持字母、数字及 . _ : / - 字符");
    }
  }
  const effort = input.reasoningEffort;
  if (effort !== undefined && effort !== "low" && effort !== "medium" && effort !== "high") {
    throw new Error("推理强度仅支持 low / medium / high");
  }

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  let nextRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf-8") : "";
  if (cleanModel) {
    nextRaw = upsertTopLevelTomlString(nextRaw, "model", cleanModel);
  }
  if (effort) {
    nextRaw = upsertTopLevelTomlString(nextRaw, "model_reasoning_effort", effort);
  }
  if (!nextRaw.endsWith("\n")) nextRaw += "\n";
  fs.writeFileSync(configPath, nextRaw, "utf-8");

  // Keep studio global settings synchronized with Codex config updates
  if (!opts?.codexConfigPath || opts?.studioSettingsPath) {
    const current = loadStudioSettings(opts?.studioSettingsPath, opts?.codexConfigPath);
    const patched: Partial<StudioGlobalSettings> = {};
    if (cleanModel) patched.codexModel = cleanModel;
    if (effort) patched.codexReasoningEffort = effort;
    if (Object.keys(patched).length > 0) {
      saveStudioSettings({ ...current, ...patched }, opts?.studioSettingsPath);
    }
  }

  return readCodexConfig(opts?.codexConfigPath);
}

function saveStudioSettings(next: StudioGlobalSettings, overridePath?: string): StudioGlobalSettings {
  const filePath = getStudioSettingsPath(overridePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const stamped: StudioGlobalSettings = {
    ...next,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(stamped, null, 2), "utf-8");
  return stamped;
}

export function loadStudioSettings(overridePath?: string, codexConfigOverride?: string): StudioGlobalSettings {
  const defaults = buildDefaultStudioSettings();
  const filePath = getStudioSettingsPath(overridePath);
  let merged: StudioGlobalSettings = defaults;

  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<StudioGlobalSettings>;
      merged = {
        ...defaults,
        ...parsed,
        defaultCapacity: parsed.defaultCapacity === 15 ? 15 : 30,
        defaultTakesPerGroup:
          typeof parsed.defaultTakesPerGroup === "number" && parsed.defaultTakesPerGroup >= 1
            ? Math.min(4, Math.floor(parsed.defaultTakesPerGroup))
            : defaults.defaultTakesPerGroup,
        creditCeilingPerTake:
          typeof parsed.creditCeilingPerTake === "number" && parsed.creditCeilingPerTake >= 50
            ? Math.floor(parsed.creditCeilingPerTake)
            : defaults.creditCeilingPerTake,
        codexReasoningEffort:
          parsed.codexReasoningEffort === "high" || parsed.codexReasoningEffort === "medium"
            ? parsed.codexReasoningEffort
            : "low",
        themeMode: "magiclight-dark",
      };
    } catch {
      merged = defaults;
    }
  }

  const codex = readCodexConfig(codexConfigOverride);
  if (codex.model && (!fs.existsSync(filePath) || !merged.codexModel)) {
    merged.codexModel = codex.model;
  }
  if (
    codex.reasoningEffort &&
    (codex.reasoningEffort === "low" || codex.reasoningEffort === "medium" || codex.reasoningEffort === "high") &&
    !fs.existsSync(filePath)
  ) {
    merged.codexReasoningEffort = codex.reasoningEffort;
  }

  return merged;
}

export async function updateStudioSettings(
  patch: Partial<StudioGlobalSettings> & { clearArkApiKey?: boolean },
  opts?: { studioSettingsPath?: string; codexConfigPath?: string; syncProvider?: boolean },
): Promise<StudioGlobalSettings> {
  const current = loadStudioSettings(opts?.studioSettingsPath, opts?.codexConfigPath);
  const next: StudioGlobalSettings = {
    ...current,
    defaultNasRoot:
      typeof patch.defaultNasRoot === "string" && patch.defaultNasRoot.trim()
        ? patch.defaultNasRoot.trim()
        : current.defaultNasRoot,
    defaultAspectRatio:
      patch.defaultAspectRatio === "16:9" ||
      patch.defaultAspectRatio === "3:4" ||
      patch.defaultAspectRatio === "4:3" ||
      patch.defaultAspectRatio === "1:1" ||
      patch.defaultAspectRatio === "21:9" ||
      patch.defaultAspectRatio === "9:16"
        ? patch.defaultAspectRatio
        : current.defaultAspectRatio,
    defaultCapacity: patch.defaultCapacity === 15 ? 15 : patch.defaultCapacity === 30 ? 30 : current.defaultCapacity,
    defaultVideoModel:
      typeof patch.defaultVideoModel === "string" && patch.defaultVideoModel.trim()
        ? patch.defaultVideoModel.trim()
        : current.defaultVideoModel,
    defaultResolution:
      normalizeStudioResolution(patch.defaultResolution) ?? current.defaultResolution,
    defaultTakesPerGroup:
      typeof patch.defaultTakesPerGroup === "number" && Number.isFinite(patch.defaultTakesPerGroup)
        ? Math.max(1, Math.min(4, Math.floor(patch.defaultTakesPerGroup)))
        : current.defaultTakesPerGroup,
    creditCeilingPerTake:
      typeof patch.creditCeilingPerTake === "number" && Number.isFinite(patch.creditCeilingPerTake)
        ? Math.max(50, Math.min(5000, Math.floor(patch.creditCeilingPerTake)))
        : current.creditCeilingPerTake,
    defaultLlmProviderId:
      typeof patch.defaultLlmProviderId === "string" && patch.defaultLlmProviderId.trim()
        ? patch.defaultLlmProviderId.trim()
        : current.defaultLlmProviderId,
    codexModel:
      typeof patch.codexModel === "string" && patch.codexModel.trim()
        ? patch.codexModel.trim()
        : current.codexModel,
    codexReasoningEffort:
      patch.codexReasoningEffort === "low" ||
      patch.codexReasoningEffort === "medium" ||
      patch.codexReasoningEffort === "high"
        ? patch.codexReasoningEffort
        : current.codexReasoningEffort,
    dreaminaCliPath:
      typeof patch.dreaminaCliPath === "string" && patch.dreaminaCliPath.trim()
        ? patch.dreaminaCliPath.trim()
        : current.dreaminaCliPath,
    ffmpegPath:
      typeof patch.ffmpegPath === "string" && patch.ffmpegPath.trim()
        ? patch.ffmpegPath.trim()
        : current.ffmpegPath,
    imageGenEngine:
      patch.imageGenEngine === "ark_seedream" ||
      patch.imageGenEngine === "dreamina_cli" ||
      patch.imageGenEngine === "auto"
        ? patch.imageGenEngine
        : current.imageGenEngine,
    arkApiBaseUrl:
      typeof patch.arkApiBaseUrl === "string" && patch.arkApiBaseUrl.trim()
        ? patch.arkApiBaseUrl.trim()
        : current.arkApiBaseUrl,
    arkApiKey:
      patch.clearArkApiKey
        ? ""
        : typeof patch.arkApiKey === "string" && patch.arkApiKey.trim().length > 0
          ? patch.arkApiKey.trim()
          : current.arkApiKey,
    arkImageModel:
      typeof patch.arkImageModel === "string" && patch.arkImageModel.trim()
        ? patch.arkImageModel.trim()
        : current.arkImageModel,
    themeMode: "magiclight-dark",
    autoCheckUpdates:
      typeof patch.autoCheckUpdates === "boolean" ? patch.autoCheckUpdates : current.autoCheckUpdates,
    updatedAt: new Date().toISOString(),
  };

  const saved = saveStudioSettings(next, opts?.studioSettingsPath);

  if (patch.codexModel || patch.codexReasoningEffort) {
    try {
      updateCodexModel(
        {
          model: patch.codexModel,
          reasoningEffort: patch.codexReasoningEffort,
        },
        {
          codexConfigPath: opts?.codexConfigPath,
          studioSettingsPath: opts?.studioSettingsPath,
        },
      );
    } catch {
      // Non-fatal if codex config validation skipped on partial settings save
    }
  }

  if (opts?.syncProvider !== false && patch.defaultLlmProviderId) {
    try {
      await selectLlmProvider(patch.defaultLlmProviderId);
    } catch {
      // Provider may not be discovered yet; ignore safely
    }
  }

  return saved;
}

async function probeBinary(
  bin: string,
  args: string[],
  timeoutMs = 2500,
): Promise<{ ok: boolean; line: string; error?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      shell: process.platform === "win32",
      windowsHide: true,
    });
    const combined = `${stdout || ""}\n${stderr || ""}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return { ok: true, line: combined || "available" };
  } catch (e) {
    return {
      ok: false,
      line: "",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function runEnvironmentDiagnostics(): Promise<EnvironmentDiagnosticsReport> {
  const settings = loadStudioSettings();
  const codexConfig = readCodexConfig();
  const resolvedFfmpeg = resolveFfmpegBinary(settings.ffmpegPath);

  const [codexProbe, dreaminaBinProbe, dreaminaAccountRaw, ffmpegProbe, llm] = await Promise.all([
    probeBinary("codex", ["--version"]),
    probeBinary(settings.dreaminaCliPath || "dreamina-canvas", ["--version"]),
    getDreaminaAccountStatus().catch((e) => ({
      ok: false,
      error: { message: e instanceof Error ? e.message : String(e) },
    })),
    probeBinary(resolvedFfmpeg, ["-version"]),
    discoverLlmProviders().catch(async () => getLlmSnapshot()),
  ]);

  const acctObj = dreaminaAccountRaw as Record<string, unknown>;
  const acctOk = acctObj?.ok === true;
  const acctData = (acctObj?.data && typeof acctObj.data === "object"
    ? (acctObj.data as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const creditVal =
    (acctData.credit && typeof acctData.credit === "object"
      ? (acctData.credit as Record<string, unknown>).total ??
        (acctData.credit as Record<string, unknown>).remaining
      : acctData.credits ?? acctData.credit ?? acctData.points) ?? null;
  const acctErrorMsg =
    acctObj?.error && typeof acctObj.error === "object"
      ? String((acctObj.error as Record<string, unknown>).message || "")
      : "";

  return {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: {
      id: "node",
      label: "Node.js 运行时",
      available: true,
      versionOrStatus: process.version,
      detail: `PID ${process.pid} · Sidecar 运行目录 ${process.cwd()}`,
      path: process.execPath,
    },
    codex: {
      id: "codex",
      label: "Codex CLI（剪辑/智能编排主力）",
      available: codexProbe.ok,
      versionOrStatus: codexProbe.ok ? codexProbe.line : "未检测到 codex 命令",
      detail: codexConfig.exists
        ? `当前配置文件模型：${codexConfig.model || "未指定"}（推理强度：${codexConfig.reasoningEffort || "default"}）`
        : "未找到 ~/.codex/config.toml，保存模型设置时将自动创建",
      path: codexConfig.configPath,
    },
    dreamina: {
      id: "dreamina",
      label: "即梦 CLI (dreamina-canvas)",
      available: dreaminaBinProbe.ok || acctOk,
      versionOrStatus: acctOk
        ? `已登录${creditVal !== null ? `（积分 ${String(creditVal)}）` : ""}`
        : dreaminaBinProbe.ok
          ? `${dreaminaBinProbe.line}（未登录）`
          : "未检测到即梦 CLI",
      detail: acctOk
        ? `账户名称：${String(acctData.nickname || acctData.name || acctData.userName || "已授权")}`
        : acctErrorMsg || dreaminaBinProbe.error || "请运行 dreamina-canvas auth login",
      path: settings.dreaminaCliPath,
    },
    ffmpeg: {
      id: "ffmpeg",
      label: "FFmpeg 媒体引擎",
      available: ffmpegProbe.ok,
      versionOrStatus: ffmpegProbe.ok ? ffmpegProbe.line : "未检测到 ffmpeg",
      detail: ffmpegProbe.ok ? "可用于视频抽帧拉片、音频提取与转码处理" : ffmpegProbe.error || "请安装 FFmpeg 或指定路径",
      path: resolvedFfmpeg,
    },
    sidecar: {
      id: "sidecar",
      label: "魔光 AI Sidecar 服务",
      available: true,
      versionOrStatus: `在线 (http://127.0.0.1:${process.env.PORT || 17890})`,
      detail: `数据目录：${getStudioDataDir()}`,
    },
    llm,
    codexConfig,
    settings,
  };
}
