import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureEpisodeDirs, registerAssetFile } from "../orchestrator/asset-manager.js";
import { getFfmpegBinary } from "../orchestrator/auto-editor.js";
import { getRepoRoot, type StudioDb } from "../orchestrator/db.js";
import { getActiveAiEngineRow, type AiEngineDbRow } from "../orchestrator/engine-center.js";
import { getEpisodeDir, getProjectDir } from "../orchestrator/fingerprint.js";
import { getLlmSnapshot, resolveAntigravityBinary, resolveProviderSecret } from "../orchestrator/llm-discovery.js";
import { resolveEffectiveCodexModel } from "../orchestrator/studio-settings.js";
import { sseHub } from "../orchestrator/sse.js";
import { updateTrackedJobProgress } from "../orchestrator/task-center.js";
import type {
  AssetRow,
  CreativeBlueprint,
  DirectVideoChannel,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
  VideoAnalysisMeta,
  VideoProxyPreset,
  VideoSegmentInfo,
  VisionEngineMode,
} from "../orchestrator/types.js";
import { extractJsonObject, getCreativeCategory, saveBlueprintAndGroups } from "./creative-planner.js";
import { probeVideoFile } from "./dreamina-worker.js";
import { alignTranscriptToSegments, detectLocalAiTools, transcribeVideoAudioLocal } from "./local-asr.js";
import { formatCodexExecError, invokeSelectedLlm } from "./skill-runner.js";

const execFileAsync = promisify(execFile);

function quoteWinArg(arg: string): string {
  if (/[\s"&|<>^()]/.test(arg)) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return arg;
}

function runCodexVisionOnce(
  promptText: string,
  imagePaths: string[],
  cwd: string,
  modelOverride?: string | null,
): Promise<{ ok: boolean; text?: string; code: number | null; stdout: string; stderr: string }> {
  const tmpOut = path.join(os.tmpdir(), `opentake_vision_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.md`);
  const cmd = process.platform === "win32" ? "codex.cmd" : "codex";
  const rawArgs = [
    "exec",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    ...(modelOverride ? ["-m", modelOverride] : []),
    ...imagePaths.flatMap((img) => ["-i", img]),
    "-o",
    tmpOut,
    "-",
  ];
  const args = process.platform === "win32" ? rawArgs.map(quoteWinArg) : rawArgs;

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      shell: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      try {
        if (fs.existsSync(tmpOut)) {
          const text = fs.readFileSync(tmpOut, "utf-8");
          fs.unlinkSync(tmpOut);
          if (text.trim()) return resolve({ ok: true, text, code, stdout, stderr });
        }
        if (code !== 0) {
          return resolve({ ok: false, code, stdout, stderr });
        }
        return resolve({ ok: true, text: stdout, code, stdout, stderr });
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.write(promptText, "utf-8");
    child.stdin.end();
  });
}

async function callCodexVisionExec(
  promptText: string,
  imagePaths: string[],
  cwd: string,
): Promise<string> {
  const { configuredModel, overrideModel } = resolveEffectiveCodexModel();
  let res = await runCodexVisionOnce(promptText, imagePaths, cwd, overrideModel);
  if (!res.ok) {
    const combined = `${res.stderr}\n${res.stdout}`;
    if (/not supported when using Codex with a ChatGPT account|Model metadata for .* not found/i.test(combined)) {
      const retryModel = resolveEffectiveCodexModel(undefined, overrideModel || configuredModel).overrideModel;
      if (retryModel && retryModel !== overrideModel) {
        res = await runCodexVisionOnce(promptText, imagePaths, cwd, retryModel);
      }
    }
  }
  if (!res.ok) {
    throw new Error(formatCodexExecError(res.code, res.stderr, res.stdout, "codex vision exec"));
  }
  return res.text || "";
}

async function callOllamaVision(promptText: string, imagePaths: string[], modelName: string): Promise<string> {
  const imagesB64 = imagePaths
    .filter((p) => p && fs.existsSync(p))
    .slice(0, 6)
    .map((p) => fs.readFileSync(p).toString("base64"));

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180_000);
  try {
    const resp = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: modelName,
        stream: false,
        options: { temperature: 0.25 },
        messages: [
          {
            role: "user",
            content: promptText,
            ...(imagesB64.length > 0 ? { images: imagesB64 } : {}),
          },
        ],
      }),
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => "");
      throw new Error(`Ollama (${modelName}) HTTP ${resp.status}: ${errTxt.slice(0, 200)}`);
    }
    const data = (await resp.json()) as { message?: { content?: string }; response?: string; error?: string };
    if (data.error) throw new Error(data.error);
    const out = (data.message?.content || data.response || "").trim();
    if (!out) throw new Error(`Ollama (${modelName}) 返回内容为空`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

export async function captionVideoSegmentsLocalOllama(
  segments: VideoSegmentInfo[],
  ollamaModel: string,
  opts?: {
    onlyMissing?: boolean;
    onProgress?: (completed: number, total: number, segIndex: number) => void;
  },
): Promise<{
  completedCount: number;
  totalCount: number;
  status: "ok" | "partial" | "failed";
  error?: string;
}> {
  const targets = segments.filter((seg) => !opts?.onlyMissing || !seg.visual_caption?.trim());
  if (targets.length === 0) {
    return {
      completedCount: segments.filter((s) => Boolean(s.visual_caption?.trim())).length,
      totalCount: segments.length,
      status: "ok",
    };
  }

  let errorCount = 0;
  let lastError = "";
  for (let i = 0; i < targets.length; i += 1) {
    const seg = targets[i];
    const img = seg.storyboard_strip_path || seg.start_frame_path;
    if (!img || !fs.existsSync(img)) {
      errorCount += 1;
      lastError = `片段 #${seg.index} 缺少条带图文件`;
      opts?.onProgress?.(i + 1, targets.length, seg.index);
      continue;
    }

    const segPrompt = [
      `你正在分析参考视频的第 ${seg.index} 段（时间 ${seg.start_sec.toFixed(1)}s ~ ${seg.end_sec.toFixed(1)}s，共 ${seg.duration_sec.toFixed(1)}s）。`,
      "附图为本段从左到右【起帧 | 中帧 | 尾帧】3格连续动作条带图。",
      seg.transcript ? `本段已知人声台词：「${seg.transcript}」` : "",
      "请用精炼、客观的中文写 1 段 60~120 字的视觉笔记，涵盖：",
      "1) 画面主体（人物性别/年龄/穿着、核心商品与所处场景）；",
      "2) 从左到右起→中→尾三帧的表情、动作演进及镜头运动（推/拉/摇/切）；",
      "3) 光影色调与情绪氛围。严禁抄录或提及原视频画面上后期压制的字幕、花字、标题文字或水印（只描述纯影视镜头画面）。",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const caption = await callOllamaVision(segPrompt, [img], ollamaModel);
      seg.visual_caption = caption.trim();
      seg.visual_model = ollamaModel;
    } catch (e) {
      errorCount += 1;
      lastError = e instanceof Error ? e.message : String(e);
    }
    opts?.onProgress?.(i + 1, targets.length, seg.index);
  }

  const withCaptionCount = segments.filter((s) => Boolean(s.visual_caption?.trim())).length;
  const status: "ok" | "partial" | "failed" =
    withCaptionCount === 0
      ? "failed"
      : withCaptionCount < segments.length || errorCount > 0
        ? "partial"
        : "ok";
  return {
    completedCount: withCaptionCount,
    totalCount: segments.length,
    status,
    ...(lastError ? { error: lastError } : {}),
  };
}

export interface VideoProxyProfile {
  preset: VideoProxyPreset;
  shortEdge: number;
  fps: number;
  crf: number;
  audioBitrate: string;
}

export function getVideoProxyProfile(preset: VideoProxyPreset = "ultra_light"): VideoProxyProfile {
  if (preset === "balanced") {
    return { preset: "balanced", shortEdge: 480, fps: 2, crf: 28, audioBitrate: "32k" };
  }
  return { preset: "ultra_light", shortEdge: 360, fps: 1, crf: 32, audioBitrate: "24k" };
}

export async function transcodeVideoForLlm(params: {
  sourceVideoPath: string;
  outDir: string;
  preset?: VideoProxyPreset;
  keepAudio?: boolean;
  maxBytes?: number;
}): Promise<{
  proxyPath: string;
  sizeBytes: number;
  sourceSizeBytes: number;
  preset: VideoProxyPreset;
  fps: number;
  resolution: string;
  hasAudio: boolean;
  reused: boolean;
}> {
  if (!params.sourceVideoPath || !fs.existsSync(params.sourceVideoPath)) {
    throw new Error(`源视频文件不存在: ${params.sourceVideoPath}`);
  }
  const profile = getVideoProxyProfile(params.preset || "ultra_light");
  const keepAudio = params.keepAudio !== false;
  const maxBytes = params.maxBytes ?? 12 * 1024 * 1024;
  const srcStat = fs.statSync(params.sourceVideoPath);
  const sourceSizeBytes = srcStat.size;
  const outPath = path.join(
    params.outDir,
    `ai_proxy_${profile.preset}_${keepAudio ? "av" : "noaudio"}.mp4`,
  );

  if (fs.existsSync(outPath)) {
    try {
      const outStat = fs.statSync(outPath);
      if (outStat.size > 1024 && outStat.size <= maxBytes && outStat.mtimeMs >= srcStat.mtimeMs) {
        let resolution = `${profile.shortEdge}p`;
        try {
          const probed = await probeVideoFile(outPath);
          if (probed.resolution) resolution = probed.resolution;
        } catch {
          // keep fallback resolution string
        }
        return {
          proxyPath: outPath,
          sizeBytes: outStat.size,
          sourceSizeBytes,
          preset: profile.preset,
          fps: profile.fps,
          resolution,
          hasAudio: keepAudio,
          reused: true,
        };
      }
    } catch {
      // regenerate
    }
  }

  fs.mkdirSync(params.outDir, { recursive: true });
  const ff = getFfmpegBinary();

  const runPass = async (shortEdge: number, fps: number, crf: number, withAudio: boolean) => {
    const args = [
      "-y",
      "-loglevel",
      "error",
      "-i",
      params.sourceVideoPath,
      "-vf",
      `scale=if(gt(iw\\,ih)\\,-2\\,${shortEdge}):if(gt(iw\\,ih)\\,${shortEdge}\\,-2),fps=${fps}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      String(crf),
      "-preset",
      "veryfast",
      ...(withAudio ? ["-c:a", "aac", "-ac", "1", "-ar", "16000", "-b:a", profile.audioBitrate] : ["-an"]),
      "-movflags",
      "+faststart",
      outPath,
    ];
    await execFileAsync(ff, args, { timeout: 120_000, windowsHide: true });
  };

  let actualHasAudio = keepAudio;
  let actualFps = profile.fps;
  try {
    await runPass(profile.shortEdge, profile.fps, profile.crf, keepAudio);
  } catch (e) {
    if (keepAudio) {
      actualHasAudio = false;
      await runPass(profile.shortEdge, profile.fps, profile.crf, false);
    } else {
      throw e;
    }
  }

  let sizeBytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
  if (sizeBytes === 0) {
    throw new Error("FFmpeg 转码极简代理视频失败：输出文件为空");
  }
  if (sizeBytes > maxBytes) {
    actualFps = 0.5;
    actualHasAudio = false;
    await runPass(288, 0.5, 36, false);
    sizeBytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
  }

  let resolution = `${profile.shortEdge}p`;
  try {
    const probed = await probeVideoFile(outPath);
    if (probed.resolution) resolution = probed.resolution;
  } catch {
    // keep fallback
  }

  return {
    proxyPath: outPath,
    sizeBytes,
    sourceSizeBytes,
    preset: profile.preset,
    fps: actualFps,
    resolution,
    hasAudio: actualHasAudio,
    reused: false,
  };
}

function parseAntigravityVideoResult(stdout: string): {
  found: boolean;
  status?: string;
  response?: string;
  error?: string;
} {
  let lastResult: { status?: string; response?: string; error?: string } | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const evt = JSON.parse(line) as {
        event?: string;
        result?: { status?: string; response?: string; error?: string };
      };
      if (evt.event === "result" && evt.result) {
        lastResult = evt.result;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return lastResult ? { found: true, ...lastResult } : { found: false };
}

async function callAntigravityVideoExec(params: {
  proxyVideoPath: string;
  systemPrompt: string;
  userPrompt: string;
  model: string;
  cwd: string;
  onStream?: (delta: string, totalChars: number) => void;
}): Promise<string> {
  const bin = resolveAntigravityBinary();
  const useShell = bin === "agy" && process.platform === "win32";
  const guardedPrompt = [
    `【系统强约束】请立即且仅调用一次 \`view_file\` 工具直接读取视频文件 "${params.proxyVideoPath}"，完整观看其连续画面动作、运镜规律并直接收听其音频与台词。`,
    "严禁调用任何终端命令（run_command），严禁写入/修改任何文件，严禁读取其他无关文件。阅读完视频后，直接按以下指令作答：",
    "",
    params.systemPrompt,
    "",
    "[USER]",
    params.userPrompt,
  ].join("\n");

  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      bin,
      [
        "--model",
        params.model,
        "--add-dir",
        path.dirname(params.proxyVideoPath),
        "--disable-slash-commands",
        "--dangerously-skip-permissions",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--print-timeout",
        "5m",
      ],
      {
        cwd: params.cwd,
        shell: useShell,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    let streamedText = "";

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const evt = JSON.parse(trimmed) as {
          event?: string;
          step_update?: { text_delta?: string };
        };
        if (evt.event === "step_update" && evt.step_update?.text_delta) {
          streamedText += evt.step_update.text_delta;
          params.onStream?.(evt.step_update.text_delta, streamedText.length);
        }
      } catch {
        // ignore partial or non-JSON lines
      }
    };

    child.stdout.on("data", (d) => {
      const chunk = d.toString("utf-8");
      stdout += chunk;
      lineBuf += chunk;
      let nl = lineBuf.indexOf("\n");
      while (nl !== -1) {
        handleLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
        nl = lineBuf.indexOf("\n");
      }
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (lineBuf.trim()) handleLine(lineBuf);
      const parsed = parseAntigravityVideoResult(stdout);
      if (parsed.found && parsed.status === "SUCCESS" && typeof parsed.response === "string") {
        return resolve(parsed.response);
      }
      if (!parsed.found && streamedText.trim()) {
        return resolve(streamedText);
      }
      return reject(
        new Error(
          `Antigravity CLI 看视频失败 (exit=${code ?? "?"}): ${parsed.error || stderr || stdout.slice(0, 300)}`,
        ),
      );
    });

    const payload = JSON.stringify({
      event: "user",
      message: { content: guardedPrompt },
    });
    child.stdin.write(`${payload}\n`, "utf-8");
    child.stdin.end();
  });
}

