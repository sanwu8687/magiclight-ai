import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import sidecarPkg from "../package.json" with { type: "json" };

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
  {
    name: "magiclight_create_project",
    description:
      "在魔光 AI 中新建短剧漫剧或创意视频项目（默认按全局默认存储根目录与工作模式初始化目录与 SQLite 元数据）",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号，建议字母/数字，如 FS27" },
        projectName: { type: "string", description: "项目显示名称，未填则使用 projectCode" },
        workspaceMode: {
          type: "string",
          enum: ["drama", "creative"],
          description: "项目类型：drama（标准短剧/漫剧全流程）或 creative（单视频复刻与创意视频），默认 drama",
        },
        nasRootPath: { type: "string", description: "可选项目本地/NAS 根目录，留空使用全局默认目录" },
        defaultCategory: { type: "string", description: "可选默认品类，如 drama_series / drama_promo" },
        aspectRatio: { type: "string", enum: ["9:16", "16:9", "1:1"], description: "画幅比例，默认 9:16" },
        resolution: { type: "string", description: "输出分辨率，如 480P / 720P / 1080P" },
        defaultCapacity: { type: "number", enum: [15, 30], description: "单组视频目标时长基准（15 或 30 秒）" },
        defaultModel: { type: "string", description: "即梦默认视频模型 ID" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_list_tasks",
    description: "查看魔光 AI 任务中心的运行中、排队中、已完成与失败任务快照",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "可选：仅筛选指定项目代号的任务" },
        includeActions: { type: "boolean", description: "是否包含待处理行动项，默认 true" },
      },
    },
  },
  {
    name: "magiclight_list_outputs",
    description: "扫描并列出项目的全部本地产出文件（分集脚本、资产清单、分镜、提示词、视频 Takes 与导出成片）",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号，如 FS26" },
        force: { type: "boolean", description: "是否跳过缓存强制重新扫描磁盘，默认 false" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_import_script",
    description:
      "导入整部短剧剧本到项目全本剧本库（支持传入本地 .txt/.md/.docx 路径或原始剧本文本），也可按分集模式直接切分建集",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号" },
        mode: {
          type: "string",
          enum: ["script_library", "split_episodes"],
          description: "导入模式：script_library（写入全本剧本库，默认）或 split_episodes（正则切集并提交创建分集）",
        },
        filePath: { type: "string", description: "可选：本地剧本文件绝对路径（支持 .txt / .md / .docx）" },
        rawText: { type: "string", description: "可选：直接传入剧本纯文本内容（未传 filePath 时必填）" },
        filename: { type: "string", description: "可选：自定义文件名" },
        replaceExisting: { type: "boolean", description: "是否覆盖已有全本剧本库，默认 true" },
        pattern: { type: "string", description: "仅 split_episodes 模式：自定义切集正则表达式" },
        commit: { type: "boolean", description: "仅 split_episodes 模式：是否提交创建分集，默认 true" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_link_assets_dir",
    description: "关联本机资产图片/音频目录到项目资产库并自动按命名规则归类（人物/产品/场景/道具/风格）",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号" },
        dirPath: { type: "string", description: "本机资产文件夹绝对路径" },
        defaultCategory: {
          type: "string",
          enum: ["auto", "CHARACTER", "PRODUCT", "SCENE", "PROP", "STYLE"],
          description: "默认归类规则，默认 auto 自动识别",
        },
        recursive: { type: "boolean", description: "是否递归扫描子目录，默认 true" },
        lockAll: { type: "boolean", description: "关联完成后是否顺便批量锁定所有就绪分集的资产白名单，默认 false" },
      },
      required: ["projectCode", "dirPath"],
    },
  },
  {
    name: "magiclight_import_reference_videos",
    description: "导入参考爆款视频目录或文件列表到项目拉片库，并可一键入队预处理（抽帧/字幕）或 AI 深度拉片",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号" },
        folderPath: { type: "string", description: "可选：本地参考视频文件夹绝对路径" },
        items: {
          type: "array",
          description: "可选：视频条目列表",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              videoPath: { type: "string" },
              filename: { type: "string" },
              categoryId: { type: "string" },
            },
          },
        },
        categoryId: { type: "string", description: "可选品类 ID" },
        autoPreprocess: { type: "boolean", description: "导入后是否立即入队 FFmpeg 抽帧/语音识别预处理" },
        autoAnalyze: { type: "boolean", description: "导入后是否直接入队 AI 深度拉片" },
        providerId: { type: "string", description: "可选 LLM/VLM 引擎 ID" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_list_templates",
    description: "查看魔光 AI 已沉淀的创意拉片模板库列表（可用于后续一键复刻参考结构）",
    inputSchema: {
      type: "object",
      properties: {
        categoryId: { type: "string", description: "可选：按品类筛选模板" },
      },
    },
  },
  {
    name: "magiclight_start_drama_batch",
    description:
      "触发或查询标准短剧项目的全集批量任务（批量分镜脚本 / 批量 Seedance 提示词 / 分镜+提示词两阶段流水线）",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号" },
        action: {
          type: "string",
          enum: ["start", "status", "cancel"],
          description: "操作类型：start（启动批量，默认）/ status（查看当前批量状态）/ cancel（取消）",
        },
        batchId: { type: "string", description: "仅 action=cancel 时需要：批量任务 ID" },
        mode: {
          type: "string",
          enum: ["storyboard", "prompts", "pipeline"],
          description: "生成模式：storyboard（仅分镜）/ prompts（仅提示词）/ pipeline（分镜+提示词，默认）",
        },
        epUids: { type: "array", items: { type: "string" }, description: "可选：指定只跑哪些分集 UID" },
        capacity: { type: "number", enum: [15, 30], description: "可选分组容量（15 或 30 秒）" },
        concurrency: { type: "number", description: "可选并发数（1-4）" },
        skipExisting: { type: "boolean", description: "是否跳过已有产出，默认 true" },
        extraInstruction: { type: "string", description: "可选附加导演/分镜风格指令" },
        providerId: { type: "string", description: "可选指定推理引擎 ID，如 codex / agy" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_stage_canvas_batches",
    description:
      "零积分建壳：按每 10 集一组批量创建即梦画布、上传并绑定资产节点与空白参考壳（默认不消费视频生成积分）",
    inputSchema: {
      type: "object",
      properties: {
        projectCode: { type: "string", description: "项目代号" },
        action: {
          type: "string",
          enum: ["start", "status", "cancel"],
          description: "操作类型：start（启动建壳，默认）/ status（查看各批画布进度）/ cancel（取消）",
        },
        autoRepair: { type: "boolean", description: "建壳前是否先执行缺失资产自动修复，默认 false" },
        autoLock: { type: "boolean", description: "建壳前是否自动锁定资产与提示词门禁，默认 true" },
      },
      required: ["projectCode"],
    },
  },
  {
    name: "magiclight_smart_rough_cut",
    description: "对指定分集执行智能粗剪：自动优选 Best Take、按音频阈值裁剪空白并可选生成 SRT 字幕与粗剪时间线",
    inputSchema: {
      type: "object",
      properties: {
        epUid: { type: "string", description: "分集 UID，如 FS26_EP01" },
        autoTrim: { type: "boolean", description: "是否自动首尾裁剪，默认 true" },
        autoSelectBestTake: { type: "boolean", description: "是否自动优选最佳 Take，默认 true" },
        generateSrt: { type: "boolean", description: "是否同步生成 SRT 字幕，默认 true" },
        forceRetrim: { type: "boolean", description: "是否强制重算裁剪点" },
      },
      required: ["epUid"],
    },
  },
  {
    name: "magiclight_delivery_qc_and_package",
    description: "对指定分集运行成片交付质量检查（QC），并可按需打包导出 MP4 / SRT / FCPXML / Premiere XML",
    inputSchema: {
      type: "object",
      properties: {
        epUid: { type: "string", description: "分集 UID，如 FS26_EP01" },
        packageDelivery: {
          type: "boolean",
          description: "false（默认）仅执行交付前 QC 检查；true 在 QC 后直接打包交付产物",
        },
        includeMp4: { type: "boolean", description: "打包时是否包含成片 MP4，默认 true" },
        includeSrt: { type: "boolean", description: "打包时是否包含 SRT 字幕，默认 true" },
        includeFcpxml: { type: "boolean", description: "打包时是否包含 FCPXML 时间线，默认 true" },
        includeXmeml: { type: "boolean", description: "打包时是否包含 Premiere XMEML 时间线，默认 true" },
        force: { type: "boolean", description: "QC 有警告时是否强制打包" },
      },
      required: ["epUid"],
    },
  },
  {
    name: "magiclight_create_rework_ticket",
    description: "针对某一分集或某组镜头创建结构化返修工单（支持重抽 redraw 或 15 秒尾帧修补 tail_patch）",
    inputSchema: {
      type: "object",
      properties: {
        epUid: { type: "string", description: "分集 UID，如 FS26_EP01" },
        comment: { type: "string", description: "清晰描述画面问题、穿帮点或修改要求" },
        groupUid: { type: "string", description: "可选：镜头组 UID，如 FS26_EP01_G1" },
        takeUid: { type: "string", description: "可选：问题 Take UID" },
        mediaPath: { type: "string", description: "可选：关联本地视频文件路径" },
        mode: { type: "string", enum: ["redraw", "tail_patch"], description: "返修模式：redraw 或 tail_patch" },
        timecodeSec: { type: "number", description: "尾帧切分或问题发生的时间戳（秒）" },
        defectTags: { type: "array", items: { type: "string" }, description: "可选缺陷标签列表" },
        reasonCategory: {
          type: "string",
          enum: ["DRAW_DEFECT", "TAIL_PATCH_15S", "PROMPT_ISSUE", "ASSET_MISSING", "EDIT_PACING"],
          description: "工单原因分类",
        },
      },
      required: ["epUid", "comment"],
    },
  },
];

