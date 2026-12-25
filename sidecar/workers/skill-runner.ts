import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { writeEpisodeManifest } from "../orchestrator/asset-manager.js";
import { resolveEpisodeFile } from "../orchestrator/episode-files.js";
import { getRepoRoot, resolveBundledSkillDir, type StudioDb } from "../orchestrator/db.js";
import { parseDraftMarkdown, retimeGroupPrompt } from "../orchestrator/draft-parser.js";
import {
  computeDrawHash,
  getEpisodeDir,
  getProjectDir,
  writeEpisodeStateSnapshot,
} from "../orchestrator/fingerprint.js";
import { getLlmSnapshot, resolveAntigravityBinary, resolveProviderSecret } from "../orchestrator/llm-discovery.js";
import { resolveEffectiveCodexModel } from "../orchestrator/studio-settings.js";
import { sseHub } from "../orchestrator/sse.js";
import type {
  AssetRow,
  ContextSignal,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
} from "../orchestrator/types.js";
import { writeDialogueSourceFile } from "./dialogue-extract.js";
import { isTransientUploadOrCanvasError } from "./dreamina-worker.js";

const execFileAsync = promisify(execFile);

export interface SubmitCheckResult {
  errors: string[];
  warnings: string[];
  groups: Array<{
    id: string;
    seconds: number;
    aspect: string;
    shots: number;
    avg_shot_seconds: number;
  }>;
}

export interface RunStoryboardOptions {
  epUid: string;
  capacity?: 15 | 30;
  providerId?: string;
  groupGid?: string;
  extraInstruction?: string;
  jobId?: string;
}

export function loadStoryboardSkillTexts(): {
  storyboard: string;
  promptTemplate: string;
  directingPacing: string;
} {
  const skillDir = resolveBundledSkillDir("script-to-seedance-25-multi");
  return {
    storyboard: fs.readFileSync(path.join(skillDir, "agents", "storyboard.md"), "utf-8"),
    promptTemplate: fs.readFileSync(path.join(skillDir, "references", "prompt-template.md"), "utf-8"),
    directingPacing: fs.readFileSync(path.join(skillDir, "references", "directing-and-pacing.md"), "utf-8"),
  };
}

export function buildAssetMappingTable(assets: AssetRow[]): string {
  const ready = assets.filter((a) => a.status === "READY" && a.rel_path && a.category !== "video_frame");
  if (ready.length === 0) return "（暂无物理参考图，若剧本有出场角色或场景请输出 [MISSING_ASSET: 名称]）";
  const catLabel: Record<string, string> = {
    character: "人物",
    product: "商品",
    scene: "场景",
    prop: "道具",
    style_ref: "视觉风格",
    keyframe: "首尾帧",
    patch_anchor: "锚点",
  };
  const lines = ["剧本称呼｜实际图片文件名｜@参考图标签｜类别"];
  for (const a of ready) {
    const filename = path.basename(a.rel_path!);
    const alias = a.script_alias || a.tag_name.replace(/^@/, "");
    lines.push(`${alias}｜${filename}｜${a.tag_name}｜${catLabel[a.category] || a.category}`);
  }
  return lines.join("\n");
}

export function buildVoiceTable(assets: AssetRow[]): string {
  const chars = assets.filter((a) => a.category === "character");
  if (chars.length === 0) return "（未预先建档，请结合角色设定保持自然连贯声线）";
  return chars
    .map((c) => {
      const alias = c.script_alias || c.tag_name.replace(/^@/, "");
      const vp = c.voice_profile?.trim() || "自然连贯、语速明快、符合角色年龄与性格的写实嗓音";
      return `${alias} / ${c.tag_name}｜${vp}`;
    })
    .join("\n");
}

