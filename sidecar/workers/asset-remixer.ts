import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerAssetFile } from "../orchestrator/asset-manager.js";
import type { StudioDb } from "../orchestrator/db.js";
import { getProjectDir, recomputeEpisodeDirtyState } from "../orchestrator/fingerprint.js";
import { sseHub } from "../orchestrator/sse.js";
import { loadStudioSettings } from "../orchestrator/studio-settings.js";
import type {
  AssetCategory,
  AssetRow,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
  VideoGenMode,
} from "../orchestrator/types.js";
import {
  compilePromptWithNodeRefs,
  downloadDreaminaResourceSafe,
  ensureAssetImageNode,
  ensureEpisodeCanvas,
  ensureProjectCreativeCanvas,
  extractCliError,
  extractNodeAndSubmitIds,
  listCanvasNodes,
  runDreaminaCli,
  runDreaminaCliWithRetry,
} from "./dreamina-worker.js";

export type RemixMode = "variation" | "keyframe_staging" | "frame_replace" | "t2i";
export type ImageGenEngineChoice = "auto" | "ark_seedream" | "dreamina_cli";

export interface RemixAssetParams {
  projectCode: string;
  episodeId?: string | null;
  remixMode: RemixMode;
  parentAssetUids?: string[];
  prompt: string;
  targetCategory?: AssetCategory;
  tagName?: string;
  ratio?: string;
  resolution?: string;
  model?: string;
  engine?: ImageGenEngineChoice;
  fetchImpl?: typeof fetch;
  bindGroupUid?: string;
  bindSlot?: "first" | "last";
  jobId?: string;
}

export interface RemixAssetResult {
  asset: AssetRow;
  canvasId: string;
  nodeId?: string;
  resourceId: string;
  usedEngine?: "ark_seedream" | "dreamina_cli";
  affectedUnits: number;
  boundGroup?: DrawGroupRow | null;
}

export function mapAspectToArkSize(ratio: string, resolution: string): string {
  const r = (ratio || "9:16").trim();
  const res = (resolution || "2K").trim().toUpperCase();
  const is1K = res === "1K" || res === "720P" || res === "480P";
  if (r === "16:9") return is1K ? "1280x720" : "2560x1440";
  if (r === "3:4") return is1K ? "960x1280" : "1728x2304";
  if (r === "4:3") return is1K ? "1280x960" : "2304x1728";
  if (r === "1:1") return is1K ? "1024x1024" : "2048x2048";
  return is1K ? "720x1280" : "1440x2560";
}

function fileToDataUrl(absPath: string): string {
  const ext = path.extname(absPath).toLowerCase();
  const mime =
    ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : "image/png";
  const b64 = fs.readFileSync(absPath).toString("base64");
  return `data:${mime};base64,${b64}`;
}

export async function generateImageViaArkSeedream(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  ratio: string;
  resolution: string;
  referenceFilePaths?: string[];
  outFilePath: string;
  fetchImpl?: typeof fetch;
}): Promise<{ model: string; size: string }> {
  const doFetch = params.fetchImpl || fetch;
  const endpoint = `${(params.baseUrl || "https://ark.cn-beijing.volces.com/api/v3").replace(/\/+$/, "")}/images/generations`;
  const size = mapAspectToArkSize(params.ratio, params.resolution);
  const cleanPrompt = (params.prompt || "")
    .replace(/\{\{node:[^}]+\}\}/g, "")
    .replace(/@([A-Za-z0-9_\u4e00-\u9fa5-]+)/g, "$1")
    .trim();

  const refUrls = (params.referenceFilePaths || [])
    .filter((p) => Boolean(p) && fs.existsSync(p))
    .slice(0, 6)
    .map(fileToDataUrl);

  const payload: Record<string, unknown> = {
    model: params.model || "doubao-seedream-4-0-250828",
    prompt: cleanPrompt,
    size,
    response_format: "b64_json",
    watermark: false,
  };
  if (refUrls.length === 1) {
    payload.image = refUrls[0];
  } else if (refUrls.length > 1) {
    payload.image = refUrls;
  }

  const resp = await doFetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  if (!resp.ok) {
    const errObj = json?.error as { message?: string } | undefined;
    throw new Error(`火山方舟 Seedream API 调用失败 (HTTP ${resp.status}): ${errObj?.message || text.slice(0, 240)}`);
  }
  const firstItem = Array.isArray(json?.data) ? (json.data[0] as { b64_json?: string; url?: string } | undefined) : undefined;
  fs.mkdirSync(path.dirname(params.outFilePath), { recursive: true });
  if (firstItem?.b64_json) {
    fs.writeFileSync(params.outFilePath, Buffer.from(firstItem.b64_json, "base64"));
  } else if (firstItem?.url) {
    const imgResp = await doFetch(firstItem.url);
    if (!imgResp.ok) {
      throw new Error(`下载火山方舟返回图片 URL 失败: HTTP ${imgResp.status}`);
    }
    const buf = Buffer.from(await imgResp.arrayBuffer());
    fs.writeFileSync(params.outFilePath, buf);
  } else {
    throw new Error("火山方舟 Seedream API 返回成功但缺少 b64_json/url 图片数据");
  }
  return { model: String(payload.model), size };
}

