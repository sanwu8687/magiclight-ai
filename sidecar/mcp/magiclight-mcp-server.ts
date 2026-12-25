import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MAGICLIGHT_MCP_TOOLS: McpToolSpec[] = [
  {
    name: "magiclight_health",
    description: "检查魔光 AI 本地 Sidecar 服务、默认设置（已自动脱敏密钥）及即梦账号登录与积分状态。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "magiclight_list_projects",
    description: "列出当前已创建的所有 AI 创意视频与短剧项目。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "magiclight_get_project_overview",
    description: "获取指定项目的全局资产摘要、分集剧本库概览（不含全文）以及现有创意单列表。",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号，如 CR26" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_read_script_episode",
    description: "读取指定项目全本剧本分集库中的具体集数正文与人物，方便发散前确认剧情与角色。",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号，如 CR26" },
        episodeNums: {
          type: "array",
          items: { type: "number" },
          description: "可选集号列表，如 [1, 2]；不传则返回全部分集摘要列表",
        },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_get_episode_detail",
    description: "获取单条创意单/分集的完整蓝图、角色映射、镜头卡、即梦提示词及成片 Take 状态。",
    inputSchema: {
      type: "object",
      properties: {
        epUid: { type: "string", description: "创意单 UID，如 CR26_CR01" },
      },
      required: ["epUid"],
    },
  },
  {
    name: "magiclight_start_autopilot",
    description:
      "启动 Autopilot 全自动创意流水线：支持按剧本分集(script_episodes)、手动灵感清单(manual_briefs)、爆款模板二创(template_remix)或现有创意单(existing_episodes)批量推进。建议默认停在 canvas_draft（零扣费）或 prompts 卡点等待人工确认后再启动生视频。",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号，如 CR26" },
        source: {
          type: "string",
          enum: ["existing_episodes", "script_episodes", "manual_briefs", "template_remix"],
          description: "任务来源",
        },
        templateUid: { type: "string", description: "当 source=template_remix 时的爆款模板 UID" },
        rewriteLevel: {
          type: "string",
          enum: ["slot_swap", "ai_remix"],
          description: "模板二创模式：slot_swap 仅替换槽位资产，ai_remix 融合剧本剧情与资产库深度改写",
        },
        epUids: { type: "array", items: { type: "string" }, description: "当 source=existing_episodes 时指定的创意单 UID 列表" },
        episodeNums: { type: "array", items: { type: "number" }, description: "当 source=script_episodes 时选用的分集号列表" },
        manualBriefs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              briefText: { type: "string" },
              categoryId: { type: "string" },
            },
            required: ["title", "briefText"],
          },
          description: "当 source=manual_briefs 时的标题+创意灵感列表",
        },
        categoryId: { type: "string", description: "创作大类，如 drama_promo / ad_commerce / visual_wonder" },
        dialogueLanguage: { type: "string", description: "目标对白语言（如 中文 / English / Bahasa Indonesia / 无对白）" },
        targetTotalSeconds: { type: "number", description: "每条目标总时长，建议 25~60" },
        defaultBeatSeconds: { type: "number", description: "单组镜头时长，建议 25 或 30" },
        maxCreatives: { type: "number", description: "本次最多生成/处理条数" },
        generateMissingAssets: { type: "boolean", description: "是否自动补齐缺失人物/场景参考图（默认 true）" },
        stopAt: {
          type: "string",
          enum: ["storyboard", "prompts", "canvas_draft", "video_submitted", "delivered"],
          description: "停顿检查点（默认 canvas_draft，零扣费）",
        },
        maxTotalCredits: { type: "number", description: "积分预算上限熔断值（默认 1500）" },
        concurrency: { type: "number", description: "并发数 1..3（默认 2）" },
      },
      required: ["projectCode", "source"],
    },
  },
  {
    name: "magiclight_get_autopilot_status",
    description: "查询 Autopilot 批量任务的实时进度、各条已达阶段及预算积分消耗状态。",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string", description: "指定 run_id 查询单个任务" },
        projectCode: { type: "string", description: "或传项目代号查询近期任务列表" },
      },
    },
  },
  {
    name: "magiclight_resume_autopilot",
    description: "在人工确认卡点或提高积分预算上限后，继续推进已暂停/等待审批的 Autopilot 批量任务。",
    inputSchema: {
      type: "object",
      properties: {
        runId: { type: "string" },
        nextStopAt: {
          type: "string",
          enum: ["storyboard", "prompts", "canvas_draft", "video_submitted", "delivered"],
          description: "新的目标卡点，如 video_submitted 或 delivered",
        },
        maxTotalCredits: { type: "number", description: "可选：提高本次总积分预算上限" },
      },
      required: ["runId"],
    },
  },
  {
    name: "magiclight_cancel_autopilot",
    description: "安全取消正在运行的 Autopilot 批量任务（已入队未执行项会停止）。",
    inputSchema: {
      type: "object",
      properties: { runId: { type: "string" } },
      required: ["runId"],
    },
  },
  {
    name: "magiclight_sync_canvas_takes",
    description: "立即从即梦共享画布同步拉取指定创意单已完成的视频到本地 05_takes/ 并自动设为主用 V1。",
    inputSchema: {
      type: "object",
      properties: { epUid: { type: "string" } },
      required: ["epUid"],
    },
  },
];

