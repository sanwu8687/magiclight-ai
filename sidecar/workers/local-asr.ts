import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getFfmpegBinary } from "../orchestrator/auto-editor.js";
import type { StudioDb } from "../orchestrator/db.js";
import { detectHardwareProfile, getActiveAiEngineRow } from "../orchestrator/engine-center.js";
import { getLlmSnapshot } from "../orchestrator/llm-discovery.js";
import type { HardwareProfile, LocalAiToolsReport } from "../orchestrator/types.js";
import { checkDreaminaCliAvailable } from "./dreamina-worker.js";

const execFileAsync = promisify(execFile);

const FW_MODEL_PRIORITY = ["small", "base", "tiny", "medium", "large-v3", "large-v2"] as const;

export function detectCachedFasterWhisperModels(): string[] {
  const hfHome = process.env.HF_HOME?.trim() || path.join(os.homedir(), ".cache", "huggingface");
  const hubDir = path.join(hfHome, "hub");
  if (!fs.existsSync(hubDir)) return [];

  const cached: string[] = [];
  for (const size of FW_MODEL_PRIORITY) {
    const snapshotsDir = path.join(hubDir, `models--Systran--faster-whisper-${size}`, "snapshots");
    if (!fs.existsSync(snapshotsDir)) continue;
    try {
      const snaps = fs.readdirSync(snapshotsDir, { withFileTypes: true });
      const hasValidBin = snaps.some((entry) => {
        if (!entry.isDirectory()) return false;
        const binPath = path.join(snapshotsDir, entry.name, "model.bin");
        try {
          const st = fs.statSync(binPath);
          return st.isFile() && st.size > 1_000_000;
        } catch {
          return false;
        }
      });
      if (hasValidBin) {
        cached.push(size);
      }
    } catch {
      // ignore unreadable snapshot dirs
    }
  }
  return cached;
}

export function pickHardwareRecommendedVisionModel(
  visionModels: string[],
  hw: HardwareProfile | null,
): { model: string | null; reason: string } {
  if (visionModels.length === 0) {
    return { model: null, reason: "未检测到 Ollama 视觉模型" };
  }
  const sortOfficialFirst = (arr: string[]) =>
    [...arr].sort((a, b) => Number(a.includes("/")) - Number(b.includes("/")));
  const ordered = sortOfficialFirst(visionModels);
  const models7b = sortOfficialFirst(ordered.filter((m) => /(7b|8b|9b|11b|14b|32b)/i.test(m)));
  const models3b = sortOfficialFirst(ordered.filter((m) => /(3b|4b|2b|1\.5b|1b)/i.test(m)));

  const vram = hw?.vram_total_mb;
  if (typeof vram === "number" && vram >= 7500) {
    const chosen = models7b[0] || models3b[0] || ordered[0];
    return {
      model: chosen,
      reason: `检测到 ${hw?.gpu_name || "GPU"} (${Math.round(vram / 1024)}GB 显存)，优先使用高精度视觉模型 (${chosen})`,
    };
  }
  if (typeof vram === "number" && vram >= 3500) {
    const chosen = models3b[0] || models7b[0] || ordered[0];
    return {
      model: chosen,
      reason: `检测到 ${hw?.gpu_name || "GPU"} (${Math.round(vram / 1024)}GB 显存)，推荐轻量高速视觉模型 (${chosen})`,
    };
  }
  const chosen = models3b[0] || ordered[0];
  const ramGb = hw?.ram_total_mb ? Math.round(hw.ram_total_mb / 1024) : 0;
  return {
    model: chosen,
    reason: `按当前硬件条件（${ramGb > 0 ? `内存 ${ramGb}GB` : "CPU/共享显存"}），优先使用轻量视觉模型 (${chosen}) 保证流畅`,
  };
}

export interface AsrSegmentItem {
  start: number;
  end: number;
  text: string;
}

export interface LocalAsrResult {
  ok: boolean;
  status: "ok" | "no_audio" | "failed";
  engine: string;
  language?: string;
  segments: AsrSegmentItem[];
  fullText: string;
  error?: string;
}

let cachedToolsReport: { ts: number; data: LocalAiToolsReport } | null = null;

function resolveFfprobeBinary(): string {
  const ff = getFfmpegBinary();
  if (path.isAbsolute(ff)) {
    const dir = path.dirname(ff);
    const base = path.basename(ff).replace(/ffmpeg/i, "ffprobe");
    const candidate = path.join(dir, base);
    if (fs.existsSync(candidate)) return candidate;
  }
  return "ffprobe";
}

