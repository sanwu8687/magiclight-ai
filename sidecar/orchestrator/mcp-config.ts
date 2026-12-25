import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCodexConfigPath } from "./studio-settings.js";
import { getMcpToolCatalog, type McpToolCatalogItem } from "../mcp/magiclight-mcp-server.js";

export type McpClientTarget = "codex" | "antigravity";

export interface McpRuntimeInfo {
  mode: "packaged" | "dev_bundle" | "dev_tsx";
  command: string;
  args: string[];
  serverEntryPath: string;
  exists: boolean;
  sidecarUrl: string;
}

export interface McpPromptExample {
  id: string;
  title: string;
  workflow: "drama" | "creative";
  prompt: string;
}

export interface McpConfigSnapshot {
  sidecarUrl: string;
  runtime: McpRuntimeInfo;
  toolCount: number;
  tools: McpToolCatalogItem[];
  antigravity: {
    configPath: string;
    exists: boolean;
    installed: boolean;
    serverName: string;
    jsonSnippet: string;
  };
  codex: {
    configPath: string;
    exists: boolean;
    installed: boolean;
    serverName: string;
    tomlSnippet: string;
  };
  promptExamples: McpPromptExample[];
}

export interface McpInstallResult {
  ok: true;
  target: McpClientTarget;
  configPath: string;
  serverName: string;
  snapshot: McpConfigSnapshot;
}

export interface McpConfigOptions {
  sidecarUrl?: string;
  runtimeDir?: string;
  codexConfigPath?: string;
  antigravityConfigPath?: string;
}

function stripWinVerbatim(p: string): string {
  return String(p || "").replace(/^\\\\\?\\/, "");
}

export function getAntigravityMcpConfigPath(overridePath?: string): string {
  if (overridePath?.trim()) {
    return stripWinVerbatim(path.resolve(overridePath.trim()));
  }
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return stripWinVerbatim(path.join(home, ".gemini", "antigravity", "mcp_config.json"));
}

export function resolveMcpRuntimeCommand(opts?: Pick<McpConfigOptions, "sidecarUrl" | "runtimeDir">): McpRuntimeInfo {
  const defaultPort = process.env.PORT || "17890";
  const sidecarUrl = (opts?.sidecarUrl || `http://127.0.0.1:${defaultPort}`).replace(/\/$/, "");
  const currentDir = stripWinVerbatim(
    opts?.runtimeDir ? path.resolve(opts.runtimeDir) : path.dirname(fileURLToPath(import.meta.url)),
  );
  const nodeName = process.platform === "win32" ? "node.exe" : "node";

  // 1. In packaged desktop app (or built dist folder), server.mjs sits beside mcp-server.mjs & bundled node.exe
  const colocatedMcp = path.join(currentDir, "mcp-server.mjs");
  const colocatedNode = path.join(currentDir, nodeName);
  const sourceMcpNextToParent = path.resolve(currentDir, "..", "mcp", "magiclight-mcp-server.ts");
  if (fs.existsSync(colocatedMcp)) {
    const command = fs.existsSync(colocatedNode) ? colocatedNode : stripWinVerbatim(process.execPath);
    const mode = !fs.existsSync(sourceMcpNextToParent) ? "packaged" : "dev_bundle";
    return {
      mode,
      command,
      args: [colocatedMcp],
      serverEntryPath: colocatedMcp,
      exists: true,
      sidecarUrl,
    };
  }

  // 2. Running via tsx from sidecar/orchestrator during development
  const distMcp = path.resolve(currentDir, "..", "dist", "mcp-server.mjs");
  const distNode = path.resolve(currentDir, "..", "dist", nodeName);
  if (fs.existsSync(distMcp)) {
    return {
      mode: "dev_bundle",
      command: fs.existsSync(distNode) ? distNode : stripWinVerbatim(process.execPath),
      args: [distMcp],
      serverEntryPath: distMcp,
      exists: true,
      sidecarUrl,
    };
  }

  const tsxEntry = path.resolve(currentDir, "..", "mcp", "magiclight-mcp-server.ts");
  const tsxCli = path.resolve(currentDir, "..", "node_modules", "tsx", "dist", "cli.mjs");
  if (fs.existsSync(tsxCli)) {
    return {
      mode: "dev_tsx",
      command: stripWinVerbatim(process.execPath),
      args: [tsxCli, tsxEntry],
      serverEntryPath: tsxEntry,
      exists: fs.existsSync(tsxEntry),
      sidecarUrl,
    };
  }

  return {
    mode: "dev_tsx",
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["tsx", tsxEntry],
    serverEntryPath: tsxEntry,
    exists: fs.existsSync(tsxEntry),
    sidecarUrl,
  };
}

function buildAntigravityJsonSnippet(runtime: McpRuntimeInfo): string {
  return `${JSON.stringify(
    {
      mcpServers: {
        "magiclight-ai": {
          command: runtime.command,
          args: runtime.args,
          env: {
            MAGICLIGHT_SIDECAR_URL: runtime.sidecarUrl,
          },
        },
      },
    },
    null,
    2,
  )}\n`;
}

function buildCodexTomlSnippet(runtime: McpRuntimeInfo): string {
  const argsList = runtime.args.map((a) => JSON.stringify(a)).join(", ");
  return [
    "[mcp_servers.magiclight_ai]",
    `command = ${JSON.stringify(runtime.command)}`,
    `args = [${argsList}]`,
    "",
    "[mcp_servers.magiclight_ai.env]",
    `MAGICLIGHT_SIDECAR_URL = ${JSON.stringify(runtime.sidecarUrl)}`,
    "",
  ].join("\n");
}

