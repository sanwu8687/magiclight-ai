import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getStudioDataDir, type StudioDb } from "./db.js";
import {
  discoverLlmProviders,
  getLlmSnapshot,
  selectLlmProvider,
  upsertCustomLlmProvider,
} from "./llm-discovery.js";
import { sseHub } from "./sse.js";
import { loadStudioSettings, updateStudioSettings } from "./studio-settings.js";
import type {
  AiEngineCostTier,
  AiEngineSafeItem,
  AiEngineStatus,
  AiEngineType,
  EngineCenterOverview,
  EngineTestResult,
  HardwareProfile,
  LlmProviderInfo,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface AiEngineDbRow {
  id: string;
  engine_type: AiEngineType;
  name: string;
  protocol: string;
  base_url: string;
  model_name: string;
  api_key: string;
  api_key_masked: string;
  has_api_key: number;
  is_local: number;
  is_active: number;
  is_builtin: number;
  cost_tier: AiEngineCostTier;
  status: AiEngineStatus;
  last_tested_at: string | null;
  last_error: string | null;
  extra_config_json: string;
  created_at: string;
  updated_at: string;
}

interface DefaultEngineSeed {
  id: string;
  engine_type: AiEngineType;
  name: string;
  protocol: string;
  base_url: string;
  model_name: string;
  is_local: boolean;
  cost_tier: AiEngineCostTier;
  extra_config: Record<string, unknown>;
}

const DEFAULT_ENGINE_SEEDS: DefaultEngineSeed[] = [
  // ==================== 1. LLM 文本大模型 ====================
  {
    id: "cli_codex",
    engine_type: "llm",
    name: "Codex CLI (本机订阅直连)",
    protocol: "codex-cli",
    base_url: "",
    model_name: "gpt-5",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      provider_id: "codex",
      badge: "本机工具 · 优先",
      description: "自动读取本机 ~/.codex/config.toml，直接利用账号订阅额度策划分镜与提示词",
    },
  },
  {
    id: "cli_claude",
    engine_type: "llm",
    name: "Claude Code CLI (本机工具)",
    protocol: "claude-cli",
    base_url: "",
    model_name: "claude-sonnet-4-5",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      provider_id: "claude",
      badge: "本机工具",
      description: "自动检测本机 claude 命令与登录态（或搭配 ANTHROPIC_API_KEY 使用）",
    },
  },
  {
    id: "cli_antigravity",
    engine_type: "llm",
    name: "Antigravity CLI (agy 本机直连)",
    protocol: "antigravity-cli",
    base_url: "",
    model_name: "agy-default",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      provider_id: "antigravity",
      badge: "本机工具",
      description: "通过本机 Antigravity CLI 驱动策划与提示词生成",
    },
  },
  {
    id: "ollama_local",
    engine_type: "llm",
    name: "Ollama 本地文本大模型",
    protocol: "ollama",
    base_url: "http://127.0.0.1:11434",
    model_name: "qwen2.5:7b-instruct",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      deploy_id: "ollama_qwen25_7b",
      vram_req_mb: 5200,
      description: "零费用完全离线运行，支持国内 ModelScope 镜像一键部署",
    },
  },
  {
    id: "deepseek_chat",
    engine_type: "llm",
    name: "DeepSeek V3 / Chat",
    protocol: "openai-compatible",
    base_url: "https://api.deepseek.com/v1",
    model_name: "deepseek-chat",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      pricing: "约 ¥2 / ¥8 每百万 tokens（性价比极高）",
      env_hint: "DEEPSEEK_API_KEY",
      docs_url: "https://platform.deepseek.com/",
    },
  },
  {
    id: "volcengine_ark_llm",
    engine_type: "llm",
    name: "火山引擎方舟 · 豆包 Seed 1.6",
    protocol: "openai-compatible",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    model_name: "doubao-seed-1-6",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      pricing: "国内直连低延迟，中文短剧表现优异",
      env_hint: "ARK_API_KEY",
    },
  },
  {
    id: "dashscope_qwen_plus",
    engine_type: "llm",
    name: "阿里云百炼 · Qwen Plus",
    protocol: "openai-compatible",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model_name: "qwen-plus",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      pricing: "约 ¥0.8 / ¥2 每百万 tokens",
      env_hint: "DASHSCOPE_API_KEY",
    },
  },
  {
    id: "openrouter_default",
    engine_type: "llm",
    name: "OpenRouter (Gemini / Claude / GPT 聚合)",
    protocol: "openai-compatible",
    base_url: "https://openrouter.ai/api/v1",
    model_name: "google/gemini-2.5-flash",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      pricing: "按需切换全球主流大模型",
      env_hint: "OPENROUTER_API_KEY",
    },
  },
  {
    id: "openai_gpt5",
    engine_type: "llm",
    name: "OpenAI Official (GPT-5 / 4.1)",
    protocol: "openai-compatible",
    base_url: "https://api.openai.com/v1",
    model_name: "gpt-5",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      env_hint: "OPENAI_API_KEY",
    },
  },
  {
    id: "anthropic_claude",
    engine_type: "llm",
    name: "Anthropic Claude API",
    protocol: "anthropic",
    base_url: "https://api.anthropic.com",
    model_name: "claude-sonnet-4-5",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      env_hint: "ANTHROPIC_API_KEY",
    },
  },

  // ==================== 2. VLM 视觉反推引擎 ====================
  {
    id: "vlm_antigravity_video",
    engine_type: "vlm",
    name: "Antigravity CLI · 极简视频直看直听 (Gemini 4)",
    protocol: "antigravity-video",
    base_url: "",
    model_name: "gemini-4-hydrogen-low",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      vision_mode: "direct_video",
      description:
        "将参考视频压制为 360p·1fps 极简 MP4（~0.5MB），直发本机已登录 Antigravity CLI 同步识别画面、运镜与原声台词（零额外 API 费用）",
    },
  },
  {
    id: "vlm_gemini_api_video",
    engine_type: "vlm",
    name: "Google Gemini 2.5 Flash (原生视频极省档)",
    protocol: "gemini",
    base_url: "https://generativelanguage.googleapis.com",
    model_name: "gemini-2.5-flash",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      vision_mode: "direct_video",
      env_hint: "GEMINI_API_KEY",
      description: "原生音画同步视频理解，低分辨率档每秒仅约 100 tokens（30 秒视频约 3,000 tokens）",
    },
  },
  {
    id: "vlm_openrouter_video",
    engine_type: "vlm",
    name: "OpenRouter · Gemini 2.5 Flash (原生视频)",
    protocol: "openai-compatible",
    base_url: "https://openrouter.ai/api/v1",
    model_name: "google/gemini-2.5-flash",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      vision_mode: "direct_video",
      env_hint: "OPENROUTER_API_KEY",
      description: "通过 OpenRouter video_url Base64 直发极简 MP4 进行音画视频反推",
    },
  },
  {
    id: "vlm_codex_cli",
    engine_type: "vlm",
    name: "Codex 多模态直连看图",
    protocol: "codex-cli",
    base_url: "",
    model_name: "codex-vision",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      vision_mode: "codex",
      description: "使用本机已登录的 Codex 直接读取视频三帧条图反推镜头语言",
    },
  },
  {
    id: "vlm_ollama_qwen25vl_3b",
    engine_type: "vlm",
    name: "Ollama Qwen2.5-VL 3B (轻量本地视觉)",
    protocol: "ollama",
    base_url: "http://127.0.0.1:11434",
    model_name: "qwen2.5vl:3b",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      vision_mode: "ollama_local",
      deploy_id: "ollama_qwen25vl_3b",
      vram_req_mb: 3500,
      description: "4~6GB 显存首选，支持 ModelScope 国内镜像一键拉取",
    },
  },
  {
    id: "vlm_ollama_qwen25vl_7b",
    engine_type: "vlm",
    name: "Ollama Qwen2.5-VL 7B (高精度本地视觉)",
    protocol: "ollama",
    base_url: "http://127.0.0.1:11434",
    model_name: "qwen2.5vl:7b",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      vision_mode: "ollama_local",
      deploy_id: "ollama_qwen25vl_7b",
      vram_req_mb: 7500,
      description: "8GB+ 显存推荐，画面细节与运镜识别准确率极高",
    },
  },
  {
    id: "vlm_hybrid_ollama_cli",
    engine_type: "vlm",
    name: "本地 Ollama 看图 + CLI 大模型统筹（混合）",
    protocol: "hybrid-ollama-cli",
    base_url: "http://127.0.0.1:11434",
    model_name: "qwen2.5vl:3b",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      vision_mode: "hybrid_local_ollama",
      deploy_id: "ollama_qwen25vl_3b",
      vram_req_mb: 3500,
      description: "本地免费看图记笔记 + 主力文本 LLM 输出严谨 JSON 分镜（最稳妥组合）",
    },
  },
  {
    id: "vlm_volcengine_ark",
    engine_type: "vlm",
    name: "火山引擎方舟 · Doubao Vision Pro",
    protocol: "openai-compatible",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    model_name: "doubao-1-5-vision-pro-32k-250115",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      description: "国内高速云端视觉/视频通道，支持极简 MP4 video_url + fps 直发反推",
      env_hint: "ARK_API_KEY",
    },
  },
  {
    id: "vlm_dashscope_vl",
    engine_type: "vlm",
    name: "阿里云百炼 · Qwen-VL Max",
    protocol: "openai-compatible",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model_name: "qwen-vl-max-latest",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      description: "国内高速云端视觉/视频通道，支持极简 MP4 video_url + fps 直发反推",
      env_hint: "DASHSCOPE_API_KEY",
    },
  },

  // ==================== 3. ASR 语音识别转写 ====================
  {
    id: "asr_faster_whisper_local",
    engine_type: "asr",
    name: "Faster-Whisper 本地离线识别",
    protocol: "python-faster-whisper",
    base_url: "",
    model_name: "small",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      deploy_id: "faster_whisper_small",
      vram_req_mb: 1200,
      description: "免费本地中英印尼等多语种台词转写，支持清华大学镜像 + hf-mirror 一键安装",
    },
  },
  {
    id: "asr_openai_whisper",
    engine_type: "asr",
    name: "OpenAI Whisper API (云端)",
    protocol: "openai-whisper",
    base_url: "https://api.openai.com/v1",
    model_name: "whisper-1",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      description: "适合本机未安装 Python / Whisper 时的云端音频转写通道",
      env_hint: "OPENAI_API_KEY",
    },
  },

  // ==================== 4. IMAGE 补图 / 定妆 / 首帧生成 ====================
  {
    id: "img_dreamina_cli",
    engine_type: "image",
    name: "即梦 CLI 生图（Seedream · 同账号画布直出）",
    protocol: "dreamina-cli",
    base_url: "",
    model_name: "dreamina-seedream",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      engine_choice: "dreamina_cli",
      description: "复用已登录即梦账号积分，直接生成素材并绑定到当前即梦画布",
    },
  },
  {
    id: "img_volcengine_ark_seedream",
    engine_type: "image",
    name: "火山引擎方舟 · Seedream 4.5 API",
    protocol: "ark-images",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    model_name: "doubao-seedream-4-5-251128",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      engine_choice: "ark_seedream",
      description: "高速独立 API 生图通道（需配置火山方舟 ARK_API_KEY）",
      env_hint: "ARK_API_KEY",
    },
  },
  {
    id: "img_auto_hybrid",
    engine_type: "image",
    name: "智能自动切换 (方舟优先 → 即梦兜底)",
    protocol: "hybrid-auto",
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    model_name: "auto",
    is_local: false,
    cost_tier: "paid",
    extra_config: {
      engine_choice: "auto",
      description: "已配 ARK_API_KEY 时走方舟高速出图，否则自动回退到即梦 CLI",
    },
  },

  // ==================== 5. RUNTIME 本机视频/媒体运行时 ====================
  {
    id: "rt_dreamina_canvas_cli",
    engine_type: "runtime",
    name: "即梦 Dreamina-Canvas CLI 运行时",
    protocol: "dreamina-cli",
    base_url: "",
    model_name: "dreamina_happywan / 480P",
    is_local: true,
    cost_tier: "quota",
    extra_config: {
      description: "负责推送画布草稿、提交视频抽卡任务与自动回拉成片",
    },
  },
  {
    id: "rt_ffmpeg_local",
    engine_type: "runtime",
    name: "FFmpeg 媒体拉片与粗剪合成引擎",
    protocol: "ffmpeg-cli",
    base_url: "",
    model_name: "ffmpeg",
    is_local: true,
    cost_tier: "free",
    extra_config: {
      description: "负责参考视频抽帧条图、音轨提取与最终时间线合片",
    },
  },
];