export interface McpToolCatalogItem {
  name: string;
  category: string;
  description: string;
}

const MCP_TOOL_CATEGORY_MAP: Record<string, string> = {
  magiclight_health: "系统状态与诊断",
  magiclight_list_tasks: "系统状态与诊断",
  magiclight_list_projects: "项目管理",
  magiclight_create_project: "项目管理",
  magiclight_get_project_overview: "项目管理",
  magiclight_get_episode: "分集与脚本",
  magiclight_import_script: "分集与脚本",
  magiclight_save_storyboard: "分集与脚本",
  magiclight_link_assets_dir: "资产与参考库",
  magiclight_import_reference_videos: "资产与参考库",
  magiclight_list_templates: "创意与模板",
  magiclight_run_creative_tool: "创意与模板",
  magiclight_start_drama_batch: "批量分镜与提示词",
  magiclight_stage_canvas_batches: "即梦画布（零积分建壳）",
  magiclight_start_autopilot: "自动化流水线",
  magiclight_get_autopilot_status: "自动化流水线",
  magiclight_resume_autopilot: "自动化流水线",
  magiclight_cancel_autopilot: "自动化流水线",
  magiclight_smart_rough_cut: "粗剪时间线与导演",
  magiclight_list_outputs: "成片交付与质检",
  magiclight_delivery_qc_and_package: "成片交付与质检",
  magiclight_create_rework_ticket: "成片交付与质检",
};