function isAntigravityConfigured(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && typeof parsed.mcpServers === "object" && parsed.mcpServers["magiclight-ai"]);
  } catch {
    return false;
  }
}

function isCodexConfigured(configPath: string): boolean {
  if (!fs.existsSync(configPath)) return false;
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    return /^\s*\[mcp_servers\.(?:"magiclight-ai"|magiclight-ai|magiclight_ai)\]/m.test(raw);
  } catch {
    return false;
  }
}

function stripMagicLightCodexSections(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      if (/^mcp_servers\.(?:"magiclight-ai"|magiclight-ai|magiclight_ai)(?:\..+)?$/i.test(header)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
    kept.pop();
  }
  return kept.join("\n");
}

const DEFAULT_PROMPT_EXAMPLES: McpPromptExample[] = [
  {
    id: "drama-autopilot",
    title: "标准短剧全本流水线（零积分建壳止损）",
    workflow: "drama",
    prompt:
      "调用魔光 AI 工具：检查 magiclight_health 后，新建项目 FS27，导入本地剧本 D:\\Dramas\\剧本.docx 并关联资产目录 D:\\Dramas\\资产图（自动归类并锁定）。随后启动全剧流水线或阶段到即梦零积分画布建壳（stopAt=canvas_draft），汇报各集门禁与缺失清单；未经我确认不消耗视频生成积分。",
  },
  {
    id: "creative-remix",
    title: "参考爆款拉片与模板批量复刻",
    workflow: "creative",
    prompt:
      "连接魔光 AI：先调用 magiclight_list_projects 和 magiclight_list_templates 查看可用模板，再将 D:\\RefVideos 下的参考视频导入创意项目，执行预设预处理与 AI 拉片，最后用 magiclight_list_tasks 跟进任务进度。",
  },
  {
    id: "qc-rough-cut",
    title: "自动粗剪与成片交付质检",
    workflow: "drama",
    prompt:
      "调用魔光 AI 对项目 FS26 的 EP01~EP03 依次运行 magiclight_smart_rough_cut 生成最优 Take 粗剪和 SRT 字幕，再调用 magiclight_delivery_qc_and_package 检查交付合规性；若有穿帮镜头用 magiclight_create_rework_ticket 登记结构化返修工单。",
  },
];

export function buildMcpConfigSnapshot(opts?: McpConfigOptions): McpConfigSnapshot {
  const runtime = resolveMcpRuntimeCommand(opts);
  const antigravityPath = getAntigravityMcpConfigPath(opts?.antigravityConfigPath);
  const codexPath = stripWinVerbatim(getCodexConfigPath(opts?.codexConfigPath));
  const tools = getMcpToolCatalog();

  return {
    sidecarUrl: runtime.sidecarUrl,
    runtime,
    toolCount: tools.length,
    tools,
    antigravity: {
      configPath: antigravityPath,
      exists: fs.existsSync(antigravityPath),
      installed: isAntigravityConfigured(antigravityPath),
      serverName: "magiclight-ai",
      jsonSnippet: buildAntigravityJsonSnippet(runtime),
    },
    codex: {
      configPath: codexPath,
      exists: fs.existsSync(codexPath),
      installed: isCodexConfigured(codexPath),
      serverName: "magiclight_ai",
      tomlSnippet: buildCodexTomlSnippet(runtime),
    },
    promptExamples: DEFAULT_PROMPT_EXAMPLES,
  };
}

export function installMcpConfig(target: McpClientTarget, opts?: McpConfigOptions): McpInstallResult {
  if (target !== "codex" && target !== "antigravity") {
    throw new Error("不支持的客户端类型，仅支持 codex 或 antigravity");
  }
  const runtime = resolveMcpRuntimeCommand(opts);

  if (target === "antigravity") {
    const configPath = getAntigravityMcpConfigPath(opts?.antigravityConfigPath);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    let root: Record<string, unknown> = {};
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf-8").trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("根节点不是 JSON 对象");
          }
          root = parsed as Record<string, unknown>;
        } catch (e) {
          throw new Error(
            `现有 Antigravity MCP 配置文件格式无效 (${configPath}): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }
    const existingServers =
      root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, unknown>)
        : {};
    root.mcpServers = {
      ...existingServers,
      "magiclight-ai": {
        command: runtime.command,
        args: runtime.args,
        env: {
          MAGICLIGHT_SIDECAR_URL: runtime.sidecarUrl,
        },
      },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(root, null, 2)}\n`, "utf-8");
    return {
      ok: true,
      target,
      configPath,
      serverName: "magiclight-ai",
      snapshot: buildMcpConfigSnapshot(opts),
    };
  }

  const configPath = stripWinVerbatim(getCodexConfigPath(opts?.codexConfigPath));
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const existingRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf-8") : "";
  const cleaned = stripMagicLightCodexSections(existingRaw);
  const block = buildCodexTomlSnippet(runtime).trimEnd();
  const nextContent = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  fs.writeFileSync(configPath, nextContent, "utf-8");
  return {
    ok: true,
    target,
    configPath,
    serverName: "magiclight_ai",
    snapshot: buildMcpConfigSnapshot(opts),
  };
}