export function maskApiKey(rawKey?: string | null): string {
  const clean = (rawKey || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}...${clean.slice(-4)}`;
}

function sanitizeErrorMsg(err: unknown, secret?: string): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (secret && secret.trim().length > 4) {
    msg = msg.split(secret.trim()).join("***");
  }
  return msg;
}

async function execProbe(
  cmd: string,
  args: string[],
  timeoutMs = 1800,
  useShell = false,
): Promise<{ ok: boolean; stdout: string; error?: string }> {
  try {
    const res = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      shell: useShell && process.platform === "win32",
      windowsHide: true,
    });
    return { ok: true, stdout: (res.stdout || res.stderr || "").trim() };
  } catch (e) {
    return { ok: false, stdout: "", error: e instanceof Error ? e.message : String(e) };
  }
}

let cachedHardware: { at: number; profile: HardwareProfile } | null = null;

export function invalidateHardwareCache(): void {
  cachedHardware = null;
}

export async function detectHardwareProfile(opts?: {
  force?: boolean;
  skipSlowProbes?: boolean;
}): Promise<HardwareProfile> {
  if (!opts?.force && cachedHardware && Date.now() - cachedHardware.at < 15_000) {
    return cachedHardware.profile;
  }

  const settings = loadStudioSettings();
  const cpus = os.cpus();
  const ramTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const ramFreeMb = Math.round(os.freemem() / (1024 * 1024));

  let diskFreeMb: number | null = null;
  try {
    const dataDir = getStudioDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync(dataDir);
      diskFreeMb = Math.round((Number(st.bavail) * Number(st.bsize)) / (1024 * 1024));
    }
  } catch {
    diskFreeMb = null;
  }

  if (opts?.skipSlowProbes) {
    const profile: HardwareProfile = {
      detected_at: new Date().toISOString(),
      platform: os.platform(),
      cpu_model: cpus[0]?.model || "CPU",
      cpu_cores: cpus.length,
      ram_total_mb: ramTotalMb,
      ram_free_mb: ramFreeMb,
      gpu_name: null,
      vram_total_mb: null,
      vram_free_mb: null,
      vram_tier: "none",
      disk_free_mb: diskFreeMb,
      ollama_installed: false,
      ollama_running: false,
      ollama_models: [],
      python_available: false,
      faster_whisper_installed: false,
      ffmpeg_available: false,
      recommended_vlm_note: "快速模式未探测本机 GPU",
    };
    return profile;
  }

  const ollamaCheck = (async () => {
    const binProbe = await execProbe("ollama", ["--version"], 1200);
    let running = false;
    let models: string[] = [];
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1100);
      const resp = await fetch("http://127.0.0.1:11434/api/tags", { signal: ctrl.signal });
      clearTimeout(timer);
      if (resp.ok) {
        running = true;
        const json = (await resp.json()) as { models?: Array<{ name?: string }> };
        models = (json.models || []).map((m) => String(m.name || "")).filter(Boolean);
      }
    } catch {
      running = false;
    }
    return { installed: binProbe.ok || running, running, models };
  })();

  const pythonWhisperCheck = (async () => {
    const py = await execProbe(
      "python",
      ["-c", "import importlib.util; print('1' if importlib.util.find_spec('faster_whisper') else '0')"],
      1800,
    );
    return {
      pythonAvailable: py.ok,
      fasterWhisperInstalled: py.ok && py.stdout.trim().endsWith("1"),
    };
  })();

  const [gpuRes, ollamaRes, pyRes, ffmpegRes] = await Promise.all([
    execProbe(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
      1800,
    ),
    ollamaCheck,
    pythonWhisperCheck,
    execProbe(settings.ffmpegPath || "ffmpeg", ["-version"], 1200),
  ]);

  let gpuName: string | null = null;
  let vramTotalMb: number | null = null;
  let vramFreeMb: number | null = null;
  if (gpuRes.ok && gpuRes.stdout) {
    const firstLine = gpuRes.stdout.split(/\r?\n/)[0] || "";
    const parts = firstLine.split(",").map((p) => p.trim());
    if (parts.length >= 2) {
      gpuName = parts[0] || null;
      const tot = Number(parts[1]);
      const free = Number(parts[2]);
      if (Number.isFinite(tot) && tot > 0) vramTotalMb = Math.round(tot);
      if (Number.isFinite(free) && free >= 0) vramFreeMb = Math.round(free);
    }
  }

  let vramTier: HardwareProfile["vram_tier"] = "none";
  let recommendedNote = "未检测到 NVIDIA 独立显卡，建议视觉反推使用「Codex 直连」或云端方舟 Vision API；ASR 可使用 CPU int8 Faster-Whisper。";
  if (vramTotalMb !== null) {
    if (vramTotalMb >= 12000) {
      vramTier = "high(>=12GB)";
      recommendedNote = `检测到 ${gpuName || "NVIDIA GPU"} (${vramTotalMb} MB)，可流畅运行本地 Qwen2.5-VL 7B + Faster-Whisper。`;
    } else if (vramTotalMb >= 6000) {
      vramTier = "mid(6-12GB)";
      recommendedNote = `检测到 ${gpuName || "NVIDIA GPU"} (${vramTotalMb} MB)，推荐本地 Qwen2.5-VL 3B（或 7B Q4）+ 混合模式看图。`;
    } else {
      vramTier = "low(<6GB)";
      recommendedNote = `检测到 ${gpuName || "NVIDIA GPU"} (${vramTotalMb} MB 显存较小)，建议部署 Qwen2.5-VL 3B 或使用云端 VLM / Codex 看图。`;
    }
  }

  const profile: HardwareProfile = {
    detected_at: new Date().toISOString(),
    platform: os.platform(),
    cpu_model: cpus[0]?.model || "CPU",
    cpu_cores: cpus.length,
    ram_total_mb: ramTotalMb,
    ram_free_mb: ramFreeMb,
    gpu_name: gpuName,
    vram_total_mb: vramTotalMb,
    vram_free_mb: vramFreeMb,
    vram_tier: vramTier,
    disk_free_mb: diskFreeMb,
    ollama_installed: ollamaRes.installed,
    ollama_running: ollamaRes.running,
    ollama_models: ollamaRes.models,
    python_available: pyRes.pythonAvailable,
    faster_whisper_installed: pyRes.fasterWhisperInstalled,
    ffmpeg_available: ffmpegRes.ok,
    recommended_vlm_note: recommendedNote,
  };

  cachedHardware = { at: Date.now(), profile };
  return profile;
}

function normalizeExtraConfig(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function seedDefaultAiEngines(db: StudioDb): void {
  const settings = loadStudioSettings();

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO ai_engines (
      id, engine_type, name, protocol, base_url, model_name,
      api_key, api_key_masked, has_api_key, is_local, is_active,
      is_builtin, cost_tier, status, extra_config_json
    ) VALUES (?, ?, ?, ?, ?, ?, '', '', 0, ?, 0, 1, ?, ?, ?)`,
  );

  for (const seed of DEFAULT_ENGINE_SEEDS) {
    const initStatus: AiEngineStatus = seed.is_local ? "READY" : "NOT_CONFIGURED";
    insertStmt.run(
      seed.id,
      seed.engine_type,
      seed.name,
      seed.protocol,
      seed.base_url,
      seed.model_name,
      seed.is_local ? 1 : 0,
      seed.cost_tier,
      initStatus,
      JSON.stringify(seed.extra_config),
    );
  }

  // Migrate legacy ARK key from studio-settings.json if target has no key yet
  const legacyArkKey = (settings.arkApiKey || process.env.ARK_API_KEY || "").trim();
  if (legacyArkKey) {
    const masked = maskApiKey(legacyArkKey);
    for (const targetId of ["img_volcengine_ark_seedream", "vlm_volcengine_ark", "volcengine_ark_llm"]) {
      const existing = db
        .prepare("SELECT id, has_api_key FROM ai_engines WHERE id = ?")
        .get(targetId) as { id: string; has_api_key: number } | undefined;
      if (existing && !existing.has_api_key) {
        db.prepare(
          `UPDATE ai_engines
           SET api_key = ?, api_key_masked = ?, has_api_key = 1,
               status = CASE WHEN is_active = 1 THEN 'ACTIVE' ELSE 'READY' END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        ).run(legacyArkKey, masked, targetId);
      }
    }
    if (settings.arkImageModel) {
      db.prepare("UPDATE ai_engines SET model_name = ? WHERE id = 'img_volcengine_ark_seedream'").run(
        settings.arkImageModel,
      );
    }
    if (settings.arkApiBaseUrl) {
      db.prepare(
        "UPDATE ai_engines SET base_url = ? WHERE id IN ('img_volcengine_ark_seedream', 'vlm_volcengine_ark', 'volcengine_ark_llm')",
      ).run(settings.arkApiBaseUrl);
    }
  }

  // Migrate env API keys cleanly if DB rows aren't configured yet
  const envSeedMappings: Array<{ id: string; envName: string }> = [
    { id: "deepseek_chat", envName: "DEEPSEEK_API_KEY" },
    { id: "dashscope_qwen_plus", envName: "DASHSCOPE_API_KEY" },
    { id: "vlm_dashscope_vl", envName: "DASHSCOPE_API_KEY" },
    { id: "openrouter_default", envName: "OPENROUTER_API_KEY" },
    { id: "openai_gpt5", envName: "OPENAI_API_KEY" },
    { id: "asr_openai_whisper", envName: "OPENAI_API_KEY" },
    { id: "anthropic_claude", envName: "ANTHROPIC_API_KEY" },
  ];
  for (const m of envSeedMappings) {
    const val = (process.env[m.envName] || "").trim();
    if (!val) continue;
    const row = db
      .prepare("SELECT has_api_key FROM ai_engines WHERE id = ?")
      .get(m.id) as { has_api_key: number } | undefined;
    if (row && !row.has_api_key) {
      db.prepare(
        `UPDATE ai_engines
         SET api_key = ?, api_key_masked = ?, has_api_key = 1,
             status = CASE WHEN is_active = 1 THEN 'ACTIVE' ELSE 'READY' END
         WHERE id = ?`,
      ).run(val, maskApiKey(val), m.id);
    }
  }

  // Migrate custom LLM configs from config/llm_custom.json if present
  const customFile = path.join(getStudioDataDir(), "config", "llm_custom.json");
  let legacySelectedProvider = settings.defaultLlmProviderId || "codex";
  if (fs.existsSync(customFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(customFile, "utf-8")) as {
        selectedId?: string;
        custom?: Array<{
          id?: string;
          label?: string;
          kind?: string;
          baseUrl?: string;
          apiKey?: string;
          model?: string;
        }>;
      };
      if (raw.selectedId) legacySelectedProvider = raw.selectedId;
      for (const c of raw.custom || []) {
        if (!c?.id || !c?.baseUrl) continue;
        const engineId = c.id.startsWith("custom_") || c.id.includes(":") ? c.id : `custom_${c.id}`;
        const existingEngine = db
          .prepare("SELECT id FROM ai_engines WHERE id = ? OR id = ?")
          .get(c.id, engineId) as { id: string } | undefined;
        if (!existingEngine) {
          const hasKey = Boolean(c.apiKey?.trim());
          db.prepare(
            `INSERT INTO ai_engines (
              id, engine_type, name, protocol, base_url, model_name,
              api_key, api_key_masked, has_api_key, is_local, is_active,
              is_builtin, cost_tier, status, extra_config_json
            ) VALUES (?, 'llm', ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'paid', ?, ?)`,
          ).run(
            engineId,
            c.label || c.model || c.id,
            c.kind === "anthropic" ? "anthropic" : "openai-compatible",
            c.baseUrl,
            c.model || "gpt-4.1",
            c.apiKey || "",
            maskApiKey(c.apiKey),
            hasKey ? 1 : 0,
            hasKey ? "READY" : "NOT_CONFIGURED",
            JSON.stringify({ migrated_provider_id: c.id }),
          );
        }
      }
    } catch {
      // ignore invalid legacy JSON
    }
  }

  // Ensure each engine_type has 1 initial active row if none is currently active
  const ensureActiveForType = (type: AiEngineType, preferredId: string) => {
    const activeCount = (
      db.prepare("SELECT COUNT(*) AS cnt FROM ai_engines WHERE engine_type = ? AND is_active = 1").get(type) as {
        cnt: number;
      }
    ).cnt;
    if (activeCount > 0) return;
    const candidate =
      (db.prepare("SELECT id FROM ai_engines WHERE id = ? AND engine_type = ?").get(preferredId, type) as
        | { id: string }
        | undefined) ||
      (db.prepare("SELECT id FROM ai_engines WHERE engine_type = ? ORDER BY is_local DESC, id ASC LIMIT 1").get(type) as
        | { id: string }
        | undefined);
    if (candidate) {
      db.prepare("UPDATE ai_engines SET is_active = 1, status = 'ACTIVE' WHERE id = ?").run(candidate.id);
    }
  };

  let initialLlmId = "cli_codex";
  if (legacySelectedProvider === "antigravity") initialLlmId = "cli_antigravity";
  else if (legacySelectedProvider === "claude") initialLlmId = "cli_claude";
  else if (legacySelectedProvider.startsWith("ollama:")) initialLlmId = "ollama_local";
  else if (legacySelectedProvider) {
    const mapped = db
      .prepare("SELECT id FROM ai_engines WHERE id = ? OR id = ?")
      .get(legacySelectedProvider, `custom_${legacySelectedProvider}`) as { id: string } | undefined;
    if (mapped) initialLlmId = mapped.id;
  }

  let initialImgId = "img_dreamina_cli";
  if (settings.imageGenEngine === "ark_seedream") initialImgId = "img_volcengine_ark_seedream";
  else if (settings.imageGenEngine === "auto") initialImgId = "img_auto_hybrid";

  ensureActiveForType("llm", initialLlmId);
  ensureActiveForType("vlm", "vlm_codex_cli");
  ensureActiveForType("asr", "asr_faster_whisper_local");
  ensureActiveForType("image", initialImgId);
  ensureActiveForType("runtime", "rt_dreamina_canvas_cli");
}

function computeVramFit(
  row: AiEngineDbRow,
  extra: Record<string, unknown>,
  hw: HardwareProfile,
): AiEngineSafeItem["vram_fit"] {
  if (!row.is_local) return "cloud";
  const reqMb = Number(extra.vram_req_mb || 0);
  if (!reqMb) return "fit";
  if (hw.vram_total_mb === null) return "insufficient";
  if (hw.vram_total_mb >= reqMb) return "fit";
  if (hw.vram_total_mb >= reqMb * 0.72) return "tight";
  return "insufficient";
}

function modelMatchesOllamaList(requestedModel: string, installedModels: string[]): boolean {
  const cleanReq = requestedModel.trim().toLowerCase();
  if (!cleanReq || installedModels.length === 0) return false;
  return installedModels.some((m) => {
    const lm = m.toLowerCase();
    return lm === cleanReq || lm.startsWith(`${cleanReq}:`) || lm.includes(cleanReq.replace(":", ""));
  });
}

function evaluateRowAvailability(
  row: AiEngineDbRow,
  extra: Record<string, unknown>,
  hw: HardwareProfile,
  llmProviders: Map<string, LlmProviderInfo>,
  runtimeFlags: { claudeCliOk: boolean; dreaminaBinOk: boolean; arkSeedreamHasKey: boolean },
): { available: boolean; reason: string; effectiveStatus: AiEngineStatus } {
  if (row.protocol === "codex-cli") {
    const p = llmProviders.get("codex");
    const avail = Boolean(p?.available);
    return {
      available: avail,
      reason: p?.reason || (avail ? "Codex CLI 在线" : "未检测到 codex 命令"),
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "ONLINE" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "antigravity-cli" || row.protocol === "antigravity-video") {
    const p = llmProviders.get("antigravity");
    const avail = Boolean(p?.available);
    return {
      available: avail,
      reason: p?.reason || (avail ? "Antigravity CLI 在线" : "未检测到 agy 命令"),
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "ONLINE" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "claude-cli") {
    const avail = runtimeFlags.claudeCliOk;
    return {
      available: avail,
      reason: avail ? "已检测到本机 claude CLI" : "本机未安装或未配置 claude CLI",
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "ONLINE" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "ollama" || row.protocol === "hybrid-ollama-cli") {
    if (!hw.ollama_installed) {
      return {
        available: false,
        reason: "未检测到 Ollama，可在右侧点「一键部署」安装/引导",
        effectiveStatus: row.is_active ? "ACTIVE" : "NOT_CONFIGURED",
      };
    }
    if (!hw.ollama_running) {
      return {
        available: false,
        reason: "Ollama 已安装但服务未启动 (127.0.0.1:11434)",
        effectiveStatus: row.is_active ? "ACTIVE" : "ERROR",
      };
    }
    const matched = modelMatchesOllamaList(row.model_name, hw.ollama_models);
    return {
      available: matched,
      reason: matched
        ? `Ollama 在线，模型 ${row.model_name} 已就绪`
        : `Ollama 在线，但尚未拉取 ${row.model_name}（可点一键部署）`,
      effectiveStatus: row.is_active ? "ACTIVE" : matched ? "READY" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "python-faster-whisper") {
    const avail = hw.faster_whisper_installed;
    return {
      available: avail,
      reason: avail ? "Faster-Whisper Python 包已就绪（本地免费转写）" : "缺少 faster-whisper（可点一键部署）",
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "READY" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "dreamina-cli") {
    const avail = runtimeFlags.dreaminaBinOk;
    return {
      available: avail,
      reason: avail ? "即梦 CLI 已就绪" : "未检测到 dreamina-canvas CLI",
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "READY" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "ffmpeg-cli") {
    const avail = hw.ffmpeg_available;
    return {
      available: avail,
      reason: avail ? "FFmpeg 已就绪" : "未检测到 FFmpeg",
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "READY" : "NOT_CONFIGURED",
    };
  }
  if (row.protocol === "hybrid-auto") {
    const avail = runtimeFlags.dreaminaBinOk || runtimeFlags.arkSeedreamHasKey;
    return {
      available: avail,
      reason: avail
        ? "优先使用方舟 API，缺 Key 时自动回退到即梦 CLI"
        : "未检测到即梦 CLI 且未配置 ARK_API_KEY",
      effectiveStatus: row.is_active ? "ACTIVE" : avail ? "READY" : "NOT_CONFIGURED",
    };
  }

  // Cloud API protocols
  const hasKey = Boolean(row.has_api_key && row.api_key.trim());
  return {
    available: hasKey,
    reason: hasKey
      ? row.last_error
        ? `上次检测失败: ${row.last_error}`
        : `已配置密钥 (${row.api_key_masked || "****"})`
      : `请配置 ${String(extra.env_hint || "API Key")} 后测试连通并激活`,
    effectiveStatus:
      row.status === "ERROR"
        ? "ERROR"
        : row.is_active
          ? "ACTIVE"
          : row.status === "ONLINE" && hasKey
            ? "ONLINE"
            : hasKey
              ? "READY"
              : "NOT_CONFIGURED",
  };
}

export function toSafeEngineItem(
  row: AiEngineDbRow,
  opts?: {
    hw?: HardwareProfile;
    llmProviders?: Map<string, LlmProviderInfo>;
    runtimeFlags?: { claudeCliOk: boolean; dreaminaBinOk: boolean; arkSeedreamHasKey: boolean };
  },
): AiEngineSafeItem {
  const extra = normalizeExtraConfig(row.extra_config_json);
  let detectedAvailable = Boolean(row.is_local || row.has_api_key);
  let detectedReason = row.has_api_key ? `已配置密钥 (${row.api_key_masked})` : row.is_local ? "本地引擎" : "未配置 API Key";
  let status: AiEngineStatus = row.status;

  if (opts?.hw && opts?.llmProviders && opts?.runtimeFlags) {
    const evalRes = evaluateRowAvailability(row, extra, opts.hw, opts.llmProviders, opts.runtimeFlags);
    detectedAvailable = evalRes.available;
    detectedReason = evalRes.reason;
    status = evalRes.effectiveStatus;
  }

  return {
    id: row.id,
    engine_type: row.engine_type,
    name: row.name,
    protocol: row.protocol,
    base_url: row.base_url,
    model_name: row.model_name,
    api_key_masked: row.api_key_masked,
    has_api_key: Boolean(row.has_api_key),
    is_local: Boolean(row.is_local),
    is_active: Boolean(row.is_active),
    is_builtin: Boolean(row.is_builtin),
    cost_tier: row.cost_tier,
    status,
    last_tested_at: row.last_tested_at,
    last_error: row.last_error,
    extra_config: extra,
    detected_available: detectedAvailable,
    detected_reason: detectedReason,
    vram_fit: opts?.hw ? computeVramFit(row, extra, opts.hw) : row.is_local ? "fit" : "cloud",
  };
}

export async function getEngineCenterOverview(
  db: StudioDb,
  opts?: { force?: boolean; skipSlowProbes?: boolean },
): Promise<EngineCenterOverview> {
  seedDefaultAiEngines(db);

  const settings = loadStudioSettings();
  const [hw, llmSnapshot, claudeProbe, dreaminaProbe] = await Promise.all([
    detectHardwareProfile({ force: opts?.force, skipSlowProbes: opts?.skipSlowProbes }),
    opts?.skipSlowProbes
      ? Promise.resolve({ updatedAt: "", selectedId: "codex", providers: [] })
      : opts?.force
        ? discoverLlmProviders({ force: true })
        : getLlmSnapshot(),
    opts?.skipSlowProbes ? Promise.resolve({ ok: false, stdout: "" }) : execProbe("claude", ["--version"], 1500, true),
    opts?.skipSlowProbes
      ? Promise.resolve({ ok: false, stdout: "" })
      : execProbe(settings.dreaminaCliPath || "dreamina-canvas", ["--version"], 1500, true),
  ]);

  const llmProviders = new Map<string, LlmProviderInfo>(llmSnapshot.providers.map((p) => [p.id, p]));
  const rows = db
    .prepare("SELECT * FROM ai_engines ORDER BY is_local DESC, is_builtin DESC, created_at ASC, id ASC")
    .all() as AiEngineDbRow[];
  const arkSeedreamHasKey =
    rows.some((r) => r.id === "img_volcengine_ark_seedream" && r.has_api_key === 1) ||
    Boolean((settings.arkApiKey || process.env.ARK_API_KEY || "").trim());

  const engines = rows.map((row) =>
    toSafeEngineItem(row, {
      hw,
      llmProviders,
      runtimeFlags: {
        claudeCliOk: claudeProbe.ok,
        dreaminaBinOk: dreaminaProbe.ok,
        arkSeedreamHasKey,
      },
    }),
  );

  const activeByType: Record<AiEngineType, AiEngineSafeItem | null> = {
    llm: null,
    vlm: null,
    asr: null,
    image: null,
    runtime: null,
  };
  const countsByType: Record<AiEngineType, { local: number; cloud: number; ready: number }> = {
    llm: { local: 0, cloud: 0, ready: 0 },
    vlm: { local: 0, cloud: 0, ready: 0 },
    asr: { local: 0, cloud: 0, ready: 0 },
    image: { local: 0, cloud: 0, ready: 0 },
    runtime: { local: 0, cloud: 0, ready: 0 },
  };

  for (const e of engines) {
    if (e.is_active && !activeByType[e.engine_type]) {
      activeByType[e.engine_type] = e;
    }
    if (e.is_local) countsByType[e.engine_type].local += 1;
    else countsByType[e.engine_type].cloud += 1;
    if (e.detected_available) countsByType[e.engine_type].ready += 1;
  }

  return {
    hardware: hw,
    active_by_type: activeByType,
    counts_by_type: countsByType,
    engines,
  };
}

export function getActiveAiEngineRow(db: StudioDb, engineType: AiEngineType): AiEngineDbRow | undefined {
  seedDefaultAiEngines(db);
  return db
    .prepare("SELECT * FROM ai_engines WHERE engine_type = ? AND is_active = 1 LIMIT 1")
    .get(engineType) as AiEngineDbRow | undefined;
}

export async function createCustomEngine(
  db: StudioDb,
  input: {
    engine_type: AiEngineType;
    name: string;
    protocol?: string;
    base_url: string;
    model_name: string;
    api_key?: string;
    cost_tier?: AiEngineCostTier;
  },
): Promise<AiEngineSafeItem> {
  seedDefaultAiEngines(db);
  const name = (input.name || "").trim();
  const baseUrl = (input.base_url || "").trim();
  const modelName = (input.model_name || "").trim();
  if (!name) throw new Error("请填写引擎名称");
  if (!modelName) throw new Error("请填写模型标识 (model_name)");
  const validTypes: AiEngineType[] = ["llm", "vlm", "asr", "image", "runtime"];
  if (!validTypes.includes(input.engine_type)) {
    throw new Error(`无效的能力域: ${input.engine_type}`);
  }

  const cleanProtocol = (input.protocol || "openai-compatible").trim();
  const rawKey = (input.api_key || "").trim();
  const masked = maskApiKey(rawKey);
  const hasKey = rawKey ? 1 : 0;
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  const id = `custom_${input.engine_type}_${slug || "engine"}_${Date.now().toString(36)}`;

  db.prepare(
    `INSERT INTO ai_engines (
      id, engine_type, name, protocol, base_url, model_name,
      api_key, api_key_masked, has_api_key, is_local, is_active,
      is_builtin, cost_tier, status, extra_config_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, '{}')`,
  ).run(
    id,
    input.engine_type,
    name,
    cleanProtocol,
    baseUrl,
    modelName,
    rawKey,
    masked,
    hasKey,
    input.cost_tier || "paid",
    hasKey ? "READY" : "NOT_CONFIGURED",
  );

  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(id) as AiEngineDbRow;
  sseHub.broadcast("engines:updated", { engine_id: id, engine_type: input.engine_type });
  return toSafeEngineItem(row);
}

export async function updateEngineConfig(
  db: StudioDb,
  engineId: string,
  patch: {
    name?: string;
    base_url?: string;
    model_name?: string;
    api_key?: string;
    clearApiKey?: boolean;
    protocol?: string;
    extra_config?: Record<string, unknown>;
  },
): Promise<AiEngineSafeItem> {
  seedDefaultAiEngines(db);
  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow | undefined;
  if (!row) throw new Error(`未找到引擎 ${engineId}`);

  const nextName = patch.name !== undefined ? patch.name.trim() || row.name : row.name;
  const nextBaseUrl = patch.base_url !== undefined ? patch.base_url.trim() : row.base_url;
  const nextModel = patch.model_name !== undefined ? patch.model_name.trim() || row.model_name : row.model_name;
  const nextProtocol = patch.protocol !== undefined ? patch.protocol.trim() || row.protocol : row.protocol;

  let nextKey = row.api_key;
  let nextMasked = row.api_key_masked;
  let nextHasKey = row.has_api_key;
  if (patch.clearApiKey) {
    nextKey = "";
    nextMasked = "";
    nextHasKey = 0;
  } else if (patch.api_key !== undefined && patch.api_key.trim()) {
    nextKey = patch.api_key.trim();
    nextMasked = maskApiKey(nextKey);
    nextHasKey = 1;
  }

  const nextExtra = patch.extra_config
    ? JSON.stringify({ ...normalizeExtraConfig(row.extra_config_json), ...patch.extra_config })
    : row.extra_config_json;

  const nextStatus: AiEngineStatus = row.is_active
    ? "ACTIVE"
    : row.is_local || nextHasKey
      ? "READY"
      : "NOT_CONFIGURED";

  db.prepare(
    `UPDATE ai_engines
     SET name = ?, protocol = ?, base_url = ?, model_name = ?,
         api_key = ?, api_key_masked = ?, has_api_key = ?,
         status = ?, extra_config_json = ?, last_error = NULL,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
  ).run(
    nextName,
    nextProtocol,
    nextBaseUrl,
    nextModel,
    nextKey,
    nextMasked,
    nextHasKey,
    nextStatus,
    nextExtra,
    engineId,
  );

  // Sync runtime settings if editing Ark or active LLM
  if (engineId === "img_volcengine_ark_seedream") {
    await updateStudioSettings({
      arkApiBaseUrl: nextBaseUrl || undefined,
      arkImageModel: nextModel || undefined,
      ...(patch.clearApiKey ? { clearArkApiKey: true } : nextKey ? { arkApiKey: nextKey } : {}),
    });
  } else if (row.engine_type === "llm" && !row.is_local && nextKey && nextBaseUrl) {
    await upsertCustomLlmProvider({
      id: row.id,
      label: nextName,
      kind: nextProtocol === "anthropic" ? "anthropic" : "openai_compatible",
      baseUrl: nextBaseUrl,
      apiKey: nextKey,
      model: nextModel,
    });
    // Restore active LLM selection if this row isn't the currently active one
    if (!row.is_active) {
      const currentActiveLlm = getActiveAiEngineRow(db, "llm");
      if (currentActiveLlm) {
        const mappedId = resolveMappedLlmProviderId(currentActiveLlm);
        if (mappedId) await selectLlmProvider(mappedId);
      }
    }
  }

  const updated = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow;
  sseHub.broadcast("engines:updated", { engine_id: engineId, engine_type: row.engine_type });
  return toSafeEngineItem(updated);
}

export function deleteCustomEngine(db: StudioDb, engineId: string): { ok: true; id: string } {
  seedDefaultAiEngines(db);
  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow | undefined;
  if (!row) throw new Error(`未找到引擎 ${engineId}`);
  if (row.is_builtin) throw new Error("内置预设引擎不可删除，可按需修改或停用");
  if (row.is_active) throw new Error("当前正在激活使用的引擎不可删除，请先切换到其他引擎");

  db.prepare("DELETE FROM ai_engines WHERE id = ?").run(engineId);
  sseHub.broadcast("engines:updated", { engine_id: engineId, deleted: true });
  return { ok: true, id: engineId };
}

function resolveMappedLlmProviderId(row: AiEngineDbRow): string {
  const extra = normalizeExtraConfig(row.extra_config_json);
  if (typeof extra.provider_id === "string" && extra.provider_id.trim()) {
    return extra.provider_id.trim();
  }
  if (row.protocol === "codex-cli") return "codex";
  if (row.protocol === "antigravity-cli") return "antigravity";
  if (row.protocol === "claude-cli") return "claude";
  if (row.protocol === "ollama") return `ollama:${row.model_name}`;
  return row.id;
}

export async function activateAiEngine(db: StudioDb, engineId: string): Promise<AiEngineSafeItem> {
  seedDefaultAiEngines(db);
  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow | undefined;
  if (!row) throw new Error(`未找到引擎 ${engineId}`);

  if (!row.is_local && !row.has_api_key && row.protocol !== "hybrid-auto") {
    throw new Error(`云端引擎「${row.name}」尚未配置 API Key，请先点击配置填好密钥后再激活`);
  }

  db.transaction(() => {
    db.prepare(
      `UPDATE ai_engines
       SET is_active = 0,
           status = CASE
             WHEN is_local = 1 OR has_api_key = 1 THEN 'READY'
             ELSE 'NOT_CONFIGURED'
           END
       WHERE engine_type = ?`,
    ).run(row.engine_type);
    db.prepare(
      "UPDATE ai_engines SET is_active = 1, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    ).run(row.id);
  })();

  // Push sync to downstream OpenTake subsystems
  if (row.engine_type === "llm") {
    if (row.is_local) {
      const targetId = resolveMappedLlmProviderId(row);
      await selectLlmProvider(targetId);
      await updateStudioSettings({ defaultLlmProviderId: targetId });
    } else {
      await upsertCustomLlmProvider({
        id: row.id,
        label: row.name,
        kind: row.protocol === "anthropic" ? "anthropic" : "openai_compatible",
        baseUrl: row.base_url,
        apiKey: row.api_key,
        model: row.model_name,
      });
      await updateStudioSettings({ defaultLlmProviderId: row.id });
    }
  } else if (row.engine_type === "image") {
    const extra = normalizeExtraConfig(row.extra_config_json);
    const engineChoice =
      extra.engine_choice === "ark_seedream" || extra.engine_choice === "dreamina_cli"
        ? extra.engine_choice
        : "auto";
    await updateStudioSettings({
      imageGenEngine: engineChoice,
      ...(row.id === "img_volcengine_ark_seedream" && row.api_key
        ? {
            arkApiKey: row.api_key,
            arkApiBaseUrl: row.base_url || undefined,
            arkImageModel: row.model_name || undefined,
          }
        : {}),
    });
  }

  const updated = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow;
  sseHub.broadcast("engines:updated", { active_id: engineId, engine_type: row.engine_type });
  return toSafeEngineItem(updated);
}

export async function testAiEngine(
  db: StudioDb,
  engineId: string,
  opts?: { fetchImpl?: typeof fetch; testApiKey?: string },
): Promise<EngineTestResult> {
  seedDefaultAiEngines(db);
  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow | undefined;
  if (!row) throw new Error(`未找到引擎 ${engineId}`);

  const startedAt = Date.now();
  const fetchFn = opts?.fetchImpl || fetch;
  const nowIso = new Date().toISOString();
  const finish = (ok: boolean, message: string, detail?: string): EngineTestResult => {
    const latency = Date.now() - startedAt;
    const status: AiEngineStatus = row.is_active ? "ACTIVE" : ok ? "ONLINE" : "ERROR";
    db.prepare(
      `UPDATE ai_engines
       SET status = ?, last_tested_at = ?, last_error = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    ).run(status, nowIso, ok ? null : message, row.id);
    sseHub.broadcast("engines:updated", { engine_id: row.id, engine_type: row.engine_type });
    return { ok, engine_id: row.id, status, latency_ms: latency, message, detail };
  };

  if (row.protocol === "codex-cli") {
    const snap = await discoverLlmProviders({ force: true });
    const p = snap.providers.find((item) => item.id === "codex");
    return p?.available
      ? finish(true, "Codex CLI 连通正常", p.reason)
      : finish(false, p?.reason || "未检测到 codex CLI");
  }

  if (row.protocol === "antigravity-cli" || row.protocol === "antigravity-video") {
    const snap = await discoverLlmProviders({ force: true });
    const p = snap.providers.find((item) => item.id === "antigravity");
    return p?.available
      ? finish(true, "Antigravity CLI 连通正常", p.reason)
      : finish(false, p?.reason || "未检测到 agy CLI");
  }

  if (row.protocol === "claude-cli") {
    const res = await execProbe("claude", ["--version"], 2200, true);
    return res.ok
      ? finish(true, "Claude Code CLI 在线", res.stdout)
      : finish(false, "未检测到 claude 命令（请确认已全局安装并登录）");
  }

  if (row.protocol === "dreamina-cli") {
    const settings = loadStudioSettings();
    const res = await execProbe(settings.dreaminaCliPath || "dreamina-canvas", ["--version"], 2500, true);
    return res.ok
      ? finish(true, "即梦 CLI 运行正常", res.stdout)
      : finish(false, "未检测到 dreamina-canvas CLI", res.error);
  }

  if (row.protocol === "ffmpeg-cli") {
    const settings = loadStudioSettings();
    const res = await execProbe(settings.ffmpegPath || "ffmpeg", ["-version"], 2000);
    return res.ok
      ? finish(true, "FFmpeg 运行正常", res.stdout.split(/\r?\n/)[0])
      : finish(false, "未检测到 FFmpeg", res.error);
  }

  if (row.protocol === "python-faster-whisper") {
    const res = await execProbe(
      "python",
      ["-c", "import faster_whisper; print(faster_whisper.__name__)"],
      2500,
    );
    return res.ok
      ? finish(true, "Faster-Whisper 已就绪", "可用于本地零成本高精度转写")
      : finish(false, "Python 未安装 faster-whisper，请点击右侧一键部署");
  }

  if (row.protocol === "ollama" || row.protocol === "hybrid-ollama-cli") {
    const base = (row.base_url || "http://127.0.0.1:11434").replace(/\/+$/, "");
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const resp = await fetchFn(`${base}/api/tags`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!resp.ok) {
        return finish(false, `Ollama 服务返回 HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as { models?: Array<{ name?: string }> };
      const models = (data.models || []).map((m) => String(m.name || ""));
      if (!modelMatchesOllamaList(row.model_name, models)) {
        return finish(
          false,
          `Ollama 服务在线，但未拉取模型 ${row.model_name}`,
          `已安装模型: ${models.join(", ") || "无"}`,
        );
      }
      return finish(true, `Ollama 模型 ${row.model_name} 连通就绪`);
    } catch (e) {
      return finish(false, `无法连接 Ollama (${base}): ${sanitizeErrorMsg(e)}`);
    }
  }

  if (row.protocol === "hybrid-auto") {
    return finish(true, "智能路由模式就绪（有 Ark Key 走方舟，否则自动切换即梦 CLI）");
  }

  // Cloud HTTP API Connectivity Probe
  const keyToUse = (opts?.testApiKey || row.api_key || "").trim();
  if (!keyToUse) {
    return finish(false, "尚未配置 API Key，请先点击配置填好密钥");
  }
  const base = (row.base_url || "").replace(/\/+$/, "");
  if (!base) {
    return finish(false, "缺少 API Base URL");
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    if (row.protocol === "gemini") {
      const resp = await fetchFn(
        `${base}/v1beta/models/${encodeURIComponent(row.model_name)}?key=${encodeURIComponent(keyToUse)}`,
        { method: "GET", signal: ctrl.signal },
      );
      clearTimeout(timer);
      if (resp.ok) return finish(true, `Google Gemini API 连通成功 (${row.model_name})`);
      const errTxt = await resp.text().catch(() => "");
      return finish(false, `HTTP ${resp.status}`, sanitizeErrorMsg(errTxt.slice(0, 180), keyToUse));
    }

    if (row.protocol === "anthropic") {
      const resp = await fetchFn(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": keyToUse,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: row.model_name,
          max_tokens: 4,
          messages: [{ role: "user", content: "ping" }],
        }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (resp.ok) return finish(true, `Anthropic API 连通成功 (${row.model_name})`);
      const errTxt = await resp.text().catch(() => "");
      return finish(false, `HTTP ${resp.status}`, errTxt.slice(0, 180));
    }

    // OpenAI-compatible / Ark / Whisper
    const probeUrl = row.protocol === "ark-images" ? `${base}/models` : `${base}/models`;
    const modelsResp = await fetchFn(probeUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${keyToUse}` },
      signal: ctrl.signal,
    });
    if (modelsResp.ok) {
      clearTimeout(timer);
      return finish(true, `云端 API 鉴权与连通成功 (${row.model_name})`);
    }

    // Fallback minimal chat probe for providers that disable GET /models (e.g. Ark inference endpoints)
    if (row.engine_type === "llm" || row.engine_type === "vlm") {
      const chatResp = await fetchFn(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${keyToUse}`,
        },
        body: JSON.stringify({
          model: row.model_name,
          max_tokens: 4,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (chatResp.ok) {
        return finish(true, `云端模型 ${row.model_name} 调用连通成功`);
      }
      const txt = await chatResp.text().catch(() => "");
      return finish(false, `HTTP ${chatResp.status}`, sanitizeErrorMsg(txt.slice(0, 180), keyToUse));
    }

    clearTimeout(timer);
    if (modelsResp.status === 401 || modelsResp.status === 403) {
      return finish(false, `鉴权失败 (HTTP ${modelsResp.status})，请检查 API Key 是否有效`);
    }
    return finish(true, `已收到云端响应 (HTTP ${modelsResp.status})，网关可达`);
  } catch (e) {
    return finish(false, `网络连通失败: ${sanitizeErrorMsg(e, keyToUse)}`);
  }
}