function buildStoryboardPrompts(params: {
  scriptText: string;
  assets: AssetRow[];
  capacity: number;
  aspectRatio: string;
  groupGid?: string;
  existingDraft?: string;
  storyboardText?: string;
  extraInstruction?: string;
}): { systemPrompt: string; userPrompt: string } {
  const skill = loadStoryboardSkillTexts();
  const systemPrompt = [
    "你现在执行《script-to-seedance-25-multi》中的【分镜师】唯一职责。",
    "系统说明：",
    "1. 本次采用单角色直出模式，不经过审核官；请你直接依据剧本原文（以及已确认的电影级分镜脚本，若有）完成分组、物理地标空间站位、节拍调度，并一次编译出最终提示词。",
    "2. 严格遵守白名单：所有 @标签 必须 100% 来自下方【全局资产映射表】中的 `@参考图标签`；若剧本出场角色或场景不在映射表中，必须明确输出 `[MISSING_ASSET: 名称]`，禁止捏造文件名。",
    "3. 交付格式：只输出纯净的各组提示词 Markdown 代码块（每组以 `【G1｜实际秒数秒｜画幅】` 开头），不要输出任何开场白、说明、承接总结表或多余解释。",
    "",
    "--- 以下为分镜师任务书 (agents/storyboard.md) ---",
    skill.storyboard,
    "",
    "--- 以下为提交格式与范例 (references/prompt-template.md) ---",
    skill.promptTemplate,
    "",
    "--- 以下为分组与节奏规则 (references/directing-and-pacing.md) ---",
    skill.directingPacing,
  ].join("\n");

  const lines = [
    `【本次规格】单组容量上限：${params.capacity}秒；目标画幅：${params.aspectRatio}`,
    "",
    "【全局资产映射表】",
    buildAssetMappingTable(params.assets),
    "",
    "【全剧人物固定声线表】",
    buildVoiceTable(params.assets),
    "",
    "【本集剧本原文】",
    params.scriptText,
  ];

  if (params.storyboardText) {
    lines.push(
      "",
      "【本集已确认电影级分镜脚本（请严格依据此分镜逐镜编译为 Seedance 提示词）】",
      params.storyboardText,
    );
  }

  if (params.groupGid && params.existingDraft) {
    lines.push(
      "",
      `【局部重生成要求】本次仅重写或修复组 ${params.groupGid}（只输出 ${params.groupGid} 一个代码块即可，保持原有画幅与容量上限 ${params.capacity} 秒）。`,
      params.extraInstruction ? `修改意见：${params.extraInstruction}` : "",
      "原稿参考：",
      params.existingDraft,
    );
  } else if (params.extraInstruction) {
    lines.push("", `【附加要求】${params.extraInstruction}`);
  }

  return { systemPrompt, userPrompt: lines.filter(Boolean).join("\n") };
}

function buildCinematicStoryboardPrompts(params: {
  episodeId: string;
  aspectRatio: string;
  scriptText: string;
  assets: AssetRow[];
  extraInstruction?: string;
}): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    "你是一位兼具好莱坞电影工业水准与竖屏高爆款短剧节奏掌控力的顶级导演与电影级分镜师。",
    "请根据下方【本集剧本原文】与【本集可用资产白名单】，撰写整集的《电影级分镜脚本》Markdown 文档。",
    "",
    "输出结构要求（严格遵循以下结构，直接输出正文，不要寒暄）：",
    `1. 顶部总览：\`# 第${params.episodeId.replace(/^EP0?/i, "")}集 电影级分镜脚本：《剧集副标题》\`，包含剧集编号、预估成片时长、核心戏剧冲突、全集情绪曲线、本集核心视听母题、以及【本集资产调用清单】（按人物/场景/道具列出文件名）。`,
    "2. 按剧本场次划分章节：`## 场次 X-Y：...`，每场先写一段 `> **场次导演阐述**：...`（调度层次、纵深关系、光影与节奏意图）。",
    `3. 逐镜拆解格式（画面比例 ${params.aspectRatio}）：`,
    "   - `### 镜号 Sxx-yy | [时长s] | [景别与角度] | [焦段 / 光圈 / 帧率]`",
    "   - `- **资产锚定**：` 严格只引用下方资产映射表中的实际文件名（如 `梅拉蒂.png`）",
    "   - `- **构图与光影**：` 前景/中景/背景纵深与色温光影",
    "   - `- **运镜轨迹**：` 具体起幅/运动/落幅与节奏变化",
    "   - `- **人物表演与微动作调度**：` 眼神、微表情、肢体与情绪推进",
    "   - `- **台词 / 旁白 / OS（双语完整）**：` 原文台词一字不漏保留",
    "   - `- **声音与配乐设计**：` 人声处理、Foley 音效、BGM 节奏进出",
    "   - `- **剪辑与转场设计**：` 动作接切、视线匹配、L-Cut/J-Cut 衔接下一镜",
  ].join("\n");

  const lines = [
    `【本集目标画幅】${params.aspectRatio}`,
    "",
    "【本集可用资产白名单】",
    buildAssetMappingTable(params.assets),
    "",
    "【全剧人物固定声线表】",
    buildVoiceTable(params.assets),
    "",
    params.extraInstruction ? `【导演创作附加要求】\n${params.extraInstruction}\n` : "",
    "【本集剧本原文】",
    params.scriptText,
  ];

  return { systemPrompt, userPrompt: lines.filter(Boolean).join("\n") };
}

