import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildGroupSnapshots,
  extractFirstJsonObject,
  getFfmpegBinary,
  type AiEditAction,
  type AiEditGoal,
  validateAiEditActions,
} from "../orchestrator/auto-editor.js";
import { runWithConcurrency } from "../orchestrator/concurrency.js";
import type { StudioDb } from "../orchestrator/db.js";
import { resolveEpisodeFile } from "../orchestrator/episode-files.js";
import { getEpisodeDir, getProjectDir } from "../orchestrator/fingerprint.js";
import { sseHub } from "../orchestrator/sse.js";
import { loadStudioSettings, readCodexConfig } from "../orchestrator/studio-settings.js";
import type { DrawGroupRow, EpisodeRow, ProjectRow, VideoTakeRow } from "../orchestrator/types.js";

const execFileAsync = promisify(execFile);

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface CodexDirectorEvent {
  ts: string;
  epUid: string;
  kind: "thread" | "reasoning" | "command" | "tool" | "message" | "status" | "error";
  text: string;
  detail?: string;
}

export interface CodexDirectorHistoryItem {
  role: "user" | "assistant";
  text: string;
  ts: string;
  actionsCount?: number;
  attachedImagesCount?: number;
}

export interface CodexDirectorSessionState {
  epUid: string;
  threadId: string | null;
  lastSandboxMode: CodexSandboxMode;
  model: string;
  reasoningEffort: string;
  codexAvailable: boolean;
  history: CodexDirectorHistoryItem[];
}

export interface CodexDirectorTurnResult {
  epUid: string;
  threadId: string | null;
  model: string;
  sandboxMode: CodexSandboxMode;
  attachedImages: string[];
  events: CodexDirectorEvent[];
  reply: string;
  summary: string;
  actions: AiEditAction[];
  usedProviderId: string;
}

interface InternalSession {
  threadId: string | null;
  lastSandboxMode: CodexSandboxMode;
  history: CodexDirectorHistoryItem[];
}

const sessionStore = new Map<string, InternalSession>();

const GOAL_GUIDANCE: Record<AiEditGoal, string> = {
  tighten_pacing:
    "目标：紧凑化短剧节奏。优先裁剪片段首尾静止帧、无效气口和拖沓空镜，让前3秒冲突立起，单镜切换更利落。",
  emotion_beats:
    "目标：情绪卡点与多卡优选。对照剧本冲突峰值与各 Take 画面拼帧，评估是否存在更适合切为主轨的备选 Take，对情绪衔接断开的单元标注裁剪或返修。",
  dialogue_sync:
    "目标：台词与画面时长对齐核对。核对每个单元内的台词长度、口型情绪与实际成片时长是否匹配，提出 trim 裁切或打回重抽建议。",
  custom:
    "目标：严格遵循剪辑师自定义导演指令，充分利用本机工作区上下文（剧本、分镜、提示词、抽帧画面与视频文件）产出精确可执行的剪辑与返修指令。",
};

function getOrCreateInternalSession(epUid: string): InternalSession {
  let s = sessionStore.get(epUid);
  if (!s) {
    s = { threadId: null, lastSandboxMode: "workspace-write", history: [] };
    sessionStore.set(epUid, s);
  }
  return s;
}

