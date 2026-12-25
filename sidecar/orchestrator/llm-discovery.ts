import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getRepoRoot, getStudioDataDir } from "./db.js";
import type { LlmProviderInfo } from "./types.js";

const execFileAsync = promisify(execFile);

const DISCOVERY_CACHE_TTL_MS = 30_000;
let cachedDiscovery: { ts: number; snapshot: LlmDiscoverySnapshot } | null = null;
let inFlightDiscovery: Promise<LlmDiscoverySnapshot> | null = null;

export interface CustomLlmConfig {
  id: string;
  label: string;
  kind: "openai_compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface LlmDiscoverySnapshot {
  updatedAt: string;
  selectedId: string;
  providers: LlmProviderInfo[];
}

function getConfigDir(): string {
  return path.join(getStudioDataDir(), "config");
}

function getProvidersSnapshotPath(): string {
  return path.join(getConfigDir(), "llm_providers.json");
}

function getCustomConfigPath(): string {
  return path.join(getConfigDir(), "llm_custom.json");
}

function readCustomConfigs(): { selectedId?: string; custom: CustomLlmConfig[] } {
  const userPath = getCustomConfigPath();
  const legacyPath = path.join(getRepoRoot(), "sidecar", "config", "llm_custom.json");
  const p = fs.existsSync(userPath) ? userPath : legacyPath;
  if (!fs.existsSync(p)) return { custom: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf-8")) as {
      selectedId?: string;
      custom?: CustomLlmConfig[];
    };
    return {
      selectedId: parsed.selectedId,
      custom: Array.isArray(parsed.custom) ? parsed.custom : [],
    };
  } catch {
    return { custom: [] };
  }
}

function writeCustomConfigs(data: { selectedId?: string; custom: CustomLlmConfig[] }): void {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getCustomConfigPath(), JSON.stringify(data, null, 2), "utf-8");
}

async function detectCodex(): Promise<LlmProviderInfo> {
  const codexDir = path.join(os.homedir(), ".codex");
  const authExists = fs.existsSync(path.join(codexDir, "auth.json"));
  let configuredModel = "gpt-5.6-sol";
  const cfgPath = path.join(codexDir, "config.toml");
  if (fs.existsSync(cfgPath)) {
    const raw = fs.readFileSync(cfgPath, "utf-8");
    const m = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
    if (m?.[1]) configuredModel = m[1];
  }

  let cliInstalled = false;
  let version = "";
  try {
    const cmd = process.platform === "win32" ? "codex.cmd" : "codex";
    const res = await execFileAsync(cmd, ["--version"], {
      timeout: 2500,
      shell: process.platform === "win32",
      windowsHide: true,
    });
    cliInstalled = true;
    version = (res.stdout || res.stderr || "").trim();
  } catch {
    cliInstalled = false;
  }

  const available = cliInstalled && authExists;
  let reason: string | undefined;
  if (!cliInstalled) {
    reason = "未检测到 codex CLI（可运行 npm i -g @openai/codex）";
  } else if (!authExists) {
    reason = "codex CLI 已安装但未登录（请运行 codex login）";
  } else {
    reason = `${version || "CLI"} · 已登录 ChatGPT`;
  }

  return {
    id: "codex",
    kind: "codex",
    label: `Codex CLI (${configuredModel})`,
    model: configuredModel,
    available,
    reason,
  };
}

export function resolveAntigravityBinary(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidate = path.join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "agy";
}

