import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import type { StudioDb } from "../orchestrator/db.js";
import {
  type AiEngineDbRow,
  detectHardwareProfile,
  invalidateHardwareCache,
  seedDefaultAiEngines,
} from "../orchestrator/engine-center.js";
import { sseHub } from "../orchestrator/sse.js";
import type { EngineDeployJob, EngineDeployPreflight } from "../orchestrator/types.js";

interface DeploySpec {
  deploy_id: string;
  title: string;
  kind: "ollama_pull" | "python_whisper";
  default_model: string;
  cn_mirror_ref: string;
  official_ref: string;
  mirror_url: string;
  estimated_disk_mb: number;
  recommended_vram_mb: number;
}

const DEPLOY_SPECS: Record<string, DeploySpec> = {
  ollama_qwen25_7b: {
    deploy_id: "ollama_qwen25_7b",
    title: "Qwen2.5 7B 本地文本大模型",
    kind: "ollama_pull",
    default_model: "qwen2.5:7b-instruct",
    cn_mirror_ref: "modelscope.cn/Qwen/Qwen2.5-7B-Instruct-GGUF:Q4_K_M",
    official_ref: "qwen2.5:7b-instruct",
    mirror_url: "https://modelscope.cn/",
    estimated_disk_mb: 4800,
    recommended_vram_mb: 5200,
  },
  ollama_qwen25vl_3b: {
    deploy_id: "ollama_qwen25vl_3b",
    title: "Qwen2.5-VL 3B 本地视觉反推模型",
    kind: "ollama_pull",
    default_model: "qwen2.5vl:3b",
    cn_mirror_ref: "modelscope.cn/unsloth/Qwen2.5-VL-3B-Instruct-GGUF:Q4_K_M",
    official_ref: "qwen2.5vl:3b",
    mirror_url: "https://modelscope.cn/",
    estimated_disk_mb: 2800,
    recommended_vram_mb: 3500,
  },
  ollama_qwen25vl_7b: {
    deploy_id: "ollama_qwen25vl_7b",
    title: "Qwen2.5-VL 7B 高精度本地视觉模型",
    kind: "ollama_pull",
    default_model: "qwen2.5vl:7b",
    cn_mirror_ref: "modelscope.cn/unsloth/Qwen2.5-VL-7B-Instruct-GGUF:Q4_K_M",
    official_ref: "qwen2.5vl:7b",
    mirror_url: "https://modelscope.cn/",
    estimated_disk_mb: 5600,
    recommended_vram_mb: 7500,
  },
  faster_whisper_small: {
    deploy_id: "faster_whisper_small",
    title: "Faster-Whisper 本地语音识别 (small int8)",
    kind: "python_whisper",
    default_model: "small",
    cn_mirror_ref: "https://hf-mirror.com",
    official_ref: "https://huggingface.co",
    mirror_url: "https://hf-mirror.com + https://pypi.tuna.tsinghua.edu.cn/simple",
    estimated_disk_mb: 650,
    recommended_vram_mb: 1200,
  },
};

function resolveDeploySpec(row: AiEngineDbRow): DeploySpec | null {
  let extra: Record<string, unknown> = {};
  try {
    extra = JSON.parse(row.extra_config_json || "{}") as Record<string, unknown>;
  } catch {
    extra = {};
  }
  const deployId = typeof extra.deploy_id === "string" ? extra.deploy_id : "";
  if (deployId && DEPLOY_SPECS[deployId]) {
    return DEPLOY_SPECS[deployId];
  }
  if (row.protocol === "ollama" || row.protocol === "hybrid-ollama-cli") {
    return {
      deploy_id: `custom_ollama_${row.id}`,
      title: row.name,
      kind: "ollama_pull",
      default_model: row.model_name,
      cn_mirror_ref: row.model_name.includes("modelscope.cn") ? row.model_name : row.model_name,
      official_ref: row.model_name,
      mirror_url: "https://modelscope.cn/",
      estimated_disk_mb: 4500,
      recommended_vram_mb: Number(extra.vram_req_mb || 4500),
    };
  }
  if (row.protocol === "python-faster-whisper") {
    return DEPLOY_SPECS.faster_whisper_small;
  }
  return null;
}

const activeJobs = new Map<string, { state: EngineDeployJob; child?: ChildProcess }>();

export function listEngineDeployJobs(): EngineDeployJob[] {
  return [...activeJobs.values()].map((entry) => entry.state).reverse();
}

export function getEngineDeployJob(jobId: string): EngineDeployJob | null {
  return activeJobs.get(jobId)?.state || null;
}