export async function isLocalCodexCliAvailable(): Promise<boolean> {
  const cmd = process.platform === "win32" ? "codex.cmd" : "codex";
  try {
    await execFileAsync(cmd, ["--version"], {
      timeout: 5000,
      shell: process.platform === "win32",
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function getCodexDirectorSession(epUid: string): Promise<CodexDirectorSessionState> {
  const s = getOrCreateInternalSession(epUid);
  const cfg = readCodexConfig();
  const settings = loadStudioSettings();
  const available = await isLocalCodexCliAvailable();
  return {
    epUid,
    threadId: s.threadId,
    lastSandboxMode: s.lastSandboxMode,
    model: cfg.model || settings.codexModel || "gpt-5.6-sol",
    reasoningEffort: cfg.reasoningEffort || settings.codexReasoningEffort || "low",
    codexAvailable: available,
    history: [...s.history],
  };
}

export function resetCodexDirectorSession(epUid: string): CodexDirectorSessionState {
  const cfg = readCodexConfig();
  const settings = loadStudioSettings();
  sessionStore.set(epUid, { threadId: null, lastSandboxMode: "workspace-write", history: [] });
  return {
    epUid,
    threadId: null,
    lastSandboxMode: "workspace-write",
    model: cfg.model || settings.codexModel || "gpt-5.6-sol",
    reasoningEffort: cfg.reasoningEffort || settings.codexReasoningEffort || "low",
    codexAvailable: true,
    history: [],
  };
}

export async function extractEpisodeContactSheets(
  epDir: string,
  groups: DrawGroupRow[],
  takesByGroup: Map<string, VideoTakeRow[]>,
  maxSheets = 10,
): Promise<string[]> {
  const outDir = path.join(epDir, "06_timeline", ".codex_frames");
  fs.mkdirSync(outDir, { recursive: true });
  const ff = getFfmpegBinary();
  const created: string[] = [];

  // Prioritize MAIN_V1 across groups first, then standbys up to maxSheets
  const candidates: Array<{ g: DrawGroupRow; take: VideoTakeRow; absPath: string }> = [];
  for (const g of groups) {
    const takes = (takesByGroup.get(g.group_uid) || []).filter(
      (t) => t.status === "COMPLETED" && t.rel_file_path && fs.existsSync(path.join(epDir, t.rel_file_path)),
    );
    const ordered = [...takes].sort((a, b) => {
      if (a.timeline_role === "MAIN_V1" && b.timeline_role !== "MAIN_V1") return -1;
      if (b.timeline_role === "MAIN_V1" && a.timeline_role !== "MAIN_V1") return 1;
      return a.take_num - b.take_num;
    });
    for (const take of ordered) {
      candidates.push({ g, take, absPath: path.join(epDir, take.rel_file_path!) });
    }
  }

  const slice = candidates.slice(0, maxSheets);
  const concurrency = Math.min(4, Math.max(2, os.cpus().length || 2));
  const results = await runWithConcurrency(slice, concurrency, async ({ g, take, absPath }) => {
    const outPath = path.join(outDir, `${g.gid}_t${take.take_num}.jpg`);
    const dur = Math.max(1.2, take.actual_duration_sec || g.seconds || 5);
    const t1 = Math.max(0.05, dur * 0.1).toFixed(2);
    const t2 = Math.max(0.2, dur * 0.5).toFixed(2);
    const t3 = Math.max(0.4, dur * 0.88).toFixed(2);
    try {
      await execFileAsync(
        ff,
        [
          "-y",
          "-loglevel",
          "error",
          "-ss",
          t1,
          "-i",
          absPath,
          "-ss",
          t2,
          "-i",
          absPath,
          "-ss",
          t3,
          "-i",
          absPath,
          "-filter_complex",
          "[0:v]scale=320:-2[a];[1:v]scale=320:-2[b];[2:v]scale=320:-2[c];[a][b][c]hstack=inputs=3",
          "-frames:v",
          "1",
          "-q:v",
          "4",
          outPath,
        ],
        { timeout: 20_000, windowsHide: true },
      );
      return fs.existsSync(outPath) ? outPath : null;
    } catch {
      return null;
    }
  });

  for (const p of results) {
    if (p) created.push(p);
  }

  return created;
}

export function buildCodexDirectorArgs(opts: {
  epDir: string;
  projectDir: string;
  model?: string;
  reasoningEffort?: string;
  sandboxMode: CodexSandboxMode;
  imagePaths: string[];
  outputSchemaPath: string;
  outputFilePath: string;
  threadId?: string | null;
}): string[] {
  const tid = opts.threadId?.trim();
  const baseFlags = [
    "--skip-git-repo-check",
    "--json",
    ...(opts.model ? ["-m", opts.model] : []),
    ...(opts.reasoningEffort ? ["-c", `model_reasoning_effort=${opts.reasoningEffort}`] : []),
    ...opts.imagePaths.flatMap((img) => ["-i", img]),
    "--output-schema",
    opts.outputSchemaPath,
    "-o",
    opts.outputFilePath,
  ];

  if (tid) {
    return [
      "exec",
      "resume",
      tid,
      ...(opts.sandboxMode === "danger-full-access" ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
      ...baseFlags,
      "-",
    ];
  }

  return [
    "exec",
    "-C",
    opts.epDir,
    "--add-dir",
    opts.projectDir,
    "-s",
    opts.sandboxMode,
    ...(opts.sandboxMode === "workspace-write" ? ["--approve-for-me"] : []),
    ...baseFlags,
    "-",
  ];
}

function summarizeRecord(rec: unknown): string {
  if (!rec || typeof rec !== "object") return "";
  const obj = rec as Record<string, unknown>;
  if (typeof obj.text === "string" && obj.text.trim()) return obj.text.trim();
  if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  if (typeof obj.command === "string" && obj.command.trim()) return obj.command.trim();
  return "";
}

export function parseCodexJsonlLine(
  line: string,
  epUid: string,
): { threadId?: string; event?: CodexDirectorEvent; agentMessage?: string } {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return {};

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const ts = new Date().toISOString();
    const type = String(obj.type || "");

    if (type === "thread.started" && typeof obj.thread_id === "string") {
      return {
        threadId: obj.thread_id,
        event: {
          ts,
          epUid,
          kind: "thread",
          text: `已建立 Codex 会话 (${obj.thread_id.slice(0, 8)})`,
        },
      };
    }

    if (type === "error" || type === "turn.failed") {
      const msg =
        (typeof obj.message === "string" && obj.message) ||
        summarizeRecord(obj.error) ||
        "Codex 执行返回错误";
      return {
        event: { ts, epUid, kind: "error", text: msg },
      };
    }

    if (type === "item.started" || type === "item.updated" || type === "item.completed") {
      const item = (obj.item && typeof obj.item === "object" ? obj.item : {}) as Record<string, unknown>;
      const itemType = String(item.type || "");
      const phase = type === "item.started" ? "开始" : type === "item.completed" ? "完成" : "进行中";

      if (itemType === "reasoning") {
        const text = summarizeRecord(item);
        if (!text) return {};
        return {
          event: { ts, epUid, kind: "reasoning", text: text.slice(0, 260) },
        };
      }

      if (itemType === "command_execution") {
        const cmd = String(item.command || "");
        const out = typeof item.aggregated_output === "string" ? item.aggregated_output.slice(0, 300) : undefined;
        return {
          event: {
            ts,
            epUid,
            kind: "command",
            text: `[${phase}命令] ${cmd.slice(0, 180)}`,
            detail: out,
          },
        };
      }

      if (itemType === "mcp_tool_call") {
        const toolName = `${String(item.server || "mcp")}.${String(item.tool || "call")}`;
        return {
          event: { ts, epUid, kind: "tool", text: `[${phase}工具] ${toolName}` },
        };
      }

      if (itemType === "file_change") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        return {
          event: {
            ts,
            epUid,
            kind: "tool",
            text: `[文件操作] 变更 ${changes.length} 处`,
          },
        };
      }

      if (itemType === "agent_message" && type === "item.completed") {
        const text = summarizeRecord(item);
        return {
          agentMessage: text,
          event: {
            ts,
            epUid,
            kind: "message",
            text: "Codex 导演已生成结构化剪辑建议",
          },
        };
      }
    }
  } catch {
    return {};
  }

  return {};
}

function buildActionOutputSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "reply", "actions"],
    properties: {
      summary: { type: "string" },
      reply: { type: "string" },
      actions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: [
            "id",
            "type",
            "group_uid",
            "gid",
            "take_uid",
            "trim_in_sec",
            "trim_out_sec",
            "defect_tags",
            "timecode_sec",
            "reason",
          ],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["trim", "switch_take", "flag_rework"] },
            group_uid: { type: "string" },
            gid: { type: "string" },
            take_uid: { type: ["string", "null"] },
            trim_in_sec: { type: ["number", "null"] },
            trim_out_sec: { type: ["number", "null"] },
            defect_tags: { type: ["array", "null"], items: { type: "string" } },
            timecode_sec: { type: ["number", "null"] },
            reason: { type: "string" },
          },
        },
      },
    },
  };
}