export async function remixAssetWithDreamina(
  db: StudioDb,
  params: RemixAssetParams,
): Promise<RemixAssetResult> {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(params.projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${params.projectCode}`);

  const promptText = (params.prompt || "").trim();
  if (!promptText) throw new Error("请填写二创或定妆提示词");

  const projectDir = getProjectDir(proj);
  const parentUids = [...new Set((params.parentAssetUids || []).filter(Boolean))];
  const parentAssets: Array<{ row: AssetRow; absPath: string; md5: string }> = [];

  for (const uid of parentUids) {
    const row = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(uid) as AssetRow | undefined;
    if (!row || row.status !== "READY" || !row.rel_path || !row.file_md5) {
      throw new Error(`参考资产 ${uid} 不存在或未就绪`);
    }
    const absPath = path.isAbsolute(row.rel_path) ? row.rel_path : path.join(projectDir, row.rel_path);
    if (!fs.existsSync(absPath)) {
      throw new Error(`参考资产文件不存在: ${absPath}`);
    }
    parentAssets.push({ row, absPath, md5: row.file_md5 });
  }

  let epRow: EpisodeRow | undefined;
  if (params.episodeId) {
    epRow = db
      .prepare("SELECT * FROM episodes WHERE project_code = ? AND episode_id = ?")
      .get(params.projectCode, params.episodeId) as EpisodeRow | undefined;
  }

  const ratio = (params.ratio || proj.aspect_ratio || "9:16").trim();
  const resolution = (params.resolution || "1.5K").trim();
  const targetCategory: AssetCategory =
    params.targetCategory ||
    (params.remixMode === "keyframe_staging" || params.remixMode === "frame_replace"
      ? "keyframe"
      : parentAssets[0]?.row.category || "character");

  const defaultStem =
    params.remixMode === "keyframe_staging"
      ? `${params.episodeId || "CR"}_首帧_${Date.now().toString().slice(-6)}`
      : params.remixMode === "frame_replace"
        ? `${params.episodeId || "CR"}_换帧_${Date.now().toString().slice(-6)}`
        : `二创_${Date.now().toString().slice(-6)}`;
  const cleanStem = (params.tagName || defaultStem)
    .replace(/^@/, "")
    .replace(/[<>:"/\\|?*]+/g, "_")
    .trim() || defaultStem;

  const settings = loadStudioSettings();
  const arkApiKey = (settings.arkApiKey || process.env.ARK_API_KEY || "").trim();
  const requestedEngine = params.engine || settings.imageGenEngine || "auto";
  if (requestedEngine === "ark_seedream" && !arkApiKey) {
    throw new Error("请在「设置 → 工作流与模型 → 生图引擎配置」中填写火山引擎方舟 ARK_API_KEY（或设置系统环境变量 ARK_API_KEY）");
  }
  const useArkEngine =
    requestedEngine === "ark_seedream" || (requestedEngine === "auto" && Boolean(arkApiKey));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opentake_remix_"));
  const tmpFile = path.join(tmpDir, `${cleanStem}.png`);
  try {
    let canvasId = epRow?.dreamina_canvas_id || "";
    let nodeId: string | undefined;
    let resourceId = "";

    if (useArkEngine) {
      const arkModel =
        (params.model && !params.model.startsWith("seedream_") ? params.model : "") ||
        settings.arkImageModel ||
        "doubao-seedream-4-0-250828";
      const refDesc =
        params.remixMode !== "t2i" && parentAssets.length > 0
          ? `基于参考图 ${parentAssets.map((p) => p.row.script_alias || p.row.tag_name.replace(/^@/, "")).join("、")}：`
          : "";
      const arkPrompt = `${refDesc}${promptText.replace(/@([A-Za-z0-9_\u4e00-\u9fa5-]+)/g, "$1")}`;
      sseHub.broadcast("job:progress", {
        job_id: params.jobId,
        project_code: params.projectCode,
        stage: `调用火山引擎方舟 Seedream API 生图 (${arkModel} · ${ratio} · ${resolution})...`,
      });
      await generateImageViaArkSeedream({
        baseUrl: settings.arkApiBaseUrl,
        apiKey: arkApiKey,
        model: arkModel,
        prompt: arkPrompt,
        ratio,
        resolution,
        referenceFilePaths: params.remixMode !== "t2i" ? parentAssets.map((p) => p.absPath) : [],
        outFilePath: tmpFile,
        fetchImpl: params.fetchImpl,
      });
      resourceId = `ark_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    } else {
      canvasId = epRow
        ? await ensureEpisodeCanvas(db, epRow, proj)
        : await ensureProjectCreativeCanvas(db, params.projectCode);

      const remoteNodes = await listCanvasNodes(canvasId);
      const remoteImageNodeIds = new Set(
        remoteNodes.filter((n) => n.type === "image" && !n.title.endsWith("_站位图")).map((n) => n.nodeId),
      );
      const nextImageIndexRef = { value: remoteImageNodeIds.size };

      const tagToNodeId = new Map<string, string>();
      const refNodeIds: string[] = [];
      const refDescriptions: string[] = [];

      if (params.remixMode !== "t2i") {
        for (const parent of parentAssets) {
          const cleanTitle = parent.row.tag_name.replace(/^@/, "");
          sseHub.broadcast("job:progress", {
            job_id: params.jobId,
            project_code: params.projectCode,
            stage: `上传参考资产 ${cleanTitle}...`,
          });
          const uploaded = await ensureAssetImageNode(
            db,
            canvasId,
            parent.absPath,
            parent.md5,
            cleanTitle,
            remoteImageNodeIds,
            nextImageIndexRef,
          );
          tagToNodeId.set(parent.row.tag_name, uploaded.nodeId);
          if (!refNodeIds.includes(uploaded.nodeId)) {
            refNodeIds.push(uploaded.nodeId);
          }
          const alias = parent.row.script_alias || cleanTitle;
          refDescriptions.push(`${alias}({{node:${uploaded.nodeId}}})`);
        }
      }

      let compiledPrompt = compilePromptWithNodeRefs(promptText, tagToNodeId);
      if (refNodeIds.length > 0 && !/\{\{node:node_/.test(compiledPrompt)) {
        compiledPrompt = `基于参考图 ${refDescriptions.join("、")}：${compiledPrompt}`;
      }

      const mode = refNodeIds.length > 0 && params.remixMode !== "t2i" ? "i2i" : "t2i";
      const model = (params.model || "seedream_5.5").trim();
      const submitId = crypto.randomUUID();
      const creditCeiling = Math.max(50, proj.credit_ceiling_per_take || 300);

      const createArgs = [
        "node",
        "create",
        "image",
        "--project-id",
        canvasId,
        "--mode",
        mode,
        "--model",
        model,
        "--ratio",
        ratio,
        "--resolution",
        resolution,
        "--count",
        "1",
        "--prompt",
        compiledPrompt,
        "--title",
        cleanStem,
        "--submit-id",
        submitId,
        "--credit-ceiling",
        String(creditCeiling),
        "--run",
        "--non-interactive",
        "--format",
        "json",
      ];
      if (mode === "i2i") {
        for (const nid of refNodeIds) {
          createArgs.push("--ref", `node:${nid}`);
        }
      }

      sseHub.broadcast("job:progress", {
        job_id: params.jobId,
        project_code: params.projectCode,
        stage: `提交即梦生图 (${model} · ${resolution} · ${mode})...`,
      });

      const createRes = await runDreaminaCliWithRetry(createArgs, {
        timeoutMs: 90_000,
        maxAttempts: 2,
      });
      const ids = extractNodeAndSubmitIds(createRes);
      nodeId = ids.nodeId;

      if (createRes.exitCode === 10 || extractCliError(createRes).isCeilingError) {
        throw new Error(extractCliError(createRes).message);
      }
      if (createRes.exitCode === 11 || createRes.exitCode === 13) {
        const info = extractCliError(createRes);
        throw new Error(createRes.exitCode === 11 ? `即梦需要重新登录: ${info.message}` : `策略拦截: ${info.message}`);
      }
      if (createRes.exitCode !== 0 && createRes.exitCode !== 20) {
        throw new Error(`提交生图失败: ${extractCliError(createRes).message}`);
      }

      const actualSubmitId = ids.submitId || submitId;
      resourceId =
        (createRes.json?.data as { resources?: Array<{ resourceId?: string }> } | undefined)?.resources?.[0]?.resourceId ||
        "";

      if (!resourceId) {
        sseHub.broadcast("job:progress", {
          job_id: params.jobId,
          project_code: params.projectCode,
          stage: "等待即梦生图出图...",
        });
        const waitRes = await runDreaminaCli(
          [
            "operation",
            "wait",
            actualSubmitId,
            "--project-id",
            canvasId,
            "--timeout",
            "240s",
            "--interval",
            "4s",
            "--format",
            "json",
          ],
          270_000,
        );
        if (waitRes.exitCode !== 0) {
          throw new Error(`等待生图失败: ${extractCliError(waitRes).message}`);
        }
        const waitData = (waitRes.json?.data || {}) as {
          resources?: Array<{ resourceId?: string }>;
        };
        resourceId = waitData.resources?.find((r) => r.resourceId)?.resourceId || "";
      }

      if (!resourceId) {
        throw new Error("即梦生图返回成功但缺少 resourceId");
      }

      try {
        await downloadDreaminaResourceSafe(canvasId, resourceId, tmpFile, 120_000);
      } catch (err) {
        throw new Error(`下载二创成图失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const registered = registerAssetFile(db, {
      project_code: params.projectCode,
      episode_id: params.episodeId || null,
      category: targetCategory,
      asset_layer: "derived",
      parent_asset_uids: parentUids,
      remix_mode: params.remixMode,
      remix_prompt: promptText,
      tag_name: `@${cleanStem}`,
      script_alias: cleanStem,
      filename: `${cleanStem}.png`,
      sourceFilePath: tmpFile,
    });

    let boundGroup: DrawGroupRow | null = null;
    if (params.bindGroupUid && params.bindSlot) {
      const existingGroup = db
        .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
        .get(params.bindGroupUid) as DrawGroupRow | undefined;
      if (existingGroup) {
        const nextKeyframe =
          params.bindSlot === "first" ? registered.asset.asset_uid : existingGroup.keyframe_asset_uid;
        const nextEndframe =
          params.bindSlot === "last" ? registered.asset.asset_uid : existingGroup.endframe_asset_uid;
        let nextVideoMode: VideoGenMode = existingGroup.video_mode || "multimodal_ref";
        if (params.bindSlot === "last" || (nextKeyframe && nextEndframe)) {
          nextVideoMode = "first_last_frame";
        } else if (nextVideoMode === "multimodal_ref") {
          nextVideoMode = "first_frame";
        }

        db.prepare(
          `UPDATE draw_groups SET
             keyframe_asset_uid = ?,
             endframe_asset_uid = ?,
             video_mode = ?,
             updated_at = CURRENT_TIMESTAMP
           WHERE group_uid = ?`,
        ).run(nextKeyframe || null, nextEndframe || null, nextVideoMode, existingGroup.group_uid);

        recomputeEpisodeDirtyState(db, existingGroup.ep_uid);
        boundGroup = db
          .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
          .get(existingGroup.group_uid) as DrawGroupRow;
        sseHub.broadcast("group:status", {
          ep_uid: existingGroup.ep_uid,
          group_uid: existingGroup.group_uid,
          gid: existingGroup.gid,
          status: boundGroup.status,
        });
      }
    }

    return {
      asset: registered.asset,
      canvasId,
      nodeId,
      resourceId,
      usedEngine: useArkEngine ? "ark_seedream" : "dreamina_cli",
      affectedUnits: registered.affectedUnits,
      boundGroup,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