export function formatCodexExecError(
  code: number | null,
  stderr: string,
  stdout: string,
  label = "codex exec",
): string {
  const combined = `${stderr || ""}\n${stdout || ""}`;
  const errorLines: string[] = [];
  const seen = new Set<string>();
  for (const raw of combined.split(/\r?\n/)) {
    const trimmed = raw.trim();
    const m = trimmed.match(/^ERROR:\s*(.+)$/i);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      errorLines.push(m[1].trim());
    }
  }

  let core = errorLines.join(" | ");
  if (!core) {
    const cleanTail = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/failed to load skill/i.test(l));
    core = cleanTail.slice(-4).join(" | ") || `退出码 ${code ?? "unknown"}`;
  }

  const needsHint = /not supported when using Codex with a ChatGPT account/i.test(core);
  const hint = needsHint
    ? "（当前 Codex 模型不受 ChatGPT 账号支持，请在左下角设置切换可用模型，或在顶栏切换 Antigravity CLI）"
    : "";
  const full = `${label} 退出码 ${code ?? "?"}: ${core}${hint}`;
  if (full.length <= 420) return full;
  const maxCoreLen = Math.max(80, 420 - label.length - hint.length - 20);
  return `${label} 退出码 ${code ?? "?"}: ${core.slice(0, maxCoreLen)}...${hint}`.slice(0, 420);
}

function runCodexExecOnce(
  fullPrompt: string,
  cwd: string,
  modelOverride?: string | null,
): Promise<{ ok: boolean; text?: string; code: number | null; stdout: string; stderr: string }> {
  const tmpOut = path.join(os.tmpdir(), `opentake_codex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.md`);
  const cmd = process.platform === "win32" ? "codex.cmd" : "codex";
  const args = [
    "exec",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    ...(modelOverride ? ["-m", modelOverride] : []),
    "-o",
    tmpOut,
    "-",
  ];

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
          if (text.trim()) {
            return resolve({ ok: true, text, code, stdout, stderr });
          }
        }
        if (code !== 0) {
          return resolve({ ok: false, code, stdout, stderr });
        }
        return resolve({ ok: true, text: stdout, code, stdout, stderr });
      } catch (e) {
        reject(e);
      }
    });

    child.stdin.write(fullPrompt);
    child.stdin.end();
  });
}

async function callCodexExec(fullPrompt: string, cwd: string): Promise<string> {
  const { configuredModel, overrideModel } = resolveEffectiveCodexModel();
  let res = await runCodexExecOnce(fullPrompt, cwd, overrideModel);
  if (!res.ok) {
    const combined = `${res.stderr}\n${res.stdout}`;
    if (/not supported when using Codex with a ChatGPT account|Model metadata for .* not found/i.test(combined)) {
      const retryModel = resolveEffectiveCodexModel(undefined, overrideModel || configuredModel).overrideModel;
      if (retryModel && retryModel !== overrideModel) {
        res = await runCodexExecOnce(fullPrompt, cwd, retryModel);
      }
    }
  }
  if (!res.ok) {
    throw new Error(formatCodexExecError(res.code, res.stderr, res.stdout, "codex exec"));
  }
  return res.text || "";
}

function parseAntigravityStreamResult(stdout: string): {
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

async function callAntigravityExec(
  fullPrompt: string,
  cwd: string,
  onChunk?: (delta: string) => void,
): Promise<string> {
  const bin = resolveAntigravityBinary();
  const useShell = bin === "agy" && process.platform === "win32";
  const guardedPrompt = [
    "【系统强约束】本次为纯文本生成任务，禁止调用任何本地工具（包括读取或写入文件、列出目录、执行终端命令、联网搜索、调用子代理等），不要请求任何工具权限，所有必需的剧本与资产信息已完整附在下方输入中，请直接输出最终 Markdown 正文。",
    "",
    fullPrompt,
  ].join("\n");

  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      bin,
      [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--print-timeout",
        "5m",
      ],
      {
        cwd,
        shell: useShell,
        stdio: ["pipe", "pipe", "pipe"],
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
          onChunk?.(evt.step_update.text_delta);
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
      const parsed = parseAntigravityStreamResult(stdout);
      if (!parsed.found) {
        if (streamedText.trim()) return resolve(streamedText);
        return reject(new Error(`agy 未返回 result 事件 (退出码 ${code}): ${stderr || stdout}`));
      }
      if (parsed.status === "SUCCESS" && typeof parsed.response === "string") {
        return resolve(parsed.response);
      }
      return reject(new Error(`agy 返回错误: ${parsed.error || stderr || stdout}`));
    });

    const payload = JSON.stringify({
      event: "user",
      message: { content: guardedPrompt },
    });
    child.stdin.write(`${payload}\n`, "utf-8");
    child.stdin.end();
  });
}