async function callGeminiNativeVideo(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  proxyVideoPath: string;
  systemPrompt: string;
  userPrompt: string;
  preset: VideoProxyPreset;
}): Promise<string> {
  const b64 = fs.readFileSync(params.proxyVideoPath).toString("base64");
  const base = (params.baseUrl || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const url = `${base}/v1beta/models/${encodeURIComponent(params.model)}:generateContent?key=${encodeURIComponent(params.apiKey)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "video/mp4", data: b64 } },
              { text: params.userPrompt },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.3,
          mediaResolution: params.preset === "ultra_light" ? "MEDIA_RESOLUTION_LOW" : "MEDIA_RESOLUTION_MEDIUM",
        },
      }),
    });
    if (!resp.ok) {
      throw new Error(`Gemini 原生视频 API (${params.model}) HTTP ${resp.status}: ${(await resp.text()).slice(0, 260)}`);
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
    if (!text) throw new Error(`Gemini 原生视频 API (${params.model}) 返回内容为空`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAiCompatibleVideo(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  proxyVideoPath: string;
  systemPrompt: string;
  userPrompt: string;
  fps: number;
}): Promise<string> {
  const b64 = fs.readFileSync(params.proxyVideoPath).toString("base64");
  const base = params.baseUrl.replace(/\/+$/, "");
  const supportsFps = /volces\.com|dashscope\.aliyuncs\.com/i.test(base);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const resp = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      signal: ctrl.signal,
      body: JSON.stringify({
        model: params.model,
        temperature: 0.3,
        messages: [
          { role: "system", content: params.systemPrompt },
          {
            role: "user",
            content: [
              {
                type: "video_url",
                video_url: {
                  url: `data:video/mp4;base64,${b64}`,
                  ...(supportsFps ? { fps: params.fps } : {}),
                },
              },
              { type: "text", text: params.userPrompt },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(`云端视频 API (${params.model}) HTTP ${resp.status}: ${(await resp.text()).slice(0, 260)}`);
    }
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = (data.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error(`云端视频 API (${params.model}) 返回内容为空`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

interface DirectVideoCloudConfig {
  id: string;
  label: string;
  protocol: "gemini" | "openai-compatible";
  baseUrl: string;
  model: string;
  apiKey: string;
  isExplicitActive: boolean;
}

function resolveDirectVideoCloudConfig(db?: StudioDb, providerId?: string): DirectVideoCloudConfig | null {
  if (db) {
    const vlmRows = db
      .prepare(
        `SELECT * FROM ai_engines
         WHERE engine_type = 'vlm' AND is_local = 0 AND has_api_key = 1 AND api_key != ''
         ORDER BY is_active DESC, updated_at DESC`,
      )
      .all() as AiEngineDbRow[];
    const videoCapableOrder = [
      "vlm_gemini_api_video",
      "vlm_volcengine_ark",
      "vlm_dashscope_vl",
      "vlm_openrouter_video",
    ];
    const picked =
      vlmRows.find((r) => r.is_active === 1 && r.protocol !== "anthropic") ||
      videoCapableOrder.map((id) => vlmRows.find((r) => r.id === id)).find(Boolean) ||
      vlmRows.find((r) => r.protocol !== "anthropic");

    if (picked) {
      return {
        id: picked.id,
        label: picked.name,
        protocol: picked.protocol === "gemini" ? "gemini" : "openai-compatible",
        baseUrl: picked.base_url,
        model: picked.model_name,
        apiKey: picked.api_key,
        isExplicitActive: picked.is_active === 1,
      };
    }

    const llmFallbackRows = db
      .prepare(
        `SELECT * FROM ai_engines
         WHERE id IN ('volcengine_ark_llm', 'openrouter_default') AND has_api_key = 1 AND api_key != ''
         ORDER BY is_active DESC, updated_at DESC`,
      )
      .all() as AiEngineDbRow[];
    if (llmFallbackRows[0]) {
      const r = llmFallbackRows[0];
      return {
        id: r.id,
        label: r.name,
        protocol: "openai-compatible",
        baseUrl: r.base_url,
        model: r.model_name,
        apiKey: r.api_key,
        isExplicitActive: false,
      };
    }
  }

  if (providerId) {
    const sec = resolveProviderSecret(providerId);
    if (sec.apiKey && sec.provider && sec.provider.kind === "openai_compatible") {
      const url = sec.provider.baseUrl || "";
      if (/volces\.com|dashscope\.aliyuncs\.com|openrouter\.ai|generativelanguage/i.test(url)) {
        return {
          id: sec.provider.id,
          label: sec.provider.label,
          protocol: "openai-compatible",
          baseUrl: url,
          model: sec.provider.model,
          apiKey: sec.apiKey,
          isExplicitActive: false,
        };
      }
    }
  }

  if (process.env.GEMINI_API_KEY?.trim()) {
    return {
      id: "env:gemini",
      label: "Google Gemini API (环境变量)",
      protocol: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
      apiKey: process.env.GEMINI_API_KEY.trim(),
      isExplicitActive: false,
    };
  }
  if (process.env.ARK_API_KEY?.trim()) {
    return {
      id: "env:ark",
      label: "火山方舟 Ark API (环境变量)",
      protocol: "openai-compatible",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: process.env.ARK_MODEL || "doubao-seed-1-6",
      apiKey: process.env.ARK_API_KEY.trim(),
      isExplicitActive: false,
    };
  }
  if (process.env.DASHSCOPE_API_KEY?.trim()) {
    return {
      id: "env:dashscope",
      label: "阿里云百炼 Qwen-VL (环境变量)",
      protocol: "openai-compatible",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen-vl-max-latest",
      apiKey: process.env.DASHSCOPE_API_KEY.trim(),
      isExplicitActive: false,
    };
  }
  if (process.env.OPENROUTER_API_KEY?.trim()) {
    return {
      id: "env:openrouter",
      label: "OpenRouter Gemini Video (环境变量)",
      protocol: "openai-compatible",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "google/gemini-2.5-flash",
      apiKey: process.env.OPENROUTER_API_KEY.trim(),
      isExplicitActive: false,
    };
  }
  return null;
}

export async function invokeVisionLlm(params: {
  db?: StudioDb;
  providerId?: string;
  visionEngine?: VisionEngineMode;
  ollamaModel?: string;
  hasPrecomputedVisualNotes?: boolean;
  proxyVideoPath?: string;
  videoProxyPreset?: VideoProxyPreset;
  proxyFps?: number;
  directVideoChannel?: DirectVideoChannel;
  vlmCloudConfig?: {
    id: string;
    protocol: string;
    baseUrl: string;
    model: string;
    apiKey: string;
  };
  systemPrompt: string;
  userPrompt: string;
  imagePaths: string[];
  cwd: string;
  onStream?: (delta: string, totalChars: number) => void;
}): Promise<{ text: string; usedProviderId: string; usedVision: boolean }> {
  const validImages = params.imagePaths.filter((p) => p && fs.existsSync(p)).slice(0, 6);
  const ollamaModel = params.ollamaModel?.trim() || "qwen2.5vl:7b";
  const engine: VisionEngineMode = params.visionEngine || "codex";

  // Native Minimal-Video Direct Dispatch Mode (360p·1fps MP4 direct to Antigravity / Cloud Video API / Dual-Engine)
  if (engine === "direct_video") {
    const channel: DirectVideoChannel = params.directVideoChannel || "auto";
    const preset: VideoProxyPreset = params.videoProxyPreset || "ultra_light";
    const proxyPath = params.proxyVideoPath;
    if (channel !== "codex_frames" && (!proxyPath || !fs.existsSync(proxyPath))) {
      throw new Error("极简代理视频文件未就绪，请检查 FFmpeg 是否安装");
    }

    const snapshot = await getLlmSnapshot();
    const agyProvider = snapshot.providers.find((p) => p.id === "antigravity" && p.available);
    const agyModel = preset === "balanced" ? "gemini-4-carbon-low" : "gemini-4-hydrogen-low";
    const cloudCfg = resolveDirectVideoCloudConfig(params.db, params.providerId);

    const runCloud = async (cfg: DirectVideoCloudConfig) => {
      if (cfg.protocol === "gemini") {
        const text = await callGeminiNativeVideo({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          proxyVideoPath: proxyPath!,
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          preset,
        });
        return { text, usedProviderId: `${cfg.id}(极简MP4:${preset})`, usedVision: true };
      }
      const text = await callOpenAiCompatibleVideo({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        proxyVideoPath: proxyPath!,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        fps: params.proxyFps || (preset === "balanced" ? 2 : 1),
      });
      return { text, usedProviderId: `${cfg.id}(极简MP4:${preset})`, usedVision: true };
    };

    const runAgySingle = async () => {
      const text = await callAntigravityVideoExec({
        proxyVideoPath: proxyPath!,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        model: agyModel,
        cwd: params.cwd,
        onStream: params.onStream,
      });
      return { text, usedProviderId: `antigravity:${agyModel}(极简MP4直看)`, usedVision: true };
    };

    const runAgyPlusCodex = async () => {
      const avSystemPrompt = [
        "你是顶级短剧视听拉片导演。",
        "请逐秒精确观察并收听视频内容，输出一份客观、细节极其丰富的【视听拉片分析报告】（直接输出纯文本分条，无需输出 JSON）：",
        "1. 出场角色与核心动物/商品外观统计（性别、年龄、服装细节、数量如几只老虎/几名人物）；",
        "2. 精确按时间段拆解每个镜头的景别、机位、运镜方向、动作起止与情绪转折；",
        "3. 直接听到的原声音效与口播/对白原文（保留原语种句子及中文翻译）；",
        "4. 前 3 秒视觉/声音抓人钩子（Hook）与整体光影色调 DNA。",
        "注意：严禁记录原视频画面上后期压制的字幕/花字文字内容。",
      ].join("\n");
      const avReport = await callAntigravityVideoExec({
        proxyVideoPath: proxyPath!,
        systemPrompt: avSystemPrompt,
        userPrompt: params.userPrompt,
        model: agyModel,
        cwd: params.cwd,
      });
      const enrichedPrompt = [
        `【Antigravity CLI (${agyModel}) 原生看极简视频+听原声精准视听拉片报告】\n${avReport}`,
        params.userPrompt,
      ].join("\n\n");
      const targetMainProvider =
        params.providerId && params.providerId !== "antigravity"
          ? params.providerId
          : snapshot.providers.find((p) => p.id === "codex" && p.available)?.id || params.providerId;
      const cliRes = await invokeSelectedLlm(
        targetMainProvider,
        params.systemPrompt,
        [{ role: "user", content: enrichedPrompt }],
        params.cwd,
        params.onStream,
      );
      return {
        text: cliRes.text,
        usedProviderId: `antigravity(极简MP4直看) + ${cliRes.usedProviderId}(精编)`,
        usedVision: true,
      };
    };

    if (channel === "codex_frames") {
      if (validImages.length === 0) {
        throw new Error("未找到紧凑关键帧条图，请先执行视频拉片预处理");
      }
      const combined = `${params.systemPrompt}\n\n[USER]\n${params.userPrompt}`;
      const text = await callCodexVisionExec(combined, validImages, params.cwd);
      return { text, usedProviderId: "codex(紧凑帧图)", usedVision: true };
    }

    if (channel === "cloud_api") {
      if (!cloudCfg) {
        throw new Error(
          "未检测到可用的云端视频 API Key（请在「AI 引擎」中配置 Google Gemini / 火山方舟 / 阿里云百炼 / OpenRouter Key，或切回「自动择优 / Antigravity 直看」）",
        );
      }
      return runCloud(cloudCfg);
    }

    if (channel === "antigravity") {
      if (!agyProvider) {
        throw new Error("未检测到已登录的本机 Antigravity CLI (agy)，请先执行 agy login 或切换为云端视频 API");
      }
      return runAgySingle();
    }

    if (channel === "antigravity_codex") {
      if (!agyProvider) {
        throw new Error("双引擎联控需要本机 Antigravity CLI (agy) 已登录，请先运行 agy login");
      }
      return runAgyPlusCodex();
    }

    // channel === "auto"
    if (cloudCfg?.isExplicitActive) {
      return runCloud(cloudCfg);
    }
    if (agyProvider) {
      return runAgySingle();
    }
    if (cloudCfg) {
      return runCloud(cloudCfg);
    }
    const codexAvail = snapshot.providers.some((p) => p.id === "codex" && p.available);
    if (codexAvail && validImages.length > 0) {
      const combined = `${params.systemPrompt}\n\n[USER]\n${params.userPrompt}`;
      const text = await callCodexVisionExec(combined, validImages, params.cwd);
      return { text, usedProviderId: "codex(紧凑帧图兜底)", usedVision: true };
    }
    throw new Error(
      "未检测到支持直传视频的通道（Antigravity CLI 未登录且未配置云端视频 API），请在左下角「AI 引擎」登录 agy 或配置 Gemini / 火山方舟 / 百炼 Key",
    );
  }

  // Dedicated Cloud VLM Engine from AI Engine Center (Doubao Vision Pro / Qwen-VL Max / custom OpenAI-compatible)
  if (params.vlmCloudConfig && params.vlmCloudConfig.apiKey && params.vlmCloudConfig.baseUrl) {
    if (validImages.length === 0) {
      throw new Error("未提取到参考视频画面帧，无法调用云端视觉模型反推");
    }
    const cfg = params.vlmCloudConfig;
    const base = cfg.baseUrl.replace(/\/+$/, "");
    if (cfg.protocol === "anthropic") {
      const contentParts: Array<Record<string, unknown>> = validImages.map((img) => {
        const b64 = fs.readFileSync(img).toString("base64");
        const mediaType = path.extname(img).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
        return { type: "image", source: { type: "base64", media_type: mediaType, data: b64 } };
      });
      contentParts.push({ type: "text", text: params.userPrompt });
      const resp = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 8192,
          system: params.systemPrompt,
          messages: [{ role: "user", content: contentParts }],
        }),
      });
      if (!resp.ok) throw new Error(`云端 VLM (${cfg.model}) HTTP ${resp.status}: ${await resp.text()}`);
      const data = (await resp.json()) as { content?: Array<{ text?: string }> };
      return {
        text: data.content?.map((c) => c.text || "").join("") ?? "",
        usedProviderId: cfg.id,
        usedVision: true,
      };
    }

    const contentParts: Array<Record<string, unknown>> = [{ type: "text", text: params.userPrompt }];
    for (const img of validImages) {
      const b64 = fs.readFileSync(img).toString("base64");
      const ext = path.extname(img).toLowerCase() === ".png" ? "png" : "jpeg";
      contentParts.push({
        type: "image_url",
        image_url: { url: `data:image/${ext};base64,${b64}` },
      });
    }
    const resp = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: params.systemPrompt },
          { role: "user", content: contentParts },
        ],
        temperature: 0.35,
      }),
    });
    if (!resp.ok) throw new Error(`云端 VLM (${cfg.model}) HTTP ${resp.status}: ${await resp.text()}`);
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      usedProviderId: cfg.id,
      usedVision: true,
    };
  }

  // Local Ollama Vision direct mode
  if (engine === "ollama_local") {
    if (params.hasPrecomputedVisualNotes) {
      // Per-segment captions already extracted locally; synthesize structured JSON cleanly with text-only prompt
      const text = await callOllamaVision(
        `${params.systemPrompt}\n\n${params.userPrompt}`,
        [],
        ollamaModel,
      );
      return { text, usedProviderId: `ollama:${ollamaModel}`, usedVision: true };
    }
    if (validImages.length === 0) {
      throw new Error("未提取到参考视频画面帧，无法使用本地视觉模型反推");
    }
    const text = await callOllamaVision(
      `${params.systemPrompt}\n\n${params.userPrompt}`,
      validImages,
      ollamaModel,
    );
    return { text, usedProviderId: `ollama:${ollamaModel}`, usedVision: true };
  }

  // Hybrid Local Ollama Vision (per-segment 3-frame captioning) + CLI/Cloud LLM (zero-image text orchestration)
  if (engine === "hybrid_local_ollama") {
    let enrichedUserPrompt = params.userPrompt;
    if (!params.hasPrecomputedVisualNotes) {
      if (validImages.length === 0) {
        throw new Error("未提取到参考视频画面帧，无法使用本地混合反推");
      }
      const visionCaptionPrompt = [
        "你是专业影视拉片视觉分析师。我按顺序提供了参考视频的总览拼图及各镜头【起始→中段→结尾】3帧横向变化条图。",
        "请逐镜客观描述：1) 画面主体（人物/动物/商品/服装/场景）；2) 从左到右起-中-尾三帧之间的动作变化与运镜轨迹（推/拉/摇/移/切）；3) 光影色调与画面构图。",
        "严禁抄录原视频画面上压制的字幕、花字、标题大字或水印；不要编造看不到的剧情，请按镜头序号分条输出详实中文视觉笔记。",
      ].join("\n");
      const visualNotes = await callOllamaVision(visionCaptionPrompt, validImages, ollamaModel);
      enrichedUserPrompt = [
        `【本机视觉模型 (${ollamaModel}) 逐镜看图观察记录】\n${visualNotes}`,
        params.userPrompt,
      ].join("\n\n");
    }
    const cliRes = await invokeSelectedLlm(
      params.providerId,
      params.systemPrompt,
      [{ role: "user", content: enrichedUserPrompt }],
      params.cwd,
      params.onStream,
    );
    return {
      text: cliRes.text,
      usedProviderId: `ollama:${ollamaModel} + ${cliRes.usedProviderId}(文本编排)`,
      usedVision: true,
    };
  }

  // Standard CLI / API Multimodal Vision mode
  const snapshot = await getLlmSnapshot();
  const targetId = params.providerId || snapshot.selectedId;
  const info = snapshot.providers.find((p) => p.id === targetId);
  const effective = info && info.available ? info : snapshot.providers.find((p) => p.available);
  if (!effective) {
    throw new Error("当前没有可用的大模型通道（请检查 Codex 登录或在设置中添加 API Key）");
  }

  if (validImages.length > 0) {
    let visionErr = "";
    try {
      if (effective.kind === "codex") {
        const combined = `${params.systemPrompt}\n\n[USER]\n${params.userPrompt}`;
        const text = await callCodexVisionExec(combined, validImages, params.cwd);
        return { text, usedProviderId: effective.id, usedVision: true };
      }

      if (effective.kind === "openai_compatible") {
        const secret = resolveProviderSecret(effective.id);
        if (secret.apiKey && secret.provider) {
          const url = `${(secret.provider.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/chat/completions`;
          const contentParts: Array<Record<string, unknown>> = [{ type: "text", text: params.userPrompt }];
          for (const img of validImages) {
            const b64 = fs.readFileSync(img).toString("base64");
            const ext = path.extname(img).toLowerCase() === ".png" ? "png" : "jpeg";
            contentParts.push({
              type: "image_url",
              image_url: { url: `data:image/${ext};base64,${b64}` },
            });
          }
          const resp = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${secret.apiKey}`,
            },
            body: JSON.stringify({
              model: secret.provider.model,
              messages: [
                { role: "system", content: params.systemPrompt },
                { role: "user", content: contentParts },
              ],
              temperature: 0.35,
            }),
          });
          if (resp.ok) {
            const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
            const text = data.choices?.[0]?.message?.content ?? "";
            if (text.trim()) return { text, usedProviderId: effective.id, usedVision: true };
          } else {
            visionErr = `HTTP ${resp.status}`;
          }
        }
      }

      if (effective.kind === "anthropic") {
        const secret = resolveProviderSecret(effective.id);
        if (secret.apiKey && secret.provider) {
          const url = `${(secret.provider.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "")}/v1/messages`;
          const contentParts: Array<Record<string, unknown>> = validImages.map((img) => {
            const b64 = fs.readFileSync(img).toString("base64");
            const mediaType = path.extname(img).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
            return {
              type: "image",
              source: { type: "base64", media_type: mediaType, data: b64 },
            };
          });
          contentParts.push({ type: "text", text: params.userPrompt });
          const resp = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": secret.apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: secret.provider.model,
              max_tokens: 8192,
              system: params.systemPrompt,
              messages: [{ role: "user", content: contentParts }],
            }),
          });
          if (resp.ok) {
            const data = (await resp.json()) as { content?: Array<{ text?: string }> };
            const text = data.content?.map((c) => c.text || "").join("") ?? "";
            if (text.trim()) return { text, usedProviderId: effective.id, usedVision: true };
          } else {
            visionErr = `HTTP ${resp.status}`;
          }
        }
      }
      if (!visionErr) {
        visionErr = `当前通道 ${effective.label} (${effective.kind}) 不支持直接传图`;
      }
    } catch (e) {
      visionErr = e instanceof Error ? e.message : String(e);
    }

    throw new Error(
      `看图反推未执行成功（${visionErr}）。为防止无图盲猜，已中断生成——请在界面切换「本机 Ollama qwen2.5vl + CLI」或检查 Codex 视觉通道。`,
    );
  }

  throw new Error("未找到可用的参考视频截图帧，请先执行 FFmpeg 物理拉片。");
}