function quoteWinArg(arg: string): string {
  if (/[\s"&|<>^()]/.test(arg)) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return arg;
}

export async function runCodexDirectorTurn(
  db: StudioDb,
  epUid: string,
  opts: {
    goal?: AiEditGoal;
    message?: string;
    sandboxMode?: CodexSandboxMode;
    attachFrames?: boolean;
    resetSession?: boolean;
    model?: string;
    reasoningEffort?: string;
  } = {},
): Promise<CodexDirectorTurnResult> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const projectDir = getProjectDir(proj);

  if (opts.resetSession) {
    resetCodexDirectorSession(epUid);
  }
  const session = getOrCreateInternalSession(epUid);
  const cfg = readCodexConfig();
  const settings = loadStudioSettings();

  const model = opts.model?.trim() || cfg.model || settings.codexModel || "gpt-5.6-sol";
  const reasoningEffort =
    opts.reasoningEffort?.trim() || cfg.reasoningEffort || settings.codexReasoningEffort || "low";
  const sandboxMode: CodexSandboxMode = opts.sandboxMode || session.lastSandboxMode || "workspace-write";

  const emit = (kind: CodexDirectorEvent["kind"], text: string, detail?: string): CodexDirectorEvent => {
    const ev: CodexDirectorEvent = { ts: new Date().toISOString(), epUid, kind, text, detail };
    sseHub.broadcast("director:event", ev);
    return ev;
  };

  const events: CodexDirectorEvent[] = [];
  const snapshots = buildGroupSnapshots(db, epUid);
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  const takesByGroup = new Map<string, VideoTakeRow[]>();
  for (const g of groups) {
    const takes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' ORDER BY take_num ASC")
      .all(g.group_uid) as VideoTakeRow[];
    takesByGroup.set(g.group_uid, takes);
  }

  let attachedImages: string[] = [];
  if (opts.attachFrames !== false) {
    events.push(emit("status", "正在通过 FFmpeg 提取关键 Take 三段式拼帧图供 Codex 视觉看片..."));
    attachedImages = await extractEpisodeContactSheets(epDir, groups, takesByGroup);
    if (attachedImages.length > 0) {
      events.push(emit("status", `已附带 ${attachedImages.length} 张三联帧拼图 (-i)`));
    }
  }

  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  const sbPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
  const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
  const goal = opts.goal || "tighten_pacing";
  const userMessage = opts.message?.trim() || "";

  const isResume = Boolean(session.threadId);
  const prompt = isResume
    ? [
        `剧集 ${ep.episode_id} 继续多轮导演沟通。`,
        userMessage ? `剪辑师最新指令：${userMessage}` : `目标更新：${GOAL_GUIDANCE[goal]}`,
        attachedImages.length > 0
          ? `已附带最新关键帧拼图（每张为 首/中/尾 3帧横向拼接）：${attachedImages.map((p) => path.basename(p)).join(", ")}`
          : "",
        `最新时间线与 Take 快照：\n${JSON.stringify(snapshots, null, 2)}`,
        "请直接结合前述上下文、本地素材文件与最新指令，严格按输出 Schema 返回更新后的 summary、reply 与 actions。",
      ]
        .filter(Boolean)
        .join("\n\n")
    : [
        "你是【魔光 AI】短剧总导演兼资深剪辑师，当前在本地拥有完整的 Codex CLI 工作区权限与视觉看片能力。",
        `工作区路径：`,
        `- 当前分集根目录（cwd）：${epDir}`,
        `- 剧目总根目录（--add-dir）：${projectDir}`,
        `- 剧本文件：${scriptPath}`,
        `- 电影分镜脚本：${sbPath}`,
        `- Seedance 提示词：${draftPath}`,
        `- 视频成片目录：${path.join(epDir, "05_takes")}`,
        `- 时间线导出目录：${path.join(epDir, "06_timeline")}`,
        "",
        "能力提示：",
        "1. 你可以查看随附的 -i 关键帧拼图（每张从左到右分别是该 Take 10%、50%、88% 时刻画面）来识别穿模、黑帧、口型/情绪偏差或构图问题。",
        "2. 如需核对更细的台词原文、音频静音点或长文本细节，可直接读取上述路径文件或运行 ffprobe/ffmpeg 检查视频流信息（但不要擅自破坏性修改数据库文件）。",
        "",
        `剪辑目标：${GOAL_GUIDANCE[goal]}`,
        userMessage ? `剪辑师具体指令：${userMessage}` : "",
        "",
        `当前所有单元与视频 Take 快照：\n${JSON.stringify(snapshots, null, 2)}`,
        "",
        "输出严格要求：",
        "- summary：80字以内整集剪辑诊断。",
        "- reply：详细、有导演视角的中文回复（含各卡画面评价、节奏分析与操作建议）。",
        "- actions：可勾选一键应用到时间线的结构化指令数组（trim / switch_take / flag_rework）。不需要字段请填 null；必须精确使用上述 snapshots 中的 group_uid 和 take_uid。",
      ]
        .filter(Boolean)
        .join("\n");

  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const schemaPath = path.join(os.tmpdir(), `magiclight_codex_schema_${stamp}.json`);
  const outPath = path.join(os.tmpdir(), `magiclight_codex_out_${stamp}.json`);
  fs.writeFileSync(schemaPath, JSON.stringify(buildActionOutputSchema(), null, 2), "utf-8");

  const rawArgs = buildCodexDirectorArgs({
    epDir,
    projectDir,
    model,
    reasoningEffort,
    sandboxMode,
    imagePaths: attachedImages,
    outputSchemaPath: schemaPath,
    outputFilePath: outPath,
    threadId: session.threadId,
  });

  const cmd = process.platform === "win32" ? "codex.cmd" : "codex";
  const spawnArgs = process.platform === "win32" ? rawArgs.map(quoteWinArg) : rawArgs;

  events.push(
    emit(
      "status",
      `已拉起本地 Codex CLI（模型: ${model}｜推理: ${reasoningEffort}｜沙箱: ${sandboxMode}${isResume ? "｜延续会话" : ""}）`,
    ),
  );

  let lastAgentMsg = "";
  let discoveredThreadId = session.threadId;

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, spawnArgs, {
        cwd: epDir,
        shell: process.platform === "win32",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      let stderrBuf = "";

      const handleLine = (line: string) => {
        const parsed = parseCodexJsonlLine(line, epUid);
        if (parsed.threadId) {
          discoveredThreadId = parsed.threadId;
        }
        if (parsed.agentMessage) {
          lastAgentMsg = parsed.agentMessage;
        }
        if (parsed.event) {
          events.push(parsed.event);
          sseHub.broadcast("director:event", parsed.event);
        }
      };

      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || "";
        for (const l of lines) handleLine(l);
      });

      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString();
      });

      child.on("error", (err) => reject(err));
      child.on("close", (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        if (fs.existsSync(outPath) && fs.readFileSync(outPath, "utf-8").trim()) {
          return resolve();
        }
        if (lastAgentMsg.trim()) {
          return resolve();
        }
        if (code !== 0) {
          return reject(new Error(`本地 Codex CLI 退出码 ${code}: ${stderrBuf.trim() || "无输出"}`));
        }
        resolve();
      });

      child.stdin.write(prompt);
      child.stdin.end();
    });

    const rawText = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf-8").trim() : lastAgentMsg.trim();
    if (!rawText) {
      throw new Error("Codex CLI 未返回有效的剪辑方案内容");
    }

    const parsedJson = extractFirstJsonObject(rawText);
    const validatedActions = validateAiEditActions(
      Array.isArray(parsedJson.actions) ? parsedJson.actions : [],
      snapshots,
    );
    const summary = String(
      parsedJson.summary || `Codex (${model}) 已完成审片，生成 ${validatedActions.length} 条可应用建议`,
    );
    const reply = String(parsedJson.reply || summary);

    session.threadId = discoveredThreadId;
    session.lastSandboxMode = sandboxMode;
    session.history.push(
      {
        role: "user",
        text: userMessage || `[预设目标: ${goal}]`,
        ts: new Date().toISOString(),
        attachedImagesCount: attachedImages.length,
      },
      {
        role: "assistant",
        text: reply,
        ts: new Date().toISOString(),
        actionsCount: validatedActions.length,
      },
    );

    return {
      epUid,
      threadId: discoveredThreadId,
      model,
      sandboxMode,
      attachedImages,
      events,
      reply,
      summary,
      actions: validatedActions,
      usedProviderId: `codex:${model}`,
    };
  } finally {
    try {
      if (fs.existsSync(schemaPath)) fs.unlinkSync(schemaPath);
    } catch {
      // ignore cleanup
    }
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore cleanup
    }
  }
}