export async function detectLocalAiTools(force = false): Promise<LocalAiToolsReport> {
  if (!force && cachedToolsReport && Date.now() - cachedToolsReport.ts < 30_000) {
    return cachedToolsReport.data;
  }

  let pythonAvailable = false;
  let pythonVersion = "";
  let fasterWhisper = false;
  let openaiWhisper = false;
  let funasr = false;

  try {
    const { stdout } = await execFileAsync(
      "python",
      [
        "-c",
        "import sys,json,importlib.util as u; print(json.dumps({'ver':sys.version.split()[0],'fw':bool(u.find_spec('faster_whisper')),'ow':bool(u.find_spec('whisper')),'fa':bool(u.find_spec('funasr'))}))",
      ],
      { timeout: 8_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout.trim()) as { ver?: string; fw?: boolean; ow?: boolean; fa?: boolean };
    pythonAvailable = true;
    pythonVersion = parsed.ver || "python";
    fasterWhisper = Boolean(parsed.fw);
    openaiWhisper = Boolean(parsed.ow);
    funasr = Boolean(parsed.fa);
  } catch {
    pythonAvailable = false;
  }

  let ollamaRunning = false;
  let ollamaModels: string[] = [];
  let ollamaVisionModels: string[] = [];
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3_000);
    const resp = await fetch("http://127.0.0.1:11434/api/tags", { signal: ctrl.signal });
    clearTimeout(timer);
    if (resp.ok) {
      const json = (await resp.json()) as { models?: Array<{ name?: string; model?: string }> };
      ollamaRunning = true;
      ollamaModels = (json.models || []).map((m) => String(m.name || m.model || "")).filter(Boolean);
      ollamaVisionModels = ollamaModels.filter((n) => /(vl|vision|llava|minicpm|qwen2\.5vl|qwen3-vl)/i.test(n));
    }
  } catch {
    ollamaRunning = false;
  }

  const [llmSnap, dreaminaAvail, hwProfile] = await Promise.all([
    getLlmSnapshot().catch(() => ({ providers: [], selectedId: "codex", updatedAt: new Date().toISOString() })),
    checkDreaminaCliAvailable().catch(() => false),
    detectHardwareProfile({ force, skipSlowProbes: Boolean(process.env.VITEST) }).catch(() => null),
  ]);

  const cachedModels = detectCachedFasterWhisperModels();
  const recommendedModelSize = cachedModels[0] || "small";
  const visionPick = pickHardwareRecommendedVisionModel(ollamaVisionModels, hwProfile);

  const codexP = llmSnap.providers.find((p) => p.kind === "codex");
  const agyP = llmSnap.providers.find((p) => p.kind === "antigravity");

  const report: LocalAiToolsReport = {
    checkedAt: new Date().toISOString(),
    asr: {
      pythonAvailable,
      pythonVersion,
      fasterWhisper,
      openaiWhisper,
      funasr,
      recommendedEngine: fasterWhisper
        ? cachedModels.length > 0
          ? `faster-whisper (${recommendedModelSize} · 本地离线)`
          : "faster-whisper (CPU int8)"
        : openaiWhisper
          ? "openai-whisper (CPU)"
          : "unavailable",
      cachedModels,
      recommendedModelSize,
    },
    ollama: {
      running: ollamaRunning,
      models: ollamaModels,
      visionModels: ollamaVisionModels,
      defaultVisionModel: visionPick.model,
      recommendedReason: visionPick.reason,
    },
    cli: {
      codexAvailable: Boolean(codexP?.available),
      codexLabel: codexP?.label || "Codex CLI",
      antigravityAvailable: Boolean(agyP?.available),
      dreaminaAvailable: Boolean(dreaminaAvail),
    },
    hardware: hwProfile
      ? {
          gpuName: hwProfile.gpu_name,
          vramTotalMb: hwProfile.vram_total_mb,
          vramTier: hwProfile.vram_tier,
          ramTotalMb: hwProfile.ram_total_mb,
        }
      : undefined,
  };

  cachedToolsReport = { ts: Date.now(), data: report };
  return report;
}

async function videoHasAudioStream(videoPath: string): Promise<boolean> {
  try {
    const ffprobe = resolveFfprobeBinary();
    const { stdout } = await execFileAsync(
      ffprobe,
      ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "json", videoPath],
      { timeout: 10_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout || "{}") as { streams?: unknown[] };
    return Array.isArray(parsed.streams) && parsed.streams.length > 0;
  } catch {
    // Best effort: assume audio might exist and let ffmpeg try
    return true;
  }
}