function buildNormalizedSegments(durationSec: number, rawCuts: number[]): Array<{ start: number; end: number }> {
  const validCuts: number[] = [];
  let prev = 0;
  for (const c of rawCuts.sort((a, b) => a - b)) {
    if (c - prev >= 1.8 && durationSec - c >= 1.2) {
      validCuts.push(Number(c.toFixed(2)));
      prev = c;
    }
  }

  let boundaries = [0, ...validCuts, Number(durationSec.toFixed(2))];

  // Fallback evenly split if single long clip (> 7s) had no scene cuts
  if (boundaries.length === 2 && durationSec > 7) {
    const count = Math.min(6, Math.max(2, Math.round(durationSec / 4.5)));
    const step = durationSec / count;
    boundaries = [0];
    for (let i = 1; i < count; i += 1) {
      boundaries.push(Number((i * step).toFixed(2)));
    }
    boundaries.push(Number(durationSec.toFixed(2)));
  }

  const segments: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    segments.push({ start: boundaries[i], end: boundaries[i + 1] });
  }

  // Merge shortest segments if > 8 segments
  while (segments.length > 8) {
    let minIdx = 0;
    let minDur = Infinity;
    for (let i = 0; i < segments.length; i += 1) {
      const d = segments[i].end - segments[i].start;
      if (d < minDur) {
        minDur = d;
        minIdx = i;
      }
    }
    if (minIdx === segments.length - 1) {
      segments[minIdx - 1].end = segments[minIdx].end;
      segments.splice(minIdx, 1);
    } else {
      segments[minIdx].end = segments[minIdx + 1].end;
      segments.splice(minIdx + 1, 1);
    }
  }

  return segments;
}