async function callClaudeExec(prompt: string, cwd: string): Promise<string> {
  const cmd = process.platform === "win32" ? "claude.cmd" : "claude";
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, ["-p", "--output-format", "text"], {
      cwd,
      shell: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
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
      if (code === 0 && stdout.trim()) return resolve(stdout.trim());
      return reject(new Error(`claude CLI 失败 (${code}): ${stderr || stdout || "无输出"}`));
    });
    child.stdin.write(prompt, "utf-8");
    child.stdin.end();
  });
}

async function callOpenAiCompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, temperature: 0.4 }),
  });
  if (!resp.ok) {
    throw new Error(`LLM API 错误 (${resp.status}): ${await resp.text()}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content ?? "";
}

async function callAnthropic(
  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  messages: Array<{ role: "user" | "assistant"; content: string }>,
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 8192,
      system: systemPrompt,
      messages,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Anthropic API 错误 (${resp.status}): ${await resp.text()}`);
  }
  const data = (await resp.json()) as {
    content?: Array<{ type: string; text?: string }>;
  };
  return data.content?.map((c) => c.text || "").join("") ?? "";
}

async function callOllama(
  baseUrl: string,
  model: string,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/chat`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, stream: false }),
  });
  if (!resp.ok) {
    throw new Error(`Ollama API 错误 (${resp.status}): ${await resp.text()}`);
  }
  const data = (await resp.json()) as { message?: { content?: string } };
  return data.message?.content ?? "";
}

export async function invokeSelectedLlm(
  providerId: string | undefined,
  systemPrompt: string,
  conversation: Array<{ role: "user" | "assistant"; content: string }>,
  cwd: string,
  onStream?: (delta: string, totalChars: number) => void,
): Promise<{ text: string; usedProviderId: string }> {
  const snapshot = await getLlmSnapshot();
  const targetId = providerId || snapshot.selectedId;
  const info = snapshot.providers.find((p) => p.id === targetId);
  const effective = info && info.available ? info : snapshot.providers.find((p) => p.available);
  if (!effective) {
    throw new Error("当前没有可用的大模型通道（请检查 Codex 登录、Ollama 或在设置中添加 API Key）");
  }

  if (effective.kind === "codex" || effective.kind === "antigravity" || effective.kind === "claude") {
    const combined = [
      systemPrompt,
      "",
      ...conversation.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`),
    ].join("\n\n");
    let totalChars = 0;
    const text =
      effective.kind === "antigravity"
        ? await callAntigravityExec(combined, cwd, (delta) => {
            totalChars += delta.length;
            onStream?.(delta, totalChars);
          })
        : effective.kind === "claude"
          ? await callClaudeExec(combined, cwd)
          : await callCodexExec(combined, cwd);
    return { text, usedProviderId: effective.id };
  }

  if (effective.kind === "ollama") {
    const text = await callOllama(
      effective.baseUrl || "http://127.0.0.1:11434",
      effective.model,
      [{ role: "system", content: systemPrompt }, ...conversation],
    );
    return { text, usedProviderId: effective.id };
  }

  const secret = resolveProviderSecret(effective.id);
  if (!secret.apiKey || !secret.provider) {
    throw new Error(`通道 ${effective.label} 缺少 API Key`);
  }

  if (effective.kind === "anthropic") {
    const text = await callAnthropic(
      secret.provider.baseUrl || "https://api.anthropic.com",
      secret.apiKey,
      secret.provider.model,
      systemPrompt,
      conversation,
    );
    return { text, usedProviderId: effective.id };
  }

  const text = await callOpenAiCompatible(
    secret.provider.baseUrl || "https://api.openai.com/v1",
    secret.apiKey,
    secret.provider.model,
    [{ role: "system", content: systemPrompt }, ...conversation],
  );
  return { text, usedProviderId: effective.id };
}