export async function preflightEngineDeploy(
  db: StudioDb,
  engineId: string,
  mirror: "cn" | "official" = "cn",
): Promise<EngineDeployPreflight> {
  seedDefaultAiEngines(db);
  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow | undefined;
  if (!row) throw new Error(`未找到引擎 ${engineId}`);

  const spec = resolveDeploySpec(row);
  if (!spec) {
    throw new Error(`引擎「${row.name}」为云端 API 或手动工具，无需本地下载部署`);
  }

  const hw = await detectHardwareProfile({ force: true });
  const blockers: string[] = [];
  const warnings: string[] = [];
  let requiresManualOllama = false;

  if (spec.kind === "ollama_pull") {
    if (!hw.ollama_installed) {
      requiresManualOllama = true;
      blockers.push("本机尚未安装 Ollama 运行时（点击下方“安装 Ollama”或手动运行 winget install Ollama.Ollama）");
    } else if (!hw.ollama_running) {
      warnings.push("Ollama 已安装但后台服务未响应，启动部署前请确保已打开 Ollama 托盘程序或运行 ollama serve");
    }
    if (hw.vram_total_mb !== null && hw.vram_total_mb < spec.recommended_vram_mb) {
      warnings.push(
        `当前显存 ${hw.vram_total_mb} MB 小于推荐值 ${spec.recommended_vram_mb} MB，推理可能溢出到系统内存导致速度变慢`,
      );
    } else if (hw.vram_total_mb === null) {
      warnings.push("未检测到 NVIDIA 独立显卡，Ollama 将以纯 CPU 模式运行（速度较慢）");
    }
  } else if (spec.kind === "python_whisper") {
    if (!hw.python_available) {
      blockers.push("未检测到本机 Python 环境，请先安装 Python 3.10+ 并加入 PATH");
    }
  }

  if (hw.disk_free_mb !== null && hw.disk_free_mb < spec.estimated_disk_mb + 1024) {
    blockers.push(
      `可用磁盘空间不足：剩余 ${hw.disk_free_mb} MB，部署约需 ${spec.estimated_disk_mb} MB + 1GB 缓冲`,
    );
  }

  const deployCommand =
    spec.kind === "ollama_pull"
      ? `ollama pull ${mirror === "cn" ? spec.cn_mirror_ref : spec.official_ref}`
      : `pip install -i https://pypi.tuna.tsinghua.edu.cn/simple faster-whisper && python -c "from faster_whisper import WhisperModel; WhisperModel('${row.model_name || "small"}', device='cpu', compute_type='int8')"`;

  return {
    engine_id: row.id,
    deploy_id: spec.deploy_id,
    title: spec.title,
    can_deploy: blockers.length === 0,
    blockers,
    warnings,
    estimated_disk_mb: spec.estimated_disk_mb,
    recommended_vram_mb: spec.recommended_vram_mb,
    mirror,
    mirror_url: spec.mirror_url,
    deploy_command: deployCommand,
    requires_manual_ollama_install: requiresManualOllama,
    ollama_download_url: requiresManualOllama ? "https://ollama.com/download" : undefined,
  };
}

function appendJobLog(job: EngineDeployJob, line: string): void {
  const clean = line.replace(/\r/g, "").trim();
  if (!clean) return;
  job.logs.push(clean);
  if (job.logs.length > 160) {
    job.logs.splice(0, job.logs.length - 160);
  }
  const pctMatch = clean.match(/(\d{1,3})%/);
  if (pctMatch) {
    const pct = Math.min(99, Math.max(1, Number(pctMatch[1])));
    if (pct >= job.progress_pct) job.progress_pct = pct;
  }
}