export async function extractAndPreprocessVideoFiles(params: {
  db: StudioDb;
  videoPath: string;
  framesDir: string;
  asrDir: string;
  skipAsr?: boolean;
  asrModelSize?: string;
  asrSensitivity?: "standard" | "high";
  runLocalVision?: boolean;
  ollamaModel?: string;
  jobId?: string;
  registerFrameAsset?: (idx: number, seg: { start: number; end: number }, startFramePath: string) => string | undefined;
}): Promise<VideoAnalysisMeta> {
  const { db, videoPath, framesDir, asrDir } = params;
  if (!fs.existsSync(videoPath)) {
    throw new Error(`参考视频文件不存在: ${videoPath}`);
  }

  const probed = await probeVideoFile(videoPath);
  const ff = getFfmpegBinary();

  const rawCuts: number[] = [];
  try {
    const { stderr } = await execFileAsync(
      ff,
      ["-y", "-i", videoPath, "-vf", "select='gt(scene,0.32)',showinfo", "-f", "null", "-"],
      { timeout: 60_000, windowsHide: true },
    );
    for (const m of stderr.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)) {
      const t = Number(m[1]);
      if (Number.isFinite(t) && t > 0) {
        rawCuts.push(t);
      }
    }
  } catch {
    // Scene detect best-effort; evenly split fallback handles it cleanly
  }

  const rawSegments = buildNormalizedSegments(probed.durationSec, rawCuts);
  fs.mkdirSync(framesDir, { recursive: true });

  const segments: VideoSegmentInfo[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const idx = i + 1;
    const seg = rawSegments[i];
    const dur = Math.max(0.5, Number((seg.end - seg.start).toFixed(2)));
    const startTs = Math.min(seg.start + Math.min(0.15, dur * 0.2), Math.max(0, probed.durationSec - 0.05));
    const midTs = Math.min(seg.start + dur * 0.5, Math.max(0, probed.durationSec - 0.05));
    const endTs = Math.max(midTs, Math.min(seg.end - Math.min(0.15, dur * 0.15), Math.max(0, probed.durationSec - 0.05)));

    const pad = String(idx).padStart(2, "0");
    const startFramePath = path.join(framesDir, `shot_${pad}_start.jpg`);
    const midFramePath = path.join(framesDir, `shot_${pad}_mid.jpg`);
    const endFramePath = path.join(framesDir, `shot_${pad}_end.jpg`);
    const stripPath = path.join(framesDir, `shot_${pad}_strip.jpg`);

    await execFileAsync(
      ff,
      ["-y", "-loglevel", "error", "-ss", startTs.toFixed(2), "-i", videoPath, "-frames:v", "1", "-q:v", "3", startFramePath],
      { timeout: 20_000, windowsHide: true },
    );
    await execFileAsync(
      ff,
      ["-y", "-loglevel", "error", "-ss", midTs.toFixed(2), "-i", videoPath, "-frames:v", "1", "-q:v", "3", midFramePath],
      { timeout: 20_000, windowsHide: true },
    );
    await execFileAsync(
      ff,
      ["-y", "-loglevel", "error", "-ss", endTs.toFixed(2), "-i", videoPath, "-frames:v", "1", "-q:v", "3", endFramePath],
      { timeout: 20_000, windowsHide: true },
    );

    try {
      await execFileAsync(
        ff,
        [
          "-y",
          "-loglevel",
          "error",
          "-i",
          startFramePath,
          "-i",
          midFramePath,
          "-i",
          endFramePath,
          "-filter_complex",
          "[0:v]scale=240:-2[v0];[1:v]scale=240:-2[v1];[2:v]scale=240:-2[v2];[v0][v1][v2]hstack=inputs=3",
          "-q:v",
          "3",
          stripPath,
        ],
        { timeout: 20_000, windowsHide: true },
      );
    } catch {
      fs.copyFileSync(startFramePath, stripPath);
    }

    const frameAssetUid = params.registerFrameAsset?.(idx, seg, startFramePath);

    segments.push({
      index: idx,
      start_sec: seg.start,
      end_sec: seg.end,
      duration_sec: dur,
      start_frame_path: startFramePath,
      mid_frame_path: midFramePath,
      end_frame_path: fs.existsSync(endFramePath) ? endFramePath : undefined,
      storyboard_strip_path: fs.existsSync(stripPath) ? stripPath : undefined,
      frame_asset_uid: frameAssetUid,
    });
  }

  if (params.jobId) {
    updateTrackedJobProgress(db, params.jobId, {
      progressPct: 30,
      stageDetail: `FFmpeg 拉片切出 ${segments.length} 个镜头三帧条带`,
    });
  }

  let asrStatus: "ok" | "no_audio" | "skipped" | "failed" = "skipped";
  let asrEngine = "";
  let asrLanguage: string | undefined;
  const asrSensitivity: "standard" | "high" = params.asrSensitivity === "high" ? "high" : "standard";
  let asrError: string | undefined;
  let fullTranscript = "";
  if (!params.skipAsr) {
    if (params.jobId) {
      updateTrackedJobProgress(db, params.jobId, {
        progressPct: 40,
        stageDetail: "本机 Faster-Whisper 正在提取语音对白...",
      });
    }
    const asrRes = await transcribeVideoAudioLocal(videoPath, asrDir, {
      modelSize: params.asrModelSize,
      sensitivity: asrSensitivity,
      db,
    });
    asrStatus = asrRes.status;
    asrEngine = asrRes.engine;
    asrLanguage = asrRes.language;
    asrError = asrRes.error;
    fullTranscript = asrRes.fullText;
    if (asrRes.segments.length > 0) {
      const aligned = alignTranscriptToSegments(asrRes.segments, segments);
      segments.forEach((seg, i) => {
        if (aligned[i]) seg.transcript = aligned[i];
      });
    }
  }

  let localVisionStatus: VideoAnalysisMeta["local_vision_status"] = "skipped";
  let localVisionModel: string | undefined;
  let localVisionError: string | undefined;
  let localVisionCompletedCount = 0;
  const shouldRunLocalVision = params.runLocalVision !== undefined ? params.runLocalVision : !process.env.VITEST;

  if (shouldRunLocalVision) {
    const tools = await detectLocalAiTools().catch(() => null);
    const chosenModel = params.ollamaModel?.trim() || tools?.ollama.defaultVisionModel || "";
    if (tools?.ollama.running && chosenModel) {
      localVisionModel = chosenModel;
      if (params.jobId) {
        updateTrackedJobProgress(db, params.jobId, {
          progressPct: 55,
          stageDetail: `本机 Ollama (${chosenModel}) 开始逐段识图 0/${segments.length}...`,
        });
      }
      const capRes = await captionVideoSegmentsLocalOllama(segments, chosenModel, {
        onProgress: (done, total, segIdx) => {
          if (params.jobId) {
            const pct = 55 + Math.round((done / Math.max(1, total)) * 40);
            updateTrackedJobProgress(db, params.jobId, {
              progressPct: Math.min(96, pct),
              stageDetail: `本机视觉 (${chosenModel}) 识图 ${done}/${total} 段 (片段#${segIdx})`,
            });
          }
        },
      });
      localVisionStatus = capRes.status;
      localVisionCompletedCount = capRes.completedCount;
      localVisionError = capRes.error;
    } else {
      localVisionStatus = "unavailable";
      localVisionError = tools?.ollama.running
        ? "Ollama 已运行但未安装视觉模型（可在 AI 引擎中心一键部署 qwen2.5vl）"
        : "本机 Ollama 服务未运行";
    }
  }

  const contactSheetPath = path.join(framesDir, "contact_sheet.jpg");
  const sheetFrames = segments.map((s) => s.start_frame_path).filter((p) => fs.existsSync(p)).slice(0, 6);
  if (sheetFrames.length >= 2) {
    try {
      const inputs = sheetFrames.flatMap((p) => ["-i", p]);
      const scales = sheetFrames.map((_, idx) => `[${idx}:v]scale=240:-2[v${idx}]`).join(";");
      const stacks = sheetFrames.map((_, idx) => `[v${idx}]`).join("");
      await execFileAsync(
        ff,
        [
          "-y",
          "-loglevel",
          "error",
          ...inputs,
          "-filter_complex",
          `${scales};${stacks}hstack=inputs=${sheetFrames.length}`,
          "-q:v",
          "3",
          contactSheetPath,
        ],
        { timeout: 25_000, windowsHide: true },
      );
    } catch {
      fs.copyFileSync(sheetFrames[0], contactSheetPath);
    }
  } else if (sheetFrames.length === 1) {
    fs.copyFileSync(sheetFrames[0], contactSheetPath);
  }

  const meta: VideoAnalysisMeta = {
    video_path: videoPath,
    duration_sec: Number(probed.durationSec.toFixed(2)),
    resolution: probed.resolution,
    contact_sheet_path: fs.existsSync(contactSheetPath) ? contactSheetPath : "",
    segments,
    asr_engine: asrEngine || undefined,
    asr_status: asrStatus,
    asr_language: asrLanguage || undefined,
    asr_sensitivity: asrSensitivity,
    asr_error: asrError,
    full_transcript: fullTranscript || undefined,
    local_vision_status: localVisionStatus,
    local_vision_model: localVisionModel,
    local_vision_error: localVisionError,
    local_vision_completed_count: localVisionCompletedCount,
    analyzed_at: new Date().toISOString(),
  };

  if (params.jobId) {
    updateTrackedJobProgress(db, params.jobId, {
      progressPct: 100,
      stageDetail: `预处理完成 (${segments.length} 段 · ASR:${asrStatus} · 本地识图:${localVisionStatus})`,
    });
  }

  return meta;
}