export async function runSubmitCheck(
  draftPath: string,
  capacity: number,
  dialogueSourcePath?: string,
  assetsManifestPath?: string,
): Promise<SubmitCheckResult> {
  const scriptPath = path.join(
    resolveBundledSkillDir("script-to-seedance-25-multi"),
    "scripts",
    "submit_check.py",
  );
  const args = [scriptPath, draftPath, "--capacity", String(capacity)];
  if (dialogueSourcePath && fs.existsSync(dialogueSourcePath)) {
    const content = fs.readFileSync(dialogueSourcePath, "utf-8").trim();
    if (content) args.push("--source", dialogueSourcePath);
  }
  if (assetsManifestPath && fs.existsSync(assetsManifestPath)) {
    args.push("--assets", assetsManifestPath);
  }

  try {
    const res = await execFileAsync("python", args, {
      timeout: 30_000,
      env: { ...process.env, PYTHONUTF8: "1" },
    });
    return JSON.parse(res.stdout) as SubmitCheckResult;
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    if (e.stdout) {
      try {
        const parsed = JSON.parse(e.stdout) as SubmitCheckResult;
        if (Array.isArray(parsed.errors)) return parsed;
      } catch {
        // ignore parse failure
      }
    }
    return {
      errors: [`submit_check.py 执行失败: ${e.stderr || e.message || String(err)}`],
      warnings: [],
      groups: [],
    };
  }
}

export function stripOuterFences(text: string): string {
  return text.trim().replace(/^```[a-zA-Z]*\r?\n/, "").replace(/\r?\n```$/, "").trim();
}

export function mergeSingleGroupIntoDraft(existingDraft: string, newGroupText: string, gid: string): string {
  const cleanBody = stripOuterFences(newGroupText);
  const fencedRe = new RegExp("```[a-zA-Z]*\\r?\\n【" + gid + "｜[\\s\\S]*?```");
  if (fencedRe.test(existingDraft)) {
    return existingDraft.replace(fencedRe, () => `\`\`\`text\n${cleanBody}\n\`\`\``);
  }
  const plainRe = new RegExp(
    "【" + gid + "｜[\\s\\S]*?(?=\\r?\\n(?:```[a-zA-Z]*\\r?\\n)?【G[1-9][0-9]*｜|$)",
  );
  if (plainRe.test(existingDraft)) {
    return existingDraft.replace(plainRe, () => cleanBody);
  }
  return `${existingDraft.trim()}\n\n\`\`\`text\n${cleanBody}\n\`\`\``.trim();
}

export function ingestDraftMarkdown(
  db: StudioDb,
  epUid: string,
  draftText: string,
  extraSignals: ContextSignal[] = [],
): {
  groupsCount: number;
  signals: ContextSignal[];
  queuePath: string;
} {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const capacity = ep.capacity_override || proj.default_capacity;
  const epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id = ? OR episode_id IS NULL)")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

  const parsed = parseDraftMarkdown(draftText, capacity, epAssets);
  const allSignals = [...parsed.signals, ...extraSignals];

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
  fs.mkdirSync(path.dirname(draftPath), { recursive: true });
  fs.writeFileSync(draftPath, draftText, "utf-8");

  const queueItems: Array<Record<string, unknown>> = [];
  for (const g of parsed.groups) {
    const groupUid = `${epUid}_${g.gid}`;
    const existing = db
      .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
      .get(groupUid) as { h_draw_recorded: string | null; human_locked: number } | undefined;

    const groupErrors = allSignals.filter(
      (s) => s.level === "error" && (!s.group || s.group === g.gid),
    );
    const md5s = g.bindings.map((b) => b.file_md5);
    const drawHashNow = computeDrawHash(
      {
        prompt_text: g.promptClean,
        model: proj.default_model,
        resolution: proj.resolution,
        seconds: g.seconds,
      },
      md5s,
    );

    let status = "LOCKED";
    let dirtyReason: string | null = null;
    if (groupErrors.length > 0) {
      status = "BLOCKED";
      dirtyReason = groupErrors[0].msg;
    } else if (existing?.h_draw_recorded && existing.h_draw_recorded !== drawHashNow) {
      status = "DIRTY";
      dirtyReason = "提示词已更新，待重新抽卡";
    } else if (existing?.h_draw_recorded && existing.h_draw_recorded === drawHashNow) {
      status = "SYNCED";
    } else {
      // Ready for human lock or draw
      status = "LOCKED";
    }

    db.prepare(
      `INSERT INTO draw_groups (
        group_uid, ep_uid, gid, order_index, seconds, aspect, model, resolution,
        bindings_json, shots_json, prompt_text, target_takes, h_group, status, dirty_reason, signals_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(group_uid) DO UPDATE SET
        order_index=excluded.order_index,
        seconds=excluded.seconds,
        aspect=excluded.aspect,
        bindings_json=excluded.bindings_json,
        shots_json=excluded.shots_json,
        prompt_text=excluded.prompt_text,
        h_group=excluded.h_group,
        status=excluded.status,
        dirty_reason=excluded.dirty_reason,
        signals_json=excluded.signals_json,
        human_locked=CASE WHEN excluded.h_group != draw_groups.h_group THEN 0 ELSE draw_groups.human_locked END,
        updated_at=CURRENT_TIMESTAMP`,
    ).run(
      groupUid,
      epUid,
      g.gid,
      g.orderIndex,
      g.seconds,
      g.aspect,
      proj.default_model,
      proj.resolution,
      JSON.stringify(g.bindings),
      JSON.stringify(g.shots),
      g.promptClean,
      proj.default_takes_per_group,
      g.hGroup,
      status,
      dirtyReason,
      JSON.stringify(groupErrors),
    );

    queueItems.push({
      group_uid: groupUid,
      gid: g.gid,
      order_index: g.orderIndex,
      seconds: g.seconds,
      aspect: g.aspect,
      bindings: g.bindings,
      shots: g.shots,
      prompt_clean: g.promptClean,
      h_group: g.hGroup,
    });
  }

  const queuePath = resolveEpisodeFile(epDir, ep.episode_id, "draw_queue");
  fs.writeFileSync(
    queuePath,
    JSON.stringify({ ep_uid: epUid, updated_at: new Date().toISOString(), groups: queueItems, signals: allSignals }, null, 2),
    "utf-8",
  );
  writeEpisodeStateSnapshot(db, epUid);
  sseHub.broadcast("prompts:updated", { ep_uid: epUid, groups_count: parsed.groups.length });
  return { groupsCount: parsed.groups.length, signals: allSignals, queuePath };
}