export function getMcpToolCatalog(): McpToolCatalogItem[] {
  return MAGICLIGHT_MCP_TOOLS.map((tool) => ({
    name: tool.name,
    category: MCP_TOOL_CATEGORY_MAP[tool.name] || "核心制片",
    description: tool.description,
  }));
}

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
        callSidecar(baseUrl, fetchImpl, "/api/dreamina/status").catch((e) => ({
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
      const [projectDetail, scriptLib, videoAnalyses] = await Promise.all([
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}`),
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/script-library`).catch(() => []),
        callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/video-analyses`).catch(() => null),
      ]);
      const detailObj = (projectDetail && typeof projectDetail === "object" ? projectDetail : {}) as {
        project?: unknown;
        episodes?: unknown;
        global_assets?: unknown;
      };
      const episodes = detailObj.episodes ?? [];
      const globalAssets = detailObj.global_assets ?? [];
      const assetsArr = Array.isArray(globalAssets) ? (globalAssets as Array<Record<string, unknown>>) : [];
      const scriptArr = Array.isArray(scriptLib) ? (scriptLib as Array<Record<string, unknown>>) : [];
      const videoAnalysisItems =
        videoAnalyses && typeof videoAnalyses === "object" && Array.isArray((videoAnalyses as { items?: unknown }).items)
          ? ((videoAnalyses as { items: unknown[] }).items)
          : [];
      return {
        projectCode: code,
        project: detailObj.project ?? null,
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
        videoAnalysisCount: videoAnalysisItems.length,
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
    case "magiclight_create_project": {
      const projectCode = String(args.projectCode || args.project_code || "").trim();
      if (!projectCode) throw new Error("缺少 projectCode");
      const nasRootRaw = args.nasRootPath ?? args.nas_root_path;
      const body: Record<string, unknown> = {
        project_code: projectCode,
        project_name: String(args.projectName || args.project_name || projectCode).trim(),
      };
      if (typeof nasRootRaw === "string" && nasRootRaw.trim()) {
        body.nas_root_path = nasRootRaw.trim().replace(/^\\\\\?\\/, "");
      }
      if (args.workspaceMode || args.workspace_mode) {
        body.workspace_mode = args.workspaceMode || args.workspace_mode;
      }
      if (args.defaultCategory || args.default_category) {
        body.default_category = args.defaultCategory || args.default_category;
      }
      if (args.aspectRatio || args.aspect_ratio) {
        body.aspect_ratio = args.aspectRatio || args.aspect_ratio;
      }
      if (args.resolution) body.resolution = String(args.resolution);
      if (args.defaultCapacity !== undefined || args.default_capacity !== undefined) {
        body.default_capacity = Number(args.defaultCapacity ?? args.default_capacity);
      }
      if (args.defaultModel || args.default_model) {
        body.default_model = String(args.defaultModel || args.default_model);
      }
      return callSidecar(baseUrl, fetchImpl, "/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }
    case "magiclight_list_tasks": {
      const qs = new URLSearchParams();
      if (args.projectCode) qs.set("projectCode", String(args.projectCode).trim());
      if (args.includeActions === false) qs.set("includeActions", "0");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return callSidecar(baseUrl, fetchImpl, `/api/tasks${suffix}`);
    }
    case "magiclight_list_outputs": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const forceQs = args.force ? "?force=1" : "";
      return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/outputs${forceQs}`);
    }
    case "magiclight_import_script": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const mode = String(args.mode || "script_library");
      const filePath = typeof args.filePath === "string" ? args.filePath.trim().replace(/^\\\\\?\\/, "") : "";
      let rawText = typeof args.rawText === "string" ? args.rawText : undefined;
      let docxBase64: string | undefined;
      let filename = typeof args.filename === "string" ? args.filename.trim() : undefined;

      if (filePath) {
        if (!fs.existsSync(filePath)) {
          throw new Error(`找不到剧本文件: ${filePath}`);
        }
        if (!filename) filename = path.basename(filePath);
        if (filePath.toLowerCase().endsWith(".docx")) {
          docxBase64 = fs.readFileSync(filePath).toString("base64");
        } else {
          rawText = fs.readFileSync(filePath, "utf-8");
        }
      }

      if (mode === "split_episodes") {
        if (!rawText || !rawText.trim()) {
          throw new Error("split_episodes 模式需要传入纯文本 rawText 或 .txt/.md 文件路径");
        }
        return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/scripts/split`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: rawText,
            pattern: typeof args.pattern === "string" && args.pattern.trim() ? args.pattern : undefined,
            commit: args.commit !== false,
          }),
        });
      }

      if (!rawText?.trim() && !docxBase64) {
        throw new Error("缺少剧本内容：请提供 filePath（.txt/.md/.docx）或 rawText");
      }
      return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/script-library/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawText,
          docxBase64,
          filename,
          replaceExisting: args.replaceExisting !== false,
        }),
      });
    }
    case "magiclight_link_assets_dir": {
      const code = String(args.projectCode || "").trim();
      const dirPath = String(args.dirPath || "").trim().replace(/^\\\\\?\\/, "");
      if (!code || !dirPath) throw new Error("缺少 projectCode 或 dirPath");
      const linkRes = await callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/assets/link-dir`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dir_path: dirPath,
          default_category: args.defaultCategory || "auto",
          recursive: args.recursive !== false,
        }),
      });
      if (args.lockAll === true) {
        const lockRes = await callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/assets/lock-all`, {
          method: "POST",
        });
        return { ...(linkRes as Record<string, unknown>), lockAllResult: lockRes };
      }
      return linkRes;
    }
    case "magiclight_import_reference_videos": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const folderPath =
        typeof args.folderPath === "string" && args.folderPath.trim()
          ? args.folderPath.trim().replace(/^\\\\\?\\/, "")
          : undefined;
      const items = Array.isArray(args.items) ? args.items : undefined;
      if (!folderPath && (!items || items.length === 0)) {
        throw new Error("请提供 folderPath 或至少一条 items");
      }
      const importRes = (await callSidecar(
        baseUrl,
        fetchImpl,
        `/api/projects/${encodeURIComponent(code)}/video-analyses/import`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            folderPath,
            items,
            categoryId: typeof args.categoryId === "string" ? args.categoryId : undefined,
          }),
        },
      )) as { imported?: Array<{ va_uid: string }>; skippedDuplicates?: number };

      const vaUids = Array.isArray(importRes.imported) ? importRes.imported.map((item) => item.va_uid).filter(Boolean) : [];
      let queuedResult: unknown = null;
      if (vaUids.length > 0 && (args.autoAnalyze === true || args.autoPreprocess === true)) {
        queuedResult = await callSidecar(
          baseUrl,
          fetchImpl,
          `/api/projects/${encodeURIComponent(code)}/video-analyses/batch-queue`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              vaUids,
              action: args.autoAnalyze === true ? "analyze" : "preprocess",
              categoryId: typeof args.categoryId === "string" ? args.categoryId : undefined,
              providerId: typeof args.providerId === "string" ? args.providerId : undefined,
            }),
          },
        );
      }
      return { ...importRes, queuedResult };
    }
    case "magiclight_list_templates": {
      const categoryId = typeof args.categoryId === "string" ? args.categoryId.trim() : "";
      const qs = categoryId ? `?categoryId=${encodeURIComponent(categoryId)}` : "";
      return callSidecar(baseUrl, fetchImpl, `/api/creative/templates${qs}`);
    }
    case "magiclight_start_drama_batch": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const action = String(args.action || "start");
      if (action === "status") {
        return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/batch/status`);
      }
      if (action === "cancel") {
        const batchId = String(args.batchId || "").trim();
        if (!batchId) throw new Error("cancel 操作缺少 batchId");
        return callSidecar(
          baseUrl,
          fetchImpl,
          `/api/projects/${encodeURIComponent(code)}/batch/${encodeURIComponent(batchId)}/cancel`,
          { method: "POST" },
        );
      }
      return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/batch/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: String(args.mode || "pipeline"),
          epUids: Array.isArray(args.epUids) ? args.epUids : undefined,
          capacity: args.capacity !== undefined ? Number(args.capacity) : undefined,
          concurrency: args.concurrency !== undefined ? Number(args.concurrency) : undefined,
          skipExisting: args.skipExisting !== false,
          extraInstruction: typeof args.extraInstruction === "string" ? args.extraInstruction : undefined,
          providerId: typeof args.providerId === "string" ? args.providerId : undefined,
        }),
      });
    }
    case "magiclight_stage_canvas_batches": {
      const code = String(args.projectCode || "").trim();
      if (!code) throw new Error("缺少 projectCode");
      const action = String(args.action || "start");
      if (action === "status") {
        return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches/status`);
      }
      if (action === "cancel") {
        return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches/cancel`, {
          method: "POST",
        });
      }
      return callSidecar(baseUrl, fetchImpl, `/api/projects/${encodeURIComponent(code)}/draw/stage-all-batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoRepair: args.autoRepair === true,
          autoLock: args.autoLock !== false,
        }),
      });
    }
    case "magiclight_smart_rough_cut": {
      const epUid = String(args.epUid || "").trim();
      if (!epUid) throw new Error("缺少 epUid");
      return callSidecar(baseUrl, fetchImpl, `/api/episodes/${encodeURIComponent(epUid)}/timeline/smart-build`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoTrim: args.autoTrim !== false,
          autoSelectBestTake: args.autoSelectBestTake !== false,
          generateSrt: args.generateSrt !== false,
          forceRetrim: args.forceRetrim === true,
        }),
      });
    }
    case "magiclight_delivery_qc_and_package": {
      const epUid = String(args.epUid || "").trim();
      if (!epUid) throw new Error("缺少 epUid");
      const qc = await callSidecar(baseUrl, fetchImpl, `/api/episodes/${encodeURIComponent(epUid)}/delivery/qc`);
      if (args.packageDelivery !== true) {
        return { epUid, qc, packaged: null };
      }
      const packaged = await callSidecar(baseUrl, fetchImpl, `/api/episodes/${encodeURIComponent(epUid)}/delivery/package`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          includeMp4: args.includeMp4 !== false,
          includeSrt: args.includeSrt !== false,
          includeFcpxml: args.includeFcpxml !== false,
          includeXmeml: args.includeXmeml !== false,
          force: args.force === true,
        }),
      });
      return { epUid, qc, packaged };
    }
    case "magiclight_create_rework_ticket": {
      const epUid = String(args.epUid || "").trim();
      const comment = String(args.comment || "").trim();
      if (!epUid || !comment) throw new Error("缺少 epUid 或 comment");
      return callSidecar(baseUrl, fetchImpl, "/api/tickets/structured", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          epUid,
          groupUid: typeof args.groupUid === "string" ? args.groupUid : undefined,
          takeUid: typeof args.takeUid === "string" ? args.takeUid : undefined,
          mediaPath: typeof args.mediaPath === "string" ? args.mediaPath.replace(/^\\\\\?\\/, "") : undefined,
          mode: args.mode === "tail_patch" ? "tail_patch" : args.mode === "redraw" ? "redraw" : undefined,
          timecodeSec: args.timecodeSec !== undefined ? Number(args.timecodeSec) : undefined,
          defectTags: Array.isArray(args.defectTags) ? args.defectTags : undefined,
          reasonCategory: typeof args.reasonCategory === "string" ? args.reasonCategory : undefined,
          comment,
        }),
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
          serverInfo: { name: "magiclight-ai-studio", version: sidecarPkg.version || "1.1.3" },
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