export async function probeAndSegmentReferenceVideo(
  db: StudioDb,
  epUid: string,
  input: {
    videoPath?: string;
    base64Data?: string;
    filename?: string;
    skipAsr?: boolean;
    asrModelSize?: string;
    asrSensitivity?: "standard" | "high";
    runLocalVision?: boolean;
    ollamaModel?: string;
    jobId?: string;
  },
): Promise<VideoAnalysisMeta> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = ensureEpisodeDirs(getProjectDir(proj), ep.episode_id);
  let targetVideoPath = "";

  if (input.base64Data) {
    const cleanB64 = input.base64Data.replace(/^data:[^;]+;base64,/, "");
    const safeName = (input.filename || "reference.mp4").replace(/[<>:"/\\|?*]+/g, "_").trim();
    const savePath = path.join(epDir, "01_script", `ref_${safeName}`);
    fs.mkdirSync(path.dirname(savePath), { recursive: true });
    fs.writeFileSync(savePath, Buffer.from(cleanB64, "base64"));
    targetVideoPath = savePath;
  } else if (input.videoPath?.trim()) {
    const resolved = path.resolve(input.videoPath.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`参考视频文件不存在: ${resolved}`);
    }
    targetVideoPath = resolved;
  } else if (ep.source_video_path && fs.existsSync(ep.source_video_path)) {
    targetVideoPath = ep.source_video_path;
  } else {
    throw new Error("请提供有效的本地视频路径或上传参考视频文件");
  }

  const framesDir = path.join(epDir, "02_assets", "ref_frames");
  const asrDir = path.join(epDir, "02_assets", "asr");
  const meta = await extractAndPreprocessVideoFiles({
    db,
    videoPath: targetVideoPath,
    framesDir,
    asrDir,
    skipAsr: input.skipAsr,
    asrModelSize: input.asrModelSize,
    asrSensitivity: input.asrSensitivity,
    runLocalVision: input.runLocalVision,
    ollamaModel: input.ollamaModel,
    jobId: input.jobId,
    registerFrameAsset: (idx, seg, startFramePath) => {
      const pad = String(idx).padStart(2, "0");
      const reg = registerAssetFile(db, {
        project_code: proj.project_code,
        episode_id: ep.episode_id,
        category: "video_frame",
        asset_layer: "derived",
        remix_mode: "ref_segment",
        remix_prompt: `原视频镜 ${idx} (${seg.start.toFixed(1)}-${seg.end.toFixed(1)}s)`,
        tag_name: `@${ep.episode_id}_原片镜${idx}`,
        script_alias: `原片镜${idx}`,
        filename: `${ep.episode_id}_ref_shot_${pad}.jpg`,
        sourceFilePath: startFramePath,
      });
      return reg.asset.asset_uid;
    },
  });

  let prevBp: CreativeBlueprint = {
    category_id: ep.category_id || proj.default_category || "drama_promo",
    source_type: "VIDEO_REMIX",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      prevBp = { ...prevBp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep default
    }
  }
  prevBp.source_type = "VIDEO_REMIX";
  prevBp.analysis_meta = meta;

  db.prepare(
    `UPDATE episodes SET
       source_type = 'VIDEO_REMIX',
       source_video_path = ?,
       blueprint_json = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE ep_uid = ?`,
  ).run(targetVideoPath, JSON.stringify(prevBp), epUid);

  sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: epUid });
  return meta;
}

function loadEpisodeMetaAndBlueprint(
  db: StudioDb,
  epUid: string,
): { ep: EpisodeRow; proj: ProjectRow; blueprint: CreativeBlueprint; meta: VideoAnalysisMeta } {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);
  if (!ep.blueprint_json) throw new Error("尚未上传并拉片参考视频");
  let blueprint: CreativeBlueprint;
  try {
    blueprint = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
  } catch {
    throw new Error("创意蓝图 JSON 解析失败，请重新拉片");
  }
  const meta = blueprint.analysis_meta;
  if (!meta || !meta.segments || meta.segments.length === 0) {
    throw new Error("尚未完成 FFmpeg 物理拉片，请先上传或指定参考视频");
  }
  return { ep, proj, blueprint, meta };
}

function saveMetaToEpisode(
  db: StudioDb,
  epUid: string,
  projectCode: string,
  blueprint: CreativeBlueprint,
  meta: VideoAnalysisMeta,
): VideoAnalysisMeta {
  blueprint.analysis_meta = meta;
  db.prepare(
    "UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
  ).run(JSON.stringify(blueprint), epUid);
  sseHub.broadcast("episodes:updated", { project_code: projectCode, ep_uid: epUid });
  return meta;
}

export async function applyRetranscribeToMeta(
  db: StudioDb,
  meta: VideoAnalysisMeta,
  asrDir: string,
  opts?: { sensitivity?: "standard" | "high"; modelSize?: string; jobId?: string; videoPathFallback?: string },
): Promise<VideoAnalysisMeta> {
  const videoPath = meta.video_path || opts?.videoPathFallback || "";
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`参考视频文件不存在: ${videoPath}`);
  }
  const sensitivity: "standard" | "high" = opts?.sensitivity === "high" ? "high" : "standard";
  if (opts?.jobId) {
    updateTrackedJobProgress(db, opts.jobId, {
      progressPct: 30,
      stageDetail: `本机 Faster-Whisper (${sensitivity === "high" ? "高灵敏度无VAD" : "标准"}) 正在转写...`,
    });
  }

  const asrRes = await transcribeVideoAudioLocal(videoPath, asrDir, {
    modelSize: opts?.modelSize,
    sensitivity,
    db,
  });

  meta.asr_status = asrRes.status;
  meta.asr_engine = asrRes.engine;
  meta.asr_language = asrRes.language || undefined;
  meta.asr_sensitivity = sensitivity;
  meta.asr_error = asrRes.error;
  meta.full_transcript = asrRes.fullText || undefined;

  if (asrRes.segments.length > 0) {
    const aligned = alignTranscriptToSegments(asrRes.segments, meta.segments);
    meta.segments = meta.segments.map((seg, i) => ({
      ...seg,
      transcript: aligned[i] || "",
    }));
  } else if (asrRes.status === "ok" || asrRes.status === "no_audio") {
    meta.segments = meta.segments.map((seg) => ({ ...seg, transcript: "" }));
  }

  return meta;
}