export async function startEngineDeploy(
  db: StudioDb,
  engineId: string,
  opts?: { mirror?: "cn" | "official"; modelName?: string },
): Promise<EngineDeployJob> {
  const mirror = opts?.mirror === "official" ? "official" : "cn";
  const preflight = await preflightEngineDeploy(db, engineId, mirror);
  if (!preflight.can_deploy) {
    throw new Error(preflight.blockers.join("；"));
  }

  const row = db.prepare("SELECT * FROM ai_engines WHERE id = ?").get(engineId) as AiEngineDbRow;
  const spec = resolveDeploySpec(row)!;

  const jobId = `deploy_${crypto.randomBytes(4).toString("hex")}`;
  const state: EngineDeployJob = {
    job_id: jobId,
    engine_id: row.id,
    deploy_id: spec.deploy_id,
    title: spec.title,
    mirror,
    status: "RUNNING",
    progress_pct: 5,
    stage_detail: `正在通过 ${mirror === "cn" ? "国内加速镜像" : "官方源"} 拉取部署...`,
    logs: [`[Preflight] 命令：${preflight.deploy_command}`],
    error: null,
    started_at: new Date().toISOString(),
    finished_at: null,
  };

  let cmd = "";
  let args: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1" };

  if (spec.kind === "ollama_pull") {
    const modelRef = opts?.modelName?.trim() || (mirror === "cn" ? spec.cn_mirror_ref : spec.official_ref);
    cmd = "ollama";
    args = ["pull", modelRef];
  } else {
    const whisperModel = (opts?.modelName?.trim() || row.model_name || "small").replace(/[^a-zA-Z0-9._-]/g, "");
    if (mirror === "cn") {
      env.HF_ENDPOINT = "https://hf-mirror.com";
    }
    const pipIndex = mirror === "cn" ? " -i https://pypi.tuna.tsinghua.edu.cn/simple" : "";
    cmd = "python";
    args = [
      "-c",
      [
        "import subprocess, sys, importlib.util",
        "if not importlib.util.find_spec('faster_whisper'):",
        `    subprocess.check_call([sys.executable, '-m', 'pip', 'install'${pipIndex ? `, '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'` : ""}, 'faster-whisper'])`,
        "from faster_whisper import WhisperModel",
        `WhisperModel('${whisperModel}', device='cpu', compute_type='int8')`,
        "print('FASTER_WHISPER_READY 100%')",
      ].join("\n"),
    ];
  }

  const child = spawn(cmd, args, { env, windowsHide: true });
  activeJobs.set(jobId, { state, child });
  sseHub.broadcast("engine-deploy:updated", state);

  const handleChunk = (buf: Buffer) => {
    const text = buf.toString("utf-8");
    for (const line of text.split(/\r?\n/)) {
      appendJobLog(state, line);
    }
    sseHub.broadcast("engine-deploy:updated", state);
  };

  child.stdout?.on("data", handleChunk);
  child.stderr?.on("data", handleChunk);

  child.on("error", (err) => {
    state.status = "FAILED";
    state.error = err.message;
    state.stage_detail = "部署进程启动失败";
    state.finished_at = new Date().toISOString();
    appendJobLog(state, `ERROR: ${err.message}`);
    sseHub.broadcast("engine-deploy:updated", state);
  });

  child.on("close", (code) => {
    if (state.status === "CANCELLED") {
      state.finished_at = new Date().toISOString();
      sseHub.broadcast("engine-deploy:updated", state);
      return;
    }
    state.finished_at = new Date().toISOString();
    if (code === 0) {
      state.status = "SUCCEEDED";
      state.progress_pct = 100;
      state.stage_detail = "部署成功，模型已就绪";
      if (spec.kind === "ollama_pull" && mirror === "cn") {
        // Persist the actual pulled mirror ref on the engine row so /api/tags match passes immediately
        db.prepare(
          `UPDATE ai_engines
           SET model_name = ?, status = CASE WHEN is_active = 1 THEN 'ACTIVE' ELSE 'READY' END,
               last_error = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        ).run(args[1] || spec.cn_mirror_ref, row.id);
      } else {
        db.prepare(
          `UPDATE ai_engines
           SET status = CASE WHEN is_active = 1 THEN 'ACTIVE' ELSE 'READY' END,
               last_error = NULL, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
        ).run(row.id);
      }
      invalidateHardwareCache();
      sseHub.broadcast("engines:updated", { engine_id: row.id, engine_type: row.engine_type });
    } else {
      state.status = "FAILED";
      state.error = `部署退出码 ${code}，请查看日志排查网络或磁盘空间`;
      state.stage_detail = "部署失败";
    }
    sseHub.broadcast("engine-deploy:updated", state);
  });

  return state;
}

export function cancelEngineDeployJob(jobId: string): EngineDeployJob {
  const entry = activeJobs.get(jobId);
  if (!entry) throw new Error(`未找到部署任务 ${jobId}`);
  if (entry.state.status === "RUNNING") {
    entry.state.status = "CANCELLED";
    entry.state.stage_detail = "用户已取消部署";
    entry.state.finished_at = new Date().toISOString();
    try {
      entry.child?.kill();
    } catch {
      // ignore kill errors
    }
    sseHub.broadcast("engine-deploy:updated", entry.state);
  }
  return entry.state;
}