export interface RunCinematicStoryboardOptions {
  epUid: string;
  providerId?: string;
  extraInstruction?: string;
  jobId?: string;
}

export async function generateEpisodeStoryboard(
  db: StudioDb,
  opts: RunCinematicStoryboardOptions,
): Promise<{
  usedProviderId: string;
  storyboardPath: string;
  storyboardText: string;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(opts.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${opts.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`未找到本集剧本文件 ${scriptPath}，请先在剧目中心切集或上传剧本`);
  }
  const scriptText = fs.readFileSync(scriptPath, "utf-8");

  let epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ?")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  if (epAssets.length === 0) {
    epAssets = db
      .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL")
      .all(proj.project_code) as AssetRow[];
  }

  const { systemPrompt, userPrompt } = buildCinematicStoryboardPrompts({
    episodeId: ep.episode_id,
    aspectRatio: proj.aspect_ratio,
    scriptText,
    assets: epAssets,
    extraInstruction: opts.extraInstruction,
  });

  sseHub.broadcast("job:progress", {
    job_id: opts.jobId,
    ep_uid: opts.epUid,
    stage: "正在生成电影级分镜脚本...",
  });

  const resp = await invokeSelectedLlm(
    opts.providerId,
    systemPrompt,
    [{ role: "user", content: userPrompt }],
    getRepoRoot(),
    (delta, totalChars) => {
      sseHub.broadcast("llm:stream", {
        ep_uid: opts.epUid,
        job_id: opts.jobId,
        stage: "正在撰写电影级分镜脚本",
        delta,
        totalChars,
      });
    },
  );

  const storyboardPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
  fs.mkdirSync(path.dirname(storyboardPath), { recursive: true });
  const storyboardText = resp.text.trim();
  fs.writeFileSync(storyboardPath, storyboardText, "utf-8");

  sseHub.broadcast("storyboard:updated", { ep_uid: opts.epUid, storyboardPath });
  return {
    usedProviderId: resp.usedProviderId,
    storyboardPath,
    storyboardText,
  };
}

export function mapSubmitCheckErrorsToSignals(errors: string[]): ContextSignal[] {
  return errors.map((err) => {
    const m = err.match(/^(G\d+[a-z0-9]*)\b/i);
    return {
      code: "ERR_SUBMIT_CHECK",
      level: "error",
      group: m ? m[1].toUpperCase() : undefined,
      msg: err,
    };
  });
}