export async function retranscribeReferenceVideo(
  db: StudioDb,
  epUid: string,
  opts?: { sensitivity?: "standard" | "high"; modelSize?: string; jobId?: string },
): Promise<VideoAnalysisMeta> {
  const { ep, proj, blueprint, meta } = loadEpisodeMetaAndBlueprint(db, epUid);
  const epDir = ensureEpisodeDirs(getProjectDir(proj), ep.episode_id);
  const updated = await applyRetranscribeToMeta(db, meta, path.join(epDir, "02_assets", "asr"), {
    ...opts,
    videoPathFallback: ep.source_video_path || undefined,
  });
  return saveMetaToEpisode(db, epUid, proj.project_code, blueprint, updated);
}

export async function applyRecaptionToMeta(
  db: StudioDb,
  meta: VideoAnalysisMeta,
  opts?: { ollamaModel?: string; jobId?: string },
): Promise<VideoAnalysisMeta> {
  const tools = await detectLocalAiTools().catch(() => null);
  const chosenModel = opts?.ollamaModel?.trim() || tools?.ollama.defaultVisionModel || "";
  if (!tools?.ollama.running || !chosenModel) {
    throw new Error("本机 Ollama 服务未运行或未检测到视觉模型（请先到 AI 引擎中心配置/部署）");
  }

  const capRes = await captionVideoSegmentsLocalOllama(meta.segments, chosenModel, {
    onlyMissing: false,
    onProgress: (done, total, segIdx) => {
      if (opts?.jobId) {
        const pct = Math.min(98, 10 + Math.round((done / Math.max(1, total)) * 88));
        updateTrackedJobProgress(db, opts.jobId, {
          progressPct: pct,
          stageDetail: `本机视觉 (${chosenModel}) 识图 ${done}/${total} 段 (片段#${segIdx})`,
        });
      }
    },
  });

  meta.local_vision_status = capRes.status;
  meta.local_vision_model = chosenModel;
  meta.local_vision_completed_count = capRes.completedCount;
  meta.local_vision_error = capRes.error;
  return meta;
}

export async function recaptionReferenceVideoLocal(
  db: StudioDb,
  epUid: string,
  opts?: { ollamaModel?: string; jobId?: string },
): Promise<VideoAnalysisMeta> {
  const { proj, blueprint, meta } = loadEpisodeMetaAndBlueprint(db, epUid);
  const updated = await applyRecaptionToMeta(db, meta, opts);
  return saveMetaToEpisode(db, epUid, proj.project_code, blueprint, updated);
}

export function applySegmentUpdatesToMeta(
  meta: VideoAnalysisMeta,
  updates: Array<{ index: number; transcript?: string; visual_caption?: string }>,
): VideoAnalysisMeta {
  const byIdx = new Map<number, { transcript?: string; visual_caption?: string }>();
  for (const u of updates || []) {
    if (Number.isFinite(Number(u.index))) {
      byIdx.set(Number(u.index), u);
    }
  }

  meta.segments = meta.segments.map((seg) => {
    const patch = byIdx.get(seg.index);
    if (!patch) return seg;
    return {
      ...seg,
      ...(patch.transcript !== undefined ? { transcript: patch.transcript.trim() } : {}),
      ...(patch.visual_caption !== undefined ? { visual_caption: patch.visual_caption.trim() } : {}),
    };
  });

  const nonEmptyTranscripts = meta.segments
    .filter((s) => Boolean(s.transcript?.trim()))
    .map((s) => `[${s.start_sec.toFixed(1)}s-${s.end_sec.toFixed(1)}s] ${s.transcript!.trim()}`);
  if (nonEmptyTranscripts.length > 0) {
    meta.full_transcript = nonEmptyTranscripts.join("\n");
    if (meta.asr_status === "failed" || meta.asr_status === "no_audio" || meta.asr_status === "skipped") {
      meta.asr_status = "ok";
      meta.asr_error = undefined;
    }
  }
  const captionCount = meta.segments.filter((s) => Boolean(s.visual_caption?.trim())).length;
  meta.local_vision_completed_count = captionCount;
  if (captionCount === meta.segments.length && meta.segments.length > 0) {
    meta.local_vision_status = "ok";
  } else if (captionCount > 0) {
    meta.local_vision_status = "partial";
  }
  return meta;
}

export function patchReferenceVideoSegments(
  db: StudioDb,
  epUid: string,
  updates: Array<{ index: number; transcript?: string; visual_caption?: string }>,
): VideoAnalysisMeta {
  const { proj, blueprint, meta } = loadEpisodeMetaAndBlueprint(db, epUid);
  const updated = applySegmentUpdatesToMeta(meta, updates);
  return saveMetaToEpisode(db, epUid, proj.project_code, blueprint, updated);
}

export function attachSourceClipsToGroups(
  db: StudioDb,
  epUid: string,
  segments: VideoSegmentInfo[],
): DrawGroupRow[] {
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  const stmt = db.prepare("UPDATE draw_groups SET source_clip_json = ? WHERE group_uid = ?");
  groups.forEach((g, idx) => {
    const seg = segments[Math.min(idx, segments.length - 1)];
    if (seg) {
      stmt.run(JSON.stringify(seg), g.group_uid);
    }
  });

  return db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];
}