async function detectAntigravity(): Promise<LlmProviderInfo> {
  const settingsPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
  let configuredModel = "Antigravity";
  if (fs.existsSync(settingsPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { model?: string };
      if (raw.model) configuredModel = raw.model;
    } catch {
      // ignore parse failure
    }
  }

  const bin = resolveAntigravityBinary();
  const useShell = bin === "agy" && process.platform === "win32";

  let cliInstalled = false;
  let version = "";
  let loggedIn = false;
  const [verRes, loginRes] = await Promise.allSettled([
    execFileAsync(bin, ["--version"], { timeout: 2500, shell: useShell, windowsHide: true }),
    execFileAsync(bin, ["login", "--status"], { timeout: 2500, shell: useShell, windowsHide: true }),
  ]);
  if (verRes.status === "fulfilled") {
    cliInstalled = true;
    version = (verRes.value.stdout || verRes.value.stderr || "").trim();
  }
  if (loginRes.status === "fulfilled") {
    cliInstalled = true;
    loggedIn = true;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const desktopInstalled =
    fs.existsSync(path.join(localAppData, "Programs", "antigravity", "Antigravity.exe"));

  const available = cliInstalled && loggedIn;
  let reason: string;
  if (available) {
    reason = `${version ? `agy ${version}` : "agy CLI"} · 已登录 Google`;
  } else if (cliInstalled) {
    reason = "agy CLI 已安装但未登录（请在终端运行 agy login）";
  } else if (desktopInstalled) {
    reason = "已检测到桌面版 Antigravity（后台调用需另外安装并登录命令行版 agy）";
  } else {
    reason = "未检测到 agy CLI";
  }

  return {
    id: "antigravity",
    kind: "antigravity",
    label: `Antigravity CLI (agy)`,
    model: configuredModel,
    available,
    reason,
  };
}

async function detectOllama(): Promise<LlmProviderInfo[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const resp = await fetch("http://127.0.0.1:11434/api/tags", { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return [];
    const data = (await resp.json()) as { models?: Array<{ name: string; size?: number }> };
    const models = data.models ?? [];
    if (models.length === 0) {
      return [
        {
          id: "ollama:none",
          kind: "ollama",
          label: "Ollama（未拉取模型）",
          model: "",
          available: false,
          reason: "服务在线但暂无模型",
          baseUrl: "http://127.0.0.1:11434",
        },
      ];
    }
    return models.map((m) => ({
      id: `ollama:${m.name}`,
      kind: "ollama" as const,
      label: `Ollama · ${m.name}`,
      model: m.name,
      available: true,
      reason: "本地运行中（小模型建议仅用于提取/辅助）",
      baseUrl: "http://127.0.0.1:11434",
    }));
  } catch {
    return [];
  }
}

function detectEnvApis(): LlmProviderInfo[] {
  const candidates: Array<{
    id: string;
    env: string;
    label: string;
    kind: "openai_compatible" | "anthropic";
    baseUrl: string;
    model: string;
  }> = [
    {
      id: "env:openai",
      env: "OPENAI_API_KEY",
      label: "OpenAI API (环境变量)",
      kind: "openai_compatible",
      baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      model: process.env.OPENAI_MODEL || "gpt-5",
    },
    {
      id: "env:deepseek",
      env: "DEEPSEEK_API_KEY",
      label: "DeepSeek API (环境变量)",
      kind: "openai_compatible",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    },
    {
      id: "env:ark",
      env: "ARK_API_KEY",
      label: "豆包 Ark API (环境变量)",
      kind: "openai_compatible",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: process.env.ARK_MODEL || "doubao-seed-1-6",
    },
    {
      id: "env:anthropic",
      env: "ANTHROPIC_API_KEY",
      label: "Anthropic Claude API (环境变量)",
      kind: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
    },
  ];

  return candidates.map((c) => {
    const present = Boolean(process.env[c.env]?.trim());
    return {
      id: c.id,
      kind: c.kind,
      label: c.label,
      model: c.model,
      available: present,
      reason: present ? `已检测到 ${c.env}` : `未设置 ${c.env}`,
      baseUrl: c.baseUrl,
      envKeyName: c.env,
    };
  });
}

async function detectClaude(): Promise<LlmProviderInfo> {
  const cmd = process.platform === "win32" ? "claude.cmd" : "claude";
  let available = false;
  let reason = "未检测到 claude 命令";
  try {
    const res = await execFileAsync(cmd, ["--version"], {
      timeout: 2000,
      shell: process.platform === "win32",
      windowsHide: true,
    });
    available = true;
    const ver = (res.stdout || res.stderr || "").trim();
    reason = ver ? `CLI 就绪 (${ver.slice(0, 48)})` : "Claude CLI 就绪";
  } catch {
    available = false;
  }
  return {
    id: "claude",
    kind: "claude",
    label: "Claude Code CLI (claude)",
    model: "claude-sonnet-4-5",
    available,
    reason,
  };
}

export async function discoverLlmProviders(opts?: { force?: boolean }): Promise<LlmDiscoverySnapshot> {
  if (!opts?.force && cachedDiscovery && Date.now() - cachedDiscovery.ts <= DISCOVERY_CACHE_TTL_MS) {
    return cachedDiscovery.snapshot;
  }
  if (!opts?.force && inFlightDiscovery) {
    return inFlightDiscovery;
  }

  const runProbe = async (): Promise<LlmDiscoverySnapshot> => {
    const [codex, claude, antigravity, ollamaList] = await Promise.all([
      detectCodex(),
      detectClaude(),
      detectAntigravity(),
      detectOllama(),
    ]);
    const envApis = detectEnvApis();
    const cfg = readCustomConfigs();

    const customList: LlmProviderInfo[] = cfg.custom.map((item) => ({
      id: item.id,
      kind: item.kind,
      label: `${item.label} (${item.model})`,
      model: item.model,
      available: Boolean(item.apiKey.trim() && item.baseUrl.trim()),
      reason: "自定义 API 配置",
      baseUrl: item.baseUrl,
    }));

    const providers: LlmProviderInfo[] = [codex, claude, antigravity, ...customList, ...envApis, ...ollamaList];

    const selectedOk =
      Boolean(cfg.selectedId) && providers.some((p) => p.id === cfg.selectedId && p.available);
    const firstAvail = providers.find((p) => p.available);
    const selectedId = selectedOk && cfg.selectedId ? cfg.selectedId : (firstAvail ? firstAvail.id : "codex");

    const snapshot: LlmDiscoverySnapshot = {
      updatedAt: new Date().toISOString(),
      selectedId,
      providers,
    };

    try {
      fs.mkdirSync(getConfigDir(), { recursive: true });
      fs.writeFileSync(getProvidersSnapshotPath(), JSON.stringify(snapshot, null, 2), "utf-8");
    } catch {
      // ignore write failure in restricted envs
    }

    cachedDiscovery = { ts: Date.now(), snapshot };
    return snapshot;
  };

  if (opts?.force) {
    return runProbe();
  }

  inFlightDiscovery = runProbe().finally(() => {
    inFlightDiscovery = null;
  });
  return inFlightDiscovery;
}

export async function getLlmSnapshot(): Promise<LlmDiscoverySnapshot> {
  if (cachedDiscovery && Date.now() - cachedDiscovery.ts <= DISCOVERY_CACHE_TTL_MS) {
    return cachedDiscovery.snapshot;
  }
  const p = getProvidersSnapshotPath();
  if (fs.existsSync(p)) {
    try {
      const snap = JSON.parse(fs.readFileSync(p, "utf-8")) as LlmDiscoverySnapshot;
      cachedDiscovery = { ts: Date.now(), snapshot: snap };
      return snap;
    } catch {
      // fall through
    }
  }
  return discoverLlmProviders();
}

export async function selectLlmProvider(selectedId: string): Promise<LlmDiscoverySnapshot> {
  const cfg = readCustomConfigs();
  cfg.selectedId = selectedId;
  writeCustomConfigs(cfg);
  const current = await getLlmSnapshot();
  const valid = current.providers.some((p) => p.id === selectedId && p.available);
  if (valid || current.providers.some((p) => p.id === selectedId)) {
    const patched: LlmDiscoverySnapshot = {
      ...current,
      selectedId,
      updatedAt: new Date().toISOString(),
    };
    try {
      fs.mkdirSync(getConfigDir(), { recursive: true });
      fs.writeFileSync(getProvidersSnapshotPath(), JSON.stringify(patched, null, 2), "utf-8");
    } catch {
      // ignore
    }
    cachedDiscovery = { ts: Date.now(), snapshot: patched };
    return patched;
  }
  return discoverLlmProviders({ force: true });
}

export async function upsertCustomLlmProvider(input: CustomLlmConfig): Promise<LlmDiscoverySnapshot> {
  const cfg = readCustomConfigs();
  const idx = cfg.custom.findIndex((c) => c.id === input.id);
  if (idx >= 0) cfg.custom[idx] = input;
  else cfg.custom.push(input);
  cfg.selectedId = input.id;
  writeCustomConfigs(cfg);
  return discoverLlmProviders({ force: true });
}

export function resolveProviderSecret(providerId: string): {
  provider: LlmProviderInfo | null;
  apiKey?: string;
} {
  const cfg = readCustomConfigs();
  const custom = cfg.custom.find((c) => c.id === providerId);
  if (custom) {
    return {
      provider: {
        id: custom.id,
        kind: custom.kind,
        label: custom.label,
        model: custom.model,
        available: true,
        baseUrl: custom.baseUrl,
      },
      apiKey: custom.apiKey,
    };
  }
  if (providerId === "env:openai" && process.env.OPENAI_API_KEY) {
    return {
      provider: {
        id: providerId,
        kind: "openai_compatible",
        label: "OpenAI API",
        model: process.env.OPENAI_MODEL || "gpt-5",
        available: true,
        baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      },
      apiKey: process.env.OPENAI_API_KEY,
    };
  }
  if (providerId === "env:deepseek" && process.env.DEEPSEEK_API_KEY) {
    return {
      provider: {
        id: providerId,
        kind: "openai_compatible",
        label: "DeepSeek API",
        model: "deepseek-chat",
        available: true,
        baseUrl: "https://api.deepseek.com/v1",
      },
      apiKey: process.env.DEEPSEEK_API_KEY,
    };
  }
  if (providerId === "env:ark" && process.env.ARK_API_KEY) {
    return {
      provider: {
        id: providerId,
        kind: "openai_compatible",
        label: "豆包 Ark API",
        model: process.env.ARK_MODEL || "doubao-seed-1-6",
        available: true,
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      },
      apiKey: process.env.ARK_API_KEY,
    };
  }
  if (providerId === "env:anthropic" && process.env.ANTHROPIC_API_KEY) {
    return {
      provider: {
        id: providerId,
        kind: "anthropic",
        label: "Anthropic Claude API",
        model: "claude-sonnet-4-5",
        available: true,
        baseUrl: "https://api.anthropic.com",
      },
      apiKey: process.env.ANTHROPIC_API_KEY,
    };
  }
  return { provider: null };
}