async function callSidecar(
  baseUrl: string,
  fetchImpl: typeof fetch,
  routePath: string,
  init?: RequestInit,
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, "")}${routePath}`;
  const resp = await fetchImpl(url, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await resp.text();
  let json: unknown = text;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!resp.ok) {
    const errMsg =
      typeof json === "object" && json !== null && "error" in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return json;
}

function redactSettings(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) return {};
  const obj = { ...(raw as Record<string, unknown>) };
  const hasKey =
    Boolean(obj.arkApiKeyConfigured) ||
    (typeof obj.arkApiKey === "string" && obj.arkApiKey.trim().length > 0);
  obj.arkApiKey = hasKey ? "***" : "";
  obj.arkApiKeyConfigured = hasKey;
  return obj;
}

async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  baseUrl: string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  switch (name) {
    case "magiclight_health": {
      const [health, settingsRaw, account] = await Promise.all([
        callSidecar(baseUrl, fetchImpl, "/api/health"),
        callSidecar(baseUrl, fetchImpl, "/api/studio/settings").catch(() => ({})),
        callSidecar(baseUrl, fetchImpl, "/api/dreamina/account").catch((e) => ({
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        })),
      ]);
      return { health, settings: redactSettings(settingsRaw), dreaminaAccount: account };
    }
    case "magiclight_list_projects":
      return callSidecar(baseUrl, fetchImpl, "/api/projects");
    case "magiclight_get_project_overview": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const [episodes, globalAssets, scriptLib] = await Promise.all([
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/episodes`),
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/global-assets`),
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/script-library`),
      ]);
      const assetsArr = Array.isArray(globalAssets) ? (globalAssets as Array<Record<string, unknown>>) : [];
      const scriptArr = Array.isArray(scriptLib) ? (scriptLib as Array<Record<string, unknown>>) : [];
      return {
        projectCode: code,
        episodes,
        globalAssetCount: assetsArr.length,
        globalAssets: assetsArr.map((a) => ({
          asset_uid: a.asset_uid,
          category: a.category,
          tag_name: a.tag_name,
          script_alias: a.script_alias,
          status: a.status,
        })),
        scriptEpisodeCount: scriptArr.length,
        scriptEpisodes: scriptArr.map((s) => ({
          episode_num: s.episode_num,
          episode_label: s.episode_label,
          title: s.title,
          hook_score: s.hook_score,
          word_count: s.word_count,
          characters_json: s.characters_json,
        })),
      };
    }
    case "magiclight_read_script_episode": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const all = (await callSidecar(
        baseUrl,
        fetchImpl,
        `/api/projects/${encodeURIComponent(code)}/script-library`,
      )) as Array<Record<string, unknown>>;
      const wanted = Array.isArray(args.episodeNums)
        ? new Set(args.episodeNums.map(Number).filter(Number.isFinite))
        : null;
      if (!wanted || wanted.size === 0) {
        return all.map((s) => ({
          episode_num: s.episode_num,
          episode_label: s.episode_label,
          title: s.title,
          hook_score: s.hook_score,
          word_count: s.word_count,
        }));
      }
      return all.filter((s) => wanted.has(Number(s.episode_num)));
    }
    case "magiclight_get_episode_detail": {
      const epUid = String(args.epUid || "").trim();
      if (!epUid) throw new Error("缺少 epUid");
      return callSidecar(baseUrl, fetchImpl, `/api/episodes/${encodeURIComponent(epUid)}`);
    }
    case "magiclight_start_autopilot": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const { projectCode: _omit, ...body } = args;
      return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/autopilot/start`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    case "magiclight_get_autopilot_status": {
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (runId) {
        return callSidecar(baseUrl, fetchImpl, `/api/autopilot/${encodeURIComponent(runId)}`);
      }
      const code = typeof args.projectCode === "string" ? args.projectCode.trim() : "";
      if (code) {
        return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/autopilot/runs`);
      }
      throw new Error("请提供 runId 或 projectCode");
    }
    case "magiclight_resume_autopilot": {
      const runId = String(args.runId || "").trim();
      if (!runId) throw new Error("缺少 runId");
      const { runId: _omit, ...body } = args;
      return callSidecar(baseUrl, fetchImpl, `/api/autopilot/${encodeURIComponent(runId)}/resume`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    case "magiclight_cancel_autopilot": {
      const runId = String(args.runId || "").trim();
      if (!runId) throw new Error("缺少 runId");
      return callSidecar(baseUrl, fetchImpl, `/api/autopilot/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }
    case "magiclight_sync_canvas_takes": {
      const epUid = String(args.epUid || "").trim();
      if (!epUid) throw new Error("缺少 epUid");
      return callSidecar(baseUrl, fetchImpl, `/api/episodes/${encodeURIComponent(epUid)}/draw/sync-canvas`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }
    default:
      throw new Error(`未知 MCP 工具: ${name}`);
  }
}

export async function handleMcpJsonRpcRequest(
  msg: McpJsonRpcRequest,
  baseUrl = process.env.MAGICLIGHT_SIDECAR_URL || "http://127.0.0.1:17890",
  fetchImpl: typeof fetch = fetch,
): Promise<McpJsonRpcResponse | null> {
  if (msg.id === undefined || msg.method === "notifications/initialized") {
    return null;
  }
  const id = msg.id ?? null;

  try {
    if (msg.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "magiclight-ai-studio", version: "1.1.0" },
        },
      };
    }

    if (msg.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MAGICLIGHT_MCP_TOOLS },
      };
    }

    if (msg.method === "tools/call") {
      const params = (msg.params || {}) as { name?: string; arguments?: Record<string, unknown> };
      const toolName = String(params.name || "");
      const toolArgs = (params.arguments || {}) as Record<string, unknown>;
      try {
        const out = await executeMcpTool(toolName, toolArgs, baseUrl, fetchImpl);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export function runStdioMcpServer(): void {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: McpJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as McpJsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    void handleMcpJsonRpcRequest(parsed).then((resp) => {
      if (resp) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    });
  });
}

const normalizeEntryPath = (p: string) => path.resolve(p.replace(/^\\\\\?\\/, "")).toLowerCase();
const isEntrypoint =
  Boolean(process.argv[1]) &&
  normalizeEntryPath(fileURLToPath(import.meta.url)) === normalizeEntryPath(process.argv[1]);

if (isEntrypoint) {
  runStdioMcpServer();
}