export async function synthesizeBlueprintFromVideoMeta(params: {
  db: StudioDb;
  projectCode: string;
  episodeId?: string | null;
  defaultTitle: string;
  categoryId: string;
  meta: VideoAnalysisMeta;
  extraInstruction?: string;
  providerId?: string;
  visionEngine?: VisionEngineMode;
  videoProxyPreset?: VideoProxyPreset;
  videoKeepAudio?: boolean;
  directVideoChannel?: DirectVideoChannel;
  ollamaModel?: string;
  selectedAssetUids?: string[];
  storyboardOnly?: boolean;
  jobId?: string;
  epUidForStream?: string;
  onMetaUpdated?: (nextMeta: VideoAnalysisMeta) => void;
}): Promise<{
  usedProviderId: string;
  usedVision: boolean;
  blueprint: CreativeBlueprint;
  meta: VideoAnalysisMeta;
}> {
  const { db, meta } = params;
  const category = getCreativeCategory(params.categoryId);
  let readyAssets = db
    .prepare(
      "SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'",
    )
    .all(params.projectCode, params.episodeId || null) as AssetRow[];

  if (params.selectedAssetUids && params.selectedAssetUids.length > 0) {
    const uidSet = new Set(params.selectedAssetUids);
    const picked = readyAssets.filter((a) => uidSet.has(a.asset_uid));
    if (picked.length > 0) {
      readyAssets = picked;
    }
  }

  const assetLines =
    readyAssets
      .filter((a) => a.category !== "video_frame")
      .map((a) => `- ${a.tag_name} | 类别:${a.category} | 别名:${a.script_alias || a.tag_name.replace(/^@/, "")}`)
      .join("\n") || "（暂无我方母体资产，可在 replaceable_slots 标注待替换槽位）";

  let resolvedVisionEngine = params.visionEngine;
  let resolvedOllamaModel = params.ollamaModel;
  let resolvedCloudVlm:
    | { id: string; protocol: string; baseUrl: string; model: string; apiKey: string }
    | undefined;
  if (!resolvedVisionEngine) {
    const activeVlm = getActiveAiEngineRow(db, "vlm");
    if (activeVlm) {
      if (activeVlm.protocol === "ollama") {
        resolvedVisionEngine = "ollama_local";
        resolvedOllamaModel = resolvedOllamaModel || activeVlm.model_name;
      } else if (activeVlm.protocol === "hybrid-ollama-cli") {
        resolvedVisionEngine = "hybrid_local_ollama";
        resolvedOllamaModel = resolvedOllamaModel || activeVlm.model_name;
      } else if (!activeVlm.is_local && activeVlm.has_api_key && activeVlm.api_key) {
        resolvedCloudVlm = {
          id: activeVlm.id,
          protocol: activeVlm.protocol,
          baseUrl: activeVlm.base_url,
          model: activeVlm.model_name,
          apiKey: activeVlm.api_key,
        };
      } else {
        resolvedVisionEngine = "codex";
      }
    }
  }

  if (
    !resolvedCloudVlm &&
    (resolvedVisionEngine === "hybrid_local_ollama" || resolvedVisionEngine === "ollama_local")
  ) {
    const missingCount = meta.segments.filter((s) => !s.visual_caption?.trim()).length;
    if (missingCount > 0) {
      const tools = await detectLocalAiTools().catch(() => null);
      const chosenModel = resolvedOllamaModel?.trim() || tools?.ollama.defaultVisionModel || "";
      if (chosenModel && tools?.ollama.running) {
        resolvedOllamaModel = chosenModel;
        if (params.jobId) {
          updateTrackedJobProgress(db, params.jobId, {
            progressPct: 20,
            stageDetail: `正在补充本机视觉识图 (${chosenModel} · ${missingCount} 段)...`,
          });
        }
        const capRes = await captionVideoSegmentsLocalOllama(meta.segments, chosenModel, {
          onlyMissing: true,
          onProgress: (done, total, segIdx) => {
            if (params.jobId) {
              const pct = 20 + Math.round((done / Math.max(1, total)) * 45);
              updateTrackedJobProgress(db, params.jobId, {
                progressPct: Math.min(65, pct),
                stageDetail: `本机视觉 (${chosenModel}) 识图 ${done}/${total} 段 (片段#${segIdx})`,
              });
            }
          },
        });
        meta.local_vision_status = capRes.status;
        meta.local_vision_model = chosenModel;
        meta.local_vision_completed_count = capRes.completedCount;
        meta.local_vision_error = capRes.error;
        params.onMetaUpdated?.(meta);
      }
    } else if (!resolvedOllamaModel?.trim()) {
      resolvedOllamaModel =
        meta.local_vision_model ||
        meta.segments.find((s) => s.visual_model)?.visual_model ||
        "qwen2.5vl:7b";
    }
  }

  const hasPrecomputedVisualNotes =
    resolvedVisionEngine !== "direct_video" &&
    !resolvedCloudVlm &&
    (resolvedVisionEngine === "hybrid_local_ollama" || resolvedVisionEngine === "ollama_local") &&
    meta.segments.some((s) => Boolean(s.visual_caption?.trim()));

  let proxyVideoPath: string | undefined;
  let proxyFps: number | undefined;
  const resolvedProxyPreset: VideoProxyPreset = params.videoProxyPreset || "ultra_light";
  if (resolvedVisionEngine === "direct_video" && params.directVideoChannel !== "codex_frames") {
    const proxyDir = path.join(
      meta.contact_sheet_path ? path.dirname(meta.contact_sheet_path) : path.dirname(meta.video_path),
      "proxy",
    );
    if (params.jobId) {
      updateTrackedJobProgress(db, params.jobId, {
        progressPct: 25,
        stageDetail: `正在通过 FFmpeg 压制大模型极简代理视频 (${resolvedProxyPreset === "balanced" ? "480p·2fps" : "360p·1fps"})...`,
      });
    }
    const proxyRes = await transcodeVideoForLlm({
      sourceVideoPath: meta.video_path,
      outDir: proxyDir,
      preset: resolvedProxyPreset,
      keepAudio: params.videoKeepAudio !== false,
    });
    proxyVideoPath = proxyRes.proxyPath;
    proxyFps = proxyRes.fps;
    meta.ai_proxy_video_path = proxyRes.proxyPath;
    meta.ai_proxy_preset = proxyRes.preset;
    meta.ai_proxy_has_audio = proxyRes.hasAudio;
    meta.ai_proxy_size_bytes = proxyRes.sizeBytes;
    meta.ai_proxy_source_size_bytes = proxyRes.sourceSizeBytes;
    meta.ai_proxy_resolution = proxyRes.resolution;
    meta.ai_proxy_fps = proxyRes.fps;
    params.onMetaUpdated?.(meta);
    if (params.jobId) {
      const kb = (proxyRes.sizeBytes / 1024).toFixed(0);
      updateTrackedJobProgress(db, params.jobId, {
        progressPct: 60,
        stageDetail: `极简视频就绪 (${kb}KB · ${proxyRes.resolution}·${proxyRes.fps}fps)，正在直发大模型深度反推...`,
      });
    }
  }

  const segmentTable = meta.segments
    .map((s) => {
      const durEst = Math.max(4, Math.min(15, Math.round(s.duration_sec)));
      const parts = [
        `- 镜头${s.index} (G${s.index}): ${s.start_sec.toFixed(1)}s ~ ${s.end_sec.toFixed(1)}s (约 ${durEst}s)`,
      ];
      if (s.visual_caption?.trim()) {
        parts.push(`画面观察(${s.visual_model || "本机视觉"}):「${s.visual_caption.trim()}」`);
      }
      if (s.transcript?.trim()) {
        parts.push(`原片台词/口播：「${s.transcript.trim()}」`);
      }
      return parts.join(" | ");
    })
    .join("\n");

  const isStoryboardOnly = Boolean(params.storyboardOnly);

  const systemPrompt = [
    "你是顶级爆款短视频拆解导演与 AI 视频工作流专家。",
    category.planner_system_addon,
    isStoryboardOnly
      ? "你的任务：【当前仅出分镜脚本阶段】依据提供的【视觉画面观察记录/视频关键帧、物理拉片分段与原片ASR语音台词】，先反推出准确可审校的分镜剧本与节拍（待用户审校确认后，下一步再编译即梦提示词）。"
      : "你的任务：依据提供的【视觉画面观察记录/视频关键帧、物理拉片分段与原片ASR语音台词】，反推出可直接投入二创的影视级分镜与即梦 Seedance 提示词 JSON。",
    "要求：",
    "1. 总结前 3 秒抓人钩子（hook）与整体视觉风格 DNA（style_dna）。",
    "2. 显式列出可替换变量槽位 `replaceable_slots`（如 `[主角]`、`[核心商品]`、`[背景]` 等），方便用户后续替换我方资产裂变。",
    "3. 结合动作演进和镜头运动趋势（推/拉/摇/移），并在 `audio_narration` 中合理改写或承接原片口播/对白台词节奏（务必重视已识别的语音台词内容）。",
    "4. 针对物理拉片出来的镜头结构输出对应的视频生成组 `beats[]`（建议把连贯短镜头合并为完整 **25~30 秒** 生成组，充分利用 Seedance 2.5 单次 30 秒上限，避免拆碎成 5~10 秒片段），并标出推荐出镜资产 `bound_asset_tags` 与生成模式 `recommended_video_mode`。",
    "5. **画面纯净无字铁律（Clean Feed）**：`visual_desc` 与 `audio_narration` 中严禁描写任何屏幕字幕、片尾悬念花字、标题大字或水印（如严禁写“右下角出现字幕‘xxx’”“画面浮现悬念大字”）；若原片结尾靠字幕制造悬念，必须改写为人物微表情特写、运镜定格、角色台词/画外音或悬念音效，所有文字字幕均留到后期剪辑统一添加。",
    "6. 严格只输出一个合法 JSON 对象，结构如下：",
    `{
  "title": "反推蓝图标题",
  "hook": "前3秒Hook机制分析",
  "style_dna": "光影、色调、构图与剪辑节奏总结",
  "replaceable_slots": [
    { "slot": "主角", "role": "画面核心人物/模特", "default_tag": "" }
  ],
  "beats": [
    {
      "gid": "G1",
      "seconds": 5,
      "title": "镜头主题",
      "visual_desc": "原镜头纯净画面构图与动态动作描述（严禁含屏幕字幕或文字）",
      "camera_move": "运镜方式",
      "audio_narration": "口播/对白/音效提示（严禁写画面字幕或花字）",
      ${
        isStoryboardOnly
          ? `"bound_asset_tags": [],\n      "recommended_video_mode": "${category.default_video_mode}"`
          : `"keyframe_prompt": "用于 Seedream 二创或复刻本镜首帧的提示词",\n      "video_prompt": "用于 Seedance 的动作与运镜提示词",\n      "bound_asset_tags": [],\n      "recommended_video_mode": "${category.default_video_mode}"`
      }
    }
  ]
}`,
  ].join("\n\n");

  const userPrompt = [
    `【目标创作大类】${category.name}`,
    `【原视频规格】时长 ${meta.duration_sec}s · 分辨率 ${meta.resolution}${meta.asr_language ? ` · 识别语种 ${meta.asr_language}` : ""}`,
    `【物理拉片逐段记录（画面观察 + 对齐语音台词）】\n${segmentTable}`,
    meta.full_transcript ? `【原片完整语音识别字幕 (${meta.asr_engine || "ASR"})】\n${meta.full_transcript}` : "",
    `【我方可用资产库】\n${assetLines}`,
    params.extraInstruction ? `【导演补充说明】\n${params.extraInstruction}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const imagePaths = [
    ...(meta.contact_sheet_path ? [meta.contact_sheet_path] : []),
    ...meta.segments.slice(0, 5).map((s) => s.storyboard_strip_path || s.start_frame_path),
  ];

  if (params.jobId) {
    updateTrackedJobProgress(db, params.jobId, {
      progressPct: 70,
      stageDetail:
        resolvedVisionEngine === "direct_video"
          ? "正在通过大模型直看极简视频流并输出结构化分镜蓝图..."
          : hasPrecomputedVisualNotes
            ? "正在向大模型发送纯文本拉片笔记进行分镜编排（0 图片算力消耗）..."
            : "正在调用视觉大模型反推分镜剧本...",
    });
  }

  const finalUserPrompt =
    resolvedVisionEngine === "direct_video"
      ? `${userPrompt}\n\n【极简视频直看说明】本次已直接附带完整紧凑代理 MP4 视频，请以你亲眼看到的真实连续动态画面、人物/动物数量与服装、运镜演进和听到的原声台词为准，可与下方分段时间戳交叉对照。`
      : userPrompt;

  const resp = await invokeVisionLlm({
    db,
    providerId: params.providerId,
    visionEngine: resolvedVisionEngine,
    ollamaModel: resolvedOllamaModel,
    hasPrecomputedVisualNotes,
    proxyVideoPath,
    videoProxyPreset: resolvedProxyPreset,
    proxyFps,
    directVideoChannel: params.directVideoChannel,
    vlmCloudConfig: resolvedCloudVlm,
    systemPrompt,
    userPrompt: finalUserPrompt,
    imagePaths,
    cwd: getRepoRoot(),
    onStream: (delta, totalChars) => {
      sseHub.broadcast("llm:stream", {
        ep_uid: params.epUidForStream,
        job_id: params.jobId,
        stage: "正在反推参考视频分镜蓝图",
        delta,
        totalChars,
      });
    },
  });

  const parsed = extractJsonObject(resp.text);
  const rawBeats = Array.isArray(parsed.beats) ? (parsed.beats as Array<Record<string, unknown>>) : [];
  if (rawBeats.length === 0) {
    throw new Error("多模态反推未产出任何节拍 beats");
  }

  const blueprint: CreativeBlueprint = {
    category_id: category.id,
    source_type: "VIDEO_REMIX",
    title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : params.defaultTitle,
    hook: typeof parsed.hook === "string" ? parsed.hook.trim() : "",
    style_dna: typeof parsed.style_dna === "string" ? parsed.style_dna.trim() : "",
    target_total_seconds: Math.round(meta.duration_sec),
    replaceable_slots: Array.isArray(parsed.replaceable_slots)
      ? (parsed.replaceable_slots as Array<{ slot: string; role: string; default_tag?: string }>)
      : [{ slot: "核心主体", role: "主角或商品", default_tag: "" }],
    analysis_meta: meta,
    analyzed_video_path: meta.video_path,
    analyzed_vision_engine: resp.usedProviderId,
    beats: rawBeats.map((rb, idx) => {
      const seg = meta.segments[idx];
      const fallbackSec = seg ? Math.max(25, Math.min(30, Math.round(seg.duration_sec))) : category.default_shot_seconds;
      return {
        gid: `G${idx + 1}`,
        seconds: Number(rb.seconds) || fallbackSec,
        title: String(rb.title || `镜头 ${idx + 1}`),
        visual_desc: String(rb.visual_desc || ""),
        camera_move: String(rb.camera_move || "稳定推进"),
        audio_narration: String(rb.audio_narration || ""),
        keyframe_prompt: isStoryboardOnly ? "" : String(rb.keyframe_prompt || rb.visual_desc || ""),
        video_prompt: isStoryboardOnly ? "" : String(rb.video_prompt || rb.visual_desc || ""),
        bound_asset_tags: Array.isArray(rb.bound_asset_tags) ? rb.bound_asset_tags.map(String) : [],
        recommended_video_mode:
          rb.recommended_video_mode === "first_frame" ||
          rb.recommended_video_mode === "first_last_frame" ||
          rb.recommended_video_mode === "multimodal_ref"
            ? rb.recommended_video_mode
            : category.default_video_mode,
      };
    }),
  };

  return {
    usedProviderId: resp.usedProviderId,
    usedVision: resp.usedVision,
    blueprint,
    meta,
  };
}

export async function analyzeReferenceVideoToBlueprint(
  db: StudioDb,
  params: {
    epUid: string;
    categoryId?: string;
    extraInstruction?: string;
    providerId?: string;
    visionEngine?: VisionEngineMode;
    videoProxyPreset?: VideoProxyPreset;
    videoKeepAudio?: boolean;
    directVideoChannel?: DirectVideoChannel;
    ollamaModel?: string;
    selectedAssetUids?: string[];
    storyboardOnly?: boolean;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  usedVision: boolean;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  let existingBp: CreativeBlueprint | null = null;
  if (ep.blueprint_json) {
    try {
      existingBp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
    } catch {
      existingBp = null;
    }
  }

  let meta = existingBp?.analysis_meta;
  if (!meta || !meta.segments || meta.segments.length === 0) {
    if (!ep.source_video_path) {
      throw new Error("请先上传或指定参考视频再执行反推学习");
    }
    meta = await probeAndSegmentReferenceVideo(db, ep.ep_uid, {
      videoPath: ep.source_video_path,
      runLocalVision: params.visionEngine === "direct_video" ? false : undefined,
    });
  }

  const categoryId = params.categoryId || ep.category_id || proj.default_category;
  const synthesized = await synthesizeBlueprintFromVideoMeta({
    db,
    projectCode: proj.project_code,
    episodeId: ep.episode_id,
    defaultTitle: ep.title || ep.episode_id,
    categoryId,
    meta,
    extraInstruction: params.extraInstruction,
    providerId: params.providerId,
    visionEngine: params.visionEngine,
    videoProxyPreset: params.videoProxyPreset,
    videoKeepAudio: params.videoKeepAudio,
    directVideoChannel: params.directVideoChannel,
    ollamaModel: params.ollamaModel,
    selectedAssetUids: params.selectedAssetUids,
    storyboardOnly: params.storyboardOnly,
    jobId: params.jobId,
    epUidForStream: params.epUid,
    onMetaUpdated: (nextMeta) => {
      const bpForSave: CreativeBlueprint = existingBp || {
        category_id: categoryId,
        source_type: "VIDEO_REMIX",
        title: ep.title || ep.episode_id,
        hook: "",
        style_dna: "",
        beats: [],
      };
      saveMetaToEpisode(db, ep.ep_uid, proj.project_code, bpForSave, nextMeta);
    },
  });

  const saved = saveBlueprintAndGroups(db, params.epUid, synthesized.blueprint, {
    storyboardOnly: Boolean(params.storyboardOnly),
  });
  const groupsWithClips = attachSourceClipsToGroups(db, params.epUid, synthesized.meta.segments);

  return {
    usedProviderId: synthesized.usedProviderId,
    usedVision: synthesized.usedVision,
    blueprint: saved.blueprint,
    groups: groupsWithClips,
  };
}

export async function remixBlueprintWithSlots(
  db: StudioDb,
  params: {
    epUid: string;
    rewriteLevel: "light" | "medium" | "deep";
    slotMapping?: Record<string, string>;
    customNote?: string;
    storyboardOnly?: boolean;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);
  if (!ep.blueprint_json) throw new Error("当前创意单尚无反推蓝图，请先反推或编译蓝图");

  const blueprint = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
  if (!blueprint.beats || blueprint.beats.length === 0) {
    throw new Error("当前蓝图缺少节拍 beats，无法执行二次修改");
  }

  const slotPairs: Array<{ slot: string; defaultTag?: string; targetTag: string }> = [];
  for (const [slotName, rawTarget] of Object.entries(params.slotMapping || {})) {
    const targetVal = rawTarget?.trim();
    if (!targetVal) continue;
    let asset = db.prepare("SELECT tag_name FROM assets WHERE asset_uid = ?").get(targetVal) as
      | { tag_name: string }
      | undefined;
    if (!asset) {
      asset = db
        .prepare("SELECT tag_name FROM assets WHERE project_code = ? AND tag_name = ? LIMIT 1")
        .get(ep.project_code, targetVal.startsWith("@") ? targetVal : `@${targetVal}`) as
        | { tag_name: string }
        | undefined;
    }
    const targetTag = asset?.tag_name || (targetVal.startsWith("@") ? targetVal : "");
    if (!targetTag) continue;
    const slotMeta = blueprint.replaceable_slots?.find((s) => s.slot === slotName);
    if (slotMeta?.default_tag === targetTag) continue;
    slotPairs.push({ slot: slotName, defaultTag: slotMeta?.default_tag, targetTag });
  }

  let nextBlueprint: CreativeBlueprint = blueprint;
  let usedProviderId = "deterministic";

  if (params.rewriteLevel === "light" && !params.customNote?.trim()) {
    const replaceInText = (txt: string): string => {
      let out = txt;
      for (const pair of slotPairs) {
        if (pair.defaultTag && pair.defaultTag.trim()) {
          out = out.split(pair.defaultTag).join(pair.targetTag);
        }
        out = out.split(`[${pair.slot}]`).join(pair.targetTag);
        out = out.split(`{${pair.slot}}`).join(pair.targetTag);
        if (pair.slot && !out.includes(pair.targetTag)) {
          out = out.split(pair.slot).join(pair.targetTag);
        }
      }
      return out;
    };

    const targetTags = [...new Set(slotPairs.map((p) => p.targetTag))];
    nextBlueprint = {
      ...blueprint,
      beats: blueprint.beats.map((b) => {
        const nextVisual = replaceInText(b.visual_desc);
        const nextKeyframe = replaceInText(b.keyframe_prompt);
        const nextVideo = replaceInText(b.video_prompt);
        const mappedTags = (b.bound_asset_tags || []).map((t) => {
          const hit = slotPairs.find((p) => p.defaultTag === t);
          return hit ? hit.targetTag : t;
        });
        for (const t of targetTags) {
          if (
            (nextVisual.includes(t) || nextKeyframe.includes(t) || nextVideo.includes(t)) &&
            !mappedTags.includes(t)
          ) {
            mappedTags.push(t);
          }
        }
        return {
          ...b,
          visual_desc: nextVisual,
          keyframe_prompt: nextKeyframe,
          video_prompt: nextVideo,
          bound_asset_tags: mappedTags.slice(0, 5),
        };
      }),
      replaceable_slots: blueprint.replaceable_slots?.map((s) => {
        const hit = slotPairs.find((p) => p.slot === s.slot);
        return hit ? { ...s, default_tag: hit.targetTag } : s;
      }),
    };
  } else {
    const levelDesc =
      params.rewriteLevel === "light"
        ? "【轻度换壳】严格保留原镜头时长、景别、运镜节奏与构图，仅替换槽位主体并微调融合细节。"
        : params.rewriteLevel === "medium"
          ? "【中度改编】保留前 3 秒 Hook 钩子公式与整体快慢节奏，结合我方资产改写中后段卖点、反转与台词。"
          : "【深度重构】仅借鉴原片起承转合情绪节奏与爆款结构，彻底原创化改写场景、剧情与台词。";

    const systemPrompt = [
      "你是资深 AI 创意视频二创导演。",
      levelDesc,
      "严格只输出更新后的完整 CreativeBlueprint JSON（保留各 beat 结构，`keyframe_prompt` 与 `video_prompt` 中用 `@tag` 指代替换后的我方资产）。",
    ].join("\n\n");

    const userPrompt = [
      `【原蓝图 JSON】\n${JSON.stringify({ ...blueprint, analysis_meta: undefined, proposals: undefined }, null, 2)}`,
      `【槽位资产替换要求】\n${
        slotPairs.map((p) => `- 槽位「${p.slot}」替换为我方资产 ${p.targetTag}`).join("\n") || "（未指定槽位映射，按补充要求改写）"
      }`,
      params.customNote?.trim() ? `【用户补充改写要求】\n${params.customNote.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const resp = await invokeSelectedLlm(
      params.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          ep_uid: params.epUid,
          job_id: params.jobId,
          stage: "正在二次改写创意蓝图",
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;
    const parsed = extractJsonObject(resp.text);
    const rawBeats = Array.isArray(parsed.beats) ? (parsed.beats as Array<Record<string, unknown>>) : [];
    if (rawBeats.length === 0) throw new Error("二次改写未能输出有效节拍 beats");

    nextBlueprint = {
      ...blueprint,
      title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : blueprint.title,
      hook: typeof parsed.hook === "string" && parsed.hook.trim() ? parsed.hook.trim() : blueprint.hook,
      style_dna: typeof parsed.style_dna === "string" && parsed.style_dna.trim() ? parsed.style_dna.trim() : blueprint.style_dna,
      beats: rawBeats.map((rb, idx) => ({
        gid: `G${idx + 1}`,
        seconds: Number(rb.seconds) || blueprint.beats[idx]?.seconds || 10,
        title: String(rb.title || `镜头 ${idx + 1}`),
        visual_desc: String(rb.visual_desc || ""),
        camera_move: String(rb.camera_move || "稳定推进"),
        audio_narration: String(rb.audio_narration || ""),
        keyframe_prompt: String(rb.keyframe_prompt || rb.visual_desc || ""),
        video_prompt: String(rb.video_prompt || rb.visual_desc || ""),
        bound_asset_tags: Array.isArray(rb.bound_asset_tags) ? rb.bound_asset_tags.map(String) : [],
        recommended_video_mode:
          rb.recommended_video_mode === "first_frame" ||
          rb.recommended_video_mode === "first_last_frame" ||
          rb.recommended_video_mode === "multimodal_ref"
            ? rb.recommended_video_mode
            : blueprint.beats[idx]?.recommended_video_mode || "multimodal_ref",
      })),
    };
  }

  const saved = saveBlueprintAndGroups(db, params.epUid, nextBlueprint, {
    storyboardOnly: Boolean(params.storyboardOnly),
  });
  const groups = nextBlueprint.analysis_meta?.segments?.length
    ? attachSourceClipsToGroups(db, params.epUid, nextBlueprint.analysis_meta.segments)
    : saved.groups;

  return { usedProviderId, blueprint: saved.blueprint, groups };
}