export async function transcribeVideoAudioLocal(
  videoPath: string,
  workDir: string,
  opts?: { modelSize?: string; sensitivity?: "standard" | "high"; db?: StudioDb },
): Promise<LocalAsrResult> {
  if (!fs.existsSync(videoPath)) {
    return {
      ok: false,
      status: "failed",
      engine: "faster-whisper",
      segments: [],
      fullText: "",
      error: `视频文件不存在: ${videoPath}`,
    };
  }

  const hasAudio = await videoHasAudioStream(videoPath);
  if (!hasAudio) {
    return {
      ok: true,
      status: "no_audio",
      engine: "ffmpeg",
      segments: [],
      fullText: "",
    };
  }

  fs.mkdirSync(workDir, { recursive: true });
  const wavPath = path.join(workDir, "audio_16k.wav");
  const pyScriptPath = path.join(workDir, "_run_asr.py");
  const ff = getFfmpegBinary();

  try {
    await execFileAsync(
      ff,
      ["-y", "-loglevel", "error", "-i", videoPath, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", wavPath],
      { timeout: 30_000, windowsHide: true },
    );
  } catch (e) {
    return {
      ok: true,
      status: "no_audio",
      engine: "ffmpeg",
      segments: [],
      fullText: "",
      error: e instanceof Error ? e.message : String(e),
    };
  }

  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 1024) {
    return {
      ok: true,
      status: "no_audio",
      engine: "ffmpeg",
      segments: [],
      fullText: "",
    };
  }

  let preferredSize = opts?.modelSize?.trim() || "";
  if (!preferredSize && opts?.db) {
    try {
      const activeAsr = getActiveAiEngineRow(opts.db, "asr");
      if (activeAsr?.protocol === "python-faster-whisper" && activeAsr.model_name?.trim()) {
        preferredSize = activeAsr.model_name.trim();
      }
    } catch {
      // ignore db read errors
    }
  }
  const cachedModels = detectCachedFasterWhisperModels();
  if (!preferredSize) {
    preferredSize = cachedModels[0] || "small";
  }

  const localCandidates: string[] = [];
  if (cachedModels.includes(preferredSize)) {
    localCandidates.push(preferredSize);
  }
  for (const m of cachedModels) {
    if (!localCandidates.includes(m)) localCandidates.push(m);
  }
  const fallbackSize = cachedModels[0] || preferredSize || "small";
  const sensitivity = opts?.sensitivity === "high" ? "high" : "standard";

  const pySource = [
    "import json, sys",
    "wav_path = sys.argv[1]",
    "local_candidates = json.loads(sys.argv[2])",
    "fallback_size = sys.argv[3]",
    "sensitivity = sys.argv[4]",
    "def run_fw(model, sens):",
    "    if sens == 'high':",
    "        segs_iter, info = model.transcribe(wav_path, vad_filter=False, beam_size=5, condition_on_previous_text=False, no_speech_threshold=0.85)",
    "        segs = [{'start': round(float(s.start), 2), 'end': round(float(s.end), 2), 'text': (s.text or '').strip()} for s in segs_iter if (s.text or '').strip()]",
    "        return segs, info",
    "    segs_iter, info = model.transcribe(wav_path, vad_filter=True, vad_parameters={'min_silence_duration_ms': 300, 'threshold': 0.28}, beam_size=5, condition_on_previous_text=False)",
    "    segs = [{'start': round(float(s.start), 2), 'end': round(float(s.end), 2), 'text': (s.text or '').strip()} for s in segs_iter if (s.text or '').strip()]",
    "    if len(segs) == 0:",
    "        segs_iter2, info2 = model.transcribe(wav_path, vad_filter=False, beam_size=5, condition_on_previous_text=False, no_speech_threshold=0.85)",
    "        segs2 = [{'start': round(float(s.start), 2), 'end': round(float(s.end), 2), 'text': (s.text or '').strip()} for s in segs_iter2 if (s.text or '').strip()]",
    "        if len(segs2) > 0:",
    "            return segs2, info2",
    "    return segs, info",
    "fw_errors = []",
    "try:",
    "    from faster_whisper import WhisperModel",
    "    model = None",
    "    used_size = fallback_size",
    "    for sz in local_candidates:",
    "        try:",
    "            model = WhisperModel(sz, device='cpu', compute_type='int8', local_files_only=True)",
    "            used_size = sz",
    "            break",
    "        except Exception as e:",
    "            fw_errors.append(f'local:{sz}:{e}')",
    "    if model is None:",
    "        model = WhisperModel(fallback_size, device='cpu', compute_type='int8', local_files_only=False)",
    "        used_size = fallback_size",
    "    segs, info = run_fw(model, sensitivity)",
    "    print(json.dumps({'ok': True, 'engine': f'faster-whisper({used_size}, cpu-int8)', 'language': getattr(info, 'language', ''), 'segments': segs}, ensure_ascii=False))",
    "except Exception as fw_err:",
    "    fw_errors.append(str(fw_err))",
    "    try:",
    "        import whisper",
    "        m = whisper.load_model(fallback_size, device='cpu')",
    "        res = m.transcribe(wav_path, fp16=False)",
    "        segs = []",
    "        for s in res.get('segments', []):",
    "            txt = str(s.get('text', '')).strip()",
    "            if txt:",
    "                segs.append({'start': round(float(s.get('start', 0)), 2), 'end': round(float(s.get('end', 0)), 2), 'text': txt})",
    "        print(json.dumps({'ok': True, 'engine': 'openai-whisper(cpu)', 'language': str(res.get('language', '')), 'segments': segs}, ensure_ascii=False))",
    "    except Exception as ow_err:",
    "        print(json.dumps({'ok': False, 'engine': 'none', 'error': ' ; '.join(fw_errors) + f' / {ow_err}'}, ensure_ascii=False))",
  ].join("\n");

  fs.writeFileSync(pyScriptPath, pyScriptPath ? pySource : "", "utf-8");

  try {
    const { stdout } = await execFileAsync(
      "python",
      [pyScriptPath, wavPath, JSON.stringify(localCandidates), fallbackSize, sensitivity],
      {
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          HF_ENDPOINT: process.env.HF_ENDPOINT || "https://hf-mirror.com",
          HF_HUB_DISABLE_TELEMETRY: "1",
        },
      },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      ok?: boolean;
      engine?: string;
      language?: string;
      segments?: AsrSegmentItem[];
      error?: string;
    };
    if (!parsed.ok) {
      return {
        ok: false,
        status: "failed",
        engine: parsed.engine || "faster-whisper",
        segments: [],
        fullText: "",
        error: parsed.error || "本机 Python ASR 转写失败",
      };
    }
    const segs = Array.isArray(parsed.segments) ? parsed.segments : [];
    const fullText = segs.map((s) => `[${s.start}s-${s.end}s] ${s.text}`).join("\n");
    return {
      ok: true,
      status: "ok",
      engine: parsed.engine || "faster-whisper(cpu-int8)",
      language: parsed.language,
      segments: segs,
      fullText,
    };
  } catch (e) {
    return {
      ok: false,
      status: "failed",
      engine: "faster-whisper",
      segments: [],
      fullText: "",
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    try {
      if (fs.existsSync(pyScriptPath)) fs.unlinkSync(pyScriptPath);
    } catch {
      // ignore cleanup
    }
  }
}