export async function recheckAndIngestDraft(
  db: StudioDb,
  epUid: string,
  draftText: string,
): Promise<{
  check: SubmitCheckResult;
  groupsCount: number;
  signals: ContextSignal[];
  queuePath: string;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const capacity = ep.capacity_override || proj.default_capacity;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
  fs.mkdirSync(path.dirname(draftPath), { recursive: true });
  fs.writeFileSync(draftPath, draftText, "utf-8");

  const manifestPath = writeEpisodeManifest(db, epUid);
  const dialoguePath = resolveEpisodeFile(epDir, ep.episode_id, "dialogue_source");
  if (fs.existsSync(scriptPath)) {
    writeDialogueSourceFile(scriptPath, dialoguePath);
  }

  const check = await runSubmitCheck(draftPath, capacity, dialoguePath, manifestPath);
  const checkSignals = mapSubmitCheckErrorsToSignals(check.errors);
  const ingested = ingestDraftMarkdown(db, epUid, draftText, checkSignals);
  return { check, ...ingested };
}

export function rebuildDraftFromGroups(
  db: StudioDb,
  epUid: string,
  overrides?: Map<string, string>,
): string {
  const allGroups = db
    .prepare("SELECT group_uid, prompt_text FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as Array<{ group_uid: string; prompt_text: string }>;

  return allGroups
    .map((item) => {
      const text = overrides?.has(item.group_uid) ? overrides.get(item.group_uid)! : item.prompt_text;
      const body = stripOuterFences(text);
      return `\`\`\`text\n${body}\n\`\`\``;
    })
    .join("\n\n");
}

export async function updateGroupPromptAndRecheck(
  db: StudioDb,
  groupUid: string,
  newPromptText: string,
  seconds?: number,
): Promise<DrawGroupRow> {
  const group = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(groupUid) as DrawGroupRow | undefined;
  if (!group) throw new Error(`未找到生成单元 ${groupUid}`);

  let effectivePrompt = stripOuterFences(newPromptText);
  const headerRe = /^(【G[1-9][0-9]*｜)([0-9]+(?:\.[0-9]+)?)(秒｜[1-9][0-9]*:[1-9][0-9]*】)/m;
  const hm = headerRe.exec(effectivePrompt);
  if (hm && typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
    const headerSec = Number(hm[2]);
    if (seconds !== group.seconds && headerSec === group.seconds) {
      effectivePrompt = effectivePrompt.replace(headerRe, `$1${seconds}$3`);
    }
  }

  const overrides = new Map<string, string>([[groupUid, effectivePrompt]]);
  const updatedDraft = rebuildDraftFromGroups(db, group.ep_uid, overrides);
  await recheckAndIngestDraft(db, group.ep_uid, updatedDraft);

  return db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(groupUid) as DrawGroupRow;
}

export async function retimeGroupAndRecheck(
  db: StudioDb,
  groupUid: string,
  shotDurations: number[],
): Promise<{
  ok: boolean;
  retimed: ReturnType<typeof retimeGroupPrompt>;
  check: SubmitCheckResult;
  groupsCount: number;
  signals: ContextSignal[];
}> {
  const group = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(groupUid) as { group_uid: string; ep_uid: string; gid: string; prompt_text: string } | undefined;
  if (!group) throw new Error(`未找到生成单元 ${groupUid}`);

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(group.ep_uid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${group.ep_uid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const retimed = retimeGroupPrompt(group.prompt_text, shotDurations);
  const updatedDraft = rebuildDraftFromGroups(db, group.ep_uid, new Map([[groupUid, retimed.promptText]]));

  const res = await recheckAndIngestDraft(db, group.ep_uid, updatedDraft);
  return { ok: true, retimed, ...res };
}

export async function generateEpisodePrompts(
  db: StudioDb,
  opts: RunStoryboardOptions,
): Promise<{
  usedProviderId: string;
  draftPath: string;
  check: SubmitCheckResult;
  groupsCount: number;
  signals: ContextSignal[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(opts.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${opts.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const capacity = opts.capacity || ep.capacity_override || proj.default_capacity;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`未找到本集剧本文件 ${scriptPath}，请先在剧目中心切集或上传剧本`);
  }
  const scriptText = fs.readFileSync(scriptPath, "utf-8");
  const manifestPath = writeEpisodeManifest(db, opts.epUid);
  const dialoguePath = resolveEpisodeFile(epDir, ep.episode_id, "dialogue_source");
  writeDialogueSourceFile(scriptPath, dialoguePath);

  const epAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id = ?")
    .all(proj.project_code, ep.episode_id) as AssetRow[];

  const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
  const existingDraft = fs.existsSync(draftPath) ? fs.readFileSync(draftPath, "utf-8") : undefined;
  const storyboardPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
  const storyboardText = fs.existsSync(storyboardPath) ? fs.readFileSync(storyboardPath, "utf-8").trim() : undefined;

  const { systemPrompt, userPrompt } = buildStoryboardPrompts({
    scriptText,
    assets: epAssets,
    capacity,
    aspectRatio: proj.aspect_ratio,
    groupGid: opts.groupGid,
    existingDraft,
    storyboardText,
    extraInstruction: opts.extraInstruction,
  });

  const conversation: Array<{ role: "user" | "assistant"; content: string }> = [
    { role: "user", content: userPrompt },
  ];

  let draftOutput = "";
  let usedProviderId = "";
  let check: SubmitCheckResult = { errors: [], warnings: [], groups: [] };

  // Max 1 initial pass + up to 1 auto-repair round
  for (let round = 0; round < 2; round += 1) {
    const stageLabel = round === 0 ? "生成提示词中（只跑分镜师）" : `自动修正第 ${round} 轮`;
    sseHub.broadcast("job:progress", {
      job_id: opts.jobId,
      ep_uid: opts.epUid,
      stage: stageLabel,
    });

    const resp = await invokeSelectedLlm(
      opts.providerId,
      systemPrompt,
      conversation,
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          ep_uid: opts.epUid,
          job_id: opts.jobId,
          stage: stageLabel,
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;
    const rawReply = resp.text;
    conversation.push({ role: "assistant", content: rawReply });

    draftOutput = opts.groupGid && existingDraft
      ? mergeSingleGroupIntoDraft(existingDraft, rawReply, opts.groupGid)
      : rawReply;

    fs.mkdirSync(path.dirname(draftPath), { recursive: true });
    fs.writeFileSync(draftPath, draftOutput, "utf-8");

    check = await runSubmitCheck(draftPath, capacity, dialoguePath, manifestPath);
    if (check.errors.length === 0) break;

    if (round < 1) {
      conversation.push({
        role: "user",
        content: [
          "校验脚本 `submit_check.py` 检测到以下客观错误，请严格修复并重新输出完整的提示词代码块：",
          JSON.stringify(check.errors, null, 2),
        ].join("\n"),
      });
    }
  }

  const checkSignals = mapSubmitCheckErrorsToSignals(check.errors);

  const ingested = ingestDraftMarkdown(db, opts.epUid, draftOutput, checkSignals);
  return {
    usedProviderId,
    draftPath,
    check,
    groupsCount: ingested.groupsCount,
    signals: ingested.signals,
  };
}

export async function autoRepairBlockedGroup(
  db: StudioDb,
  groupUid: string,
  maxAttempts = 2,
): Promise<{ repaired: boolean; method: string; error?: string }> {
  const group = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(groupUid) as DrawGroupRow | undefined;
  if (!group) {
    throw new Error(`未找到生成单元 ${groupUid}`);
  }
  if (group.status !== "BLOCKED") {
    return { repaired: false, method: "already_ok" };
  }

  if (isTransientUploadOrCanvasError(group.dirty_reason)) {
    db.prepare(
      "UPDATE draw_groups SET status = 'LOCKED', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    ).run(groupUid);
    db.prepare(
      "UPDATE video_takes SET status = 'PENDING', error_message = NULL WHERE group_uid = ? AND status != 'COMPLETED'",
    ).run(groupUid);
    sseHub.broadcast("group:status", {
      ep_uid: group.ep_uid,
      group_uid: groupUid,
      gid: group.gid,
      status: "LOCKED",
    });
    return { repaired: true, method: "clear_transient_error" };
  }

  let currentReason = group.dirty_reason || "存在阻塞错误，请根据白名单与校验规则修复";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await generateEpisodePrompts(db, {
      epUid: group.ep_uid,
      groupGid: group.gid,
      extraInstruction: `请自动诊断并严格修复 ${group.gid} 的以下问题，严格遵守白名单与时长规则：\n${currentReason}`,
    });
    const refreshed = db
      .prepare("SELECT status, dirty_reason FROM draw_groups WHERE group_uid = ?")
      .get(groupUid) as { status: string; dirty_reason: string | null } | undefined;
    if (!refreshed || refreshed.status !== "BLOCKED") {
      return { repaired: true, method: "llm_repair" };
    }
    currentReason = refreshed.dirty_reason || currentReason;
  }

  return { repaired: false, method: "llm_repair_failed", error: currentReason };
}