export function alignTranscriptToSegments(
  asrSegments: AsrSegmentItem[],
  videoSegments: Array<{ start_sec: number; end_sec: number }>,
): string[] {
  const assignedPerSeg: number[][] = videoSegments.map(() => []);
  const assignedAsrIndices = new Set<number>();

  videoSegments.forEach((vs, vIdx) => {
    asrSegments.forEach((asr, aIdx) => {
      const mid = (asr.start + asr.end) * 0.5;
      if (
        (mid >= vs.start_sec - 0.15 && mid <= vs.end_sec + 0.15) ||
        (asr.start < vs.end_sec && asr.end > vs.start_sec && asr.end - asr.start < 1.0)
      ) {
        if (!assignedPerSeg[vIdx].includes(aIdx)) {
          assignedPerSeg[vIdx].push(aIdx);
          assignedAsrIndices.add(aIdx);
        }
      }
    });
  });

  // Fallback for segments with 0 matched lines that still substantially overlap (>= 1.2s) a dialogue segment
  videoSegments.forEach((vs, vIdx) => {
    if (assignedPerSeg[vIdx].length > 0) return;
    const minOverlap = Math.min(1.2, Math.max(0.6, (vs.end_sec - vs.start_sec) * 0.5));
    const candidates: Array<{ aIdx: number; unassigned: boolean; overlap: number }> = [];
    asrSegments.forEach((asr, aIdx) => {
      const overlap = Math.min(asr.end, vs.end_sec) - Math.max(asr.start, vs.start_sec);
      if (overlap >= minOverlap) {
        candidates.push({ aIdx, unassigned: !assignedAsrIndices.has(aIdx), overlap });
      }
    });
    const unassignedCandidates = candidates.filter((c) => c.unassigned);
    const picked = unassignedCandidates.length > 0 ? unassignedCandidates : candidates;
    for (const c of picked) {
      if (!assignedPerSeg[vIdx].includes(c.aIdx)) {
        assignedPerSeg[vIdx].push(c.aIdx);
        assignedAsrIndices.add(c.aIdx);
      }
    }
  });

  return assignedPerSeg.map((indices) => {
    const lines: string[] = [];
    for (const aIdx of indices) {
      const txt = asrSegments[aIdx]?.text;
      if (txt && !lines.includes(txt)) {
        lines.push(txt);
      }
    }
    return lines.join(" ");
  });
}
