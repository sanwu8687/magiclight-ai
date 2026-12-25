import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  commitSplitScripts,
  createProject,
  linkExternalAssetsDir,
  lockAllProjectEpisodeAssets,
  previewSplitScript,
  registerAssetFile,
  scanEpisodeAssets,
} from "../orchestrator/asset-manager.js";
import {
  getRepoRoot,
  initDatabase,
  resolveFfmpegBinary,
  resolveFfprobeBinary,
  type StudioDb,
} from "../orchestrator/db.js";
import { hydrateAutopilotRunsFromDb, listAutopilotRuns } from "../workers/autopilot-runner.js";
import { applyAiEditPlan, smartAutoRoughCut } from "../orchestrator/auto-editor.js";
import { runWithConcurrency } from "../orchestrator/concurrency.js";
import {
  renderRoughCutMp4WithFfmpeg,
  type DeliveryPackageResult,
  type DeliveryQcReport,
} from "../orchestrator/delivery-service.js";
import { parseDraftMarkdown, retimeGroupPrompt } from "../orchestrator/draft-parser.js";
import {
  buildTakeVideoFileName,
  buildTimelineExportPath,
  formatEpisodeCnPrefix,
  resolveEpisodeFile,
} from "../orchestrator/episode-files.js";
import { computeDrawHash, getEpisodeDir, recomputeEpisodeDirtyState } from "../orchestrator/fingerprint.js";
import { applyMissingAssetFixToDraft } from "../orchestrator/issue-batch.js";
import { discoverLlmProviders, selectLlmProvider } from "../orchestrator/llm-discovery.js";
import { readProjectTextFile, scanProjectOutputs } from "../orchestrator/project-outputs.js";
import {
  applyTicketPromptAndLock,
  createStructuredReworkTicket,
} from "../orchestrator/rework-service.js";
import { buildServer } from "../orchestrator/server.js";
import { prepareCliCommand } from "../orchestrator/win-spawn.js";
import { recoverInterruptedJobs } from "../orchestrator/task-center.js";
import {
  loadStudioSettings,
  readCodexConfig,
  updateCodexModel,
  updateStudioSettings,
} from "../orchestrator/studio-settings.js";
import { cancelBatchRun, startBatchRun } from "../workers/batch-runner.js";
import {
  buildCodexDirectorArgs,
  extractEpisodeContactSheets,
  parseCodexJsonlLine,
  resetCodexDirectorSession,
} from "../workers/codex-director.js";
import { extractDialogueLines } from "../workers/dialogue-extract.js";
import {
  applyStyleAndHookOverrides,
  auditProjectCanvases,
  batchPushProjectEpisodesToDreamina,
  buildGroupCanvasTitles,
  buildStagingImagePrompt,
  compilePromptWithNodeRefs,
  evaluateStagingImageNeed,
  exportDeliveryTakes,
  getCanvasBatchMeta,
  harmonizeSwappedAssetPrompt,
  injectStagingRefIntoVideoPrompt,
  isCanvasUnavailableError,
  isTransientDreaminaError,
  isTransientUploadOrCanvasError,
  listProjectCanvasBatches,
  pollActiveCanvasesOnce,
  pushCreativeMatrixToDreamina,
  syncEpisodeTakesFromCanvas,
} from "../workers/dreamina-worker.js";
import { generateImageViaArkSeedream, mapAspectToArkSize } from "../workers/asset-remixer.js";
import { seedDefaultAiEngines } from "../orchestrator/engine-center.js";
import { ideateVideoAnalysisProposals, importProjectVideos } from "../orchestrator/video-library.js";
import { handleMcpJsonRpcRequest, MAGICLIGHT_MCP_TOOLS } from "../mcp/magiclight-mcp-server.js";
import { buildMcpConfigSnapshot, installMcpConfig } from "../orchestrator/mcp-config.js";
import { getVideoProxyProfile } from "../workers/video-analyzer.js";
import { ingestDraftMarkdown, recheckAndIngestDraft, retimeGroupAndRecheck } from "../workers/skill-runner.js";
import {
  cleanPlaceholderRoleName,
  countPromptDialogueGlosses,
  ensureCleanFeedVisualGuard,
  extractOpeningInstant,
  ideateFromManualBrief,
  normalizeRoleType,
  sanitizeImagePromptText,
  saveBlueprintAndGroups,
  stripOnscreenSubtitleDirectives,
  stripPromptDialogueGlosses,
} from "../workers/creative-planner.js";
import Database from "better-sqlite3";

function findFfmpeg(): string {
  const bundled = path.join(getRepoRoot(), "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
  return fs.existsSync(bundled) ? bundled : "ffmpeg";
}

describe("OpenTake Studio Sidecar", () => {
  let tmpRoot: string;
  let db: StudioDb;
  let app: ReturnType<typeof buildServer>;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "opentake_studio_test_"));
    db = initDatabase(path.join(tmpRoot, "test.db"));
    app = buildServer(db);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("parses both golden examples from skill prompt-template.md", () => {
    const tplPath = path.join(
      getRepoRoot(),
      "skills",
      "script-to-seedance-25-multi",
      "references",
      "prompt-template.md",
    );
    const raw = fs.readFileSync(tplPath, "utf-8");
    const parsed = parseDraftMarkdown(raw, 30);
    expect(parsed.groups.length).toBe(2);
    expect(parsed.groups[0].gid).toBe("G1");
    expect(parsed.groups[0].seconds).toBe(19);
    expect(parsed.groups[0].aspect).toBe("9:16");
    expect(parsed.groups[0].bindings.map((b) => b.tag)).toEqual([
      "@索菲",
      "@乔治",
      "@亚瑟",
      "@简陋木屋室内",
    ]);
    expect(parsed.groups[0].shots.length).toBe(6);
    expect(parsed.groups[1].gid).toBe("G2");
    expect(parsed.groups[1].seconds).toBe(16);
    expect(parsed.groups[1].shots.length).toBe(5);
  });

  it("splits EPISODE headings and scans bilingual short-drama scripts", () => {
    const sample = `\uFEFFEPISODE 1
1-1  夜 外 雅加达城市街道·大型商场门口
人物：梅拉蒂、阿尔坎、拉特娜奶奶、保镖若干、相亲者若干
梅拉蒂 / MELATI
（惊叹）
哇！这就是雅加达啊！
相亲家长 / BAPAK PESERTA
（大喊）
来来看看我闺女！

EPISODE 2
2-1 日 内 豪宅客厅
苏米 / SUMI
你好！`;

    const split = previewSplitScript(sample);
    expect(split.map((s) => s.episode_id)).toEqual(["EP01", "EP02"]);

    const nasDir = path.join(tmpRoot, "nas_bilingual");
    createProject(db, {
      project_code: "BI01",
      project_name: "双语剧本测试",
      nas_root_path: nasDir,
      total_episodes: 2,
    });
    commitSplitScripts(db, "BI01", split);
    const scan = scanEpisodeAssets(db, "BI01_EP01");
    expect(scan.detectedNames).toContain("雅加达城市街道·大型商场门口");
    expect(scan.detectedNames).toContain("梅拉蒂");
    expect(scan.detectedNames).toContain("阿尔坎");
    expect(scan.detectedNames).toContain("拉特娜奶奶");
    expect(scan.detectedNames).toContain("相亲家长");
    expect(scan.detectedNames).not.toContain("保镖若干");
    expect(scan.detectedNames).not.toContain("相亲者若干");
  });

  it("links external episode/category asset directories zero-copy without duplicate MISSING cards", () => {
    const nasDir = path.join(tmpRoot, "nas_link");
    const extDir = path.join(tmpRoot, "ext_assets");
    fs.mkdirSync(path.join(extDir, "第01集", "人物"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "第01集", "场景"), { recursive: true });
    fs.mkdirSync(path.join(extDir, "第01集", "道具"), { recursive: true });

    const pngBuf = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const charPath = path.join(extDir, "第01集", "人物", "梅拉蒂-宴会服务员短裙制服.png");
    const scenePath = path.join(extDir, "第01集", "场景", "雅加达城市街道·大型商场门口.png");
    const propPath = path.join(extDir, "第01集", "道具", "梅拉蒂的编织袋.png");
    fs.writeFileSync(charPath, pngBuf);
    fs.writeFileSync(scenePath, pngBuf);
    fs.writeFileSync(propPath, pngBuf);

    createProject(db, {
      project_code: "LK01",
      project_name: "外部链接测试",
      nas_root_path: nasDir,
      total_episodes: 1,
    });
    const split = previewSplitScript(
      `EPISODE 1\n1-1 夜 外 雅加达城市街道·大型商场门口\n人物：梅拉蒂\n梅拉蒂 / MELATI\n你好！`,
    );
    commitSplitScripts(db, "LK01", split);

    const beforeScan = scanEpisodeAssets(db, "LK01_EP01");
    expect(beforeScan.missingCount).toBe(2);

    const linked = linkExternalAssetsDir(db, "LK01", extDir);
    expect(linked.linkedGlobalCount).toBe(3);
    expect(linked.linkedEpisodeCount).toBe(3);
    expect(linked.episodesTouched).toEqual(["EP01"]);

    const epRes = scanEpisodeAssets(db, "LK01_EP01");
    expect(epRes.missingCount).toBe(0);
    const linkedChar = epRes.assets.find((a) => a.tag_name === "@梅拉蒂-宴会服务员短裙制服");
    const linkedScene = epRes.assets.find((a) => a.tag_name === "@雅加达城市街道·大型商场门口");
    expect(linkedChar?.rel_path).toBe(path.resolve(charPath));
    expect(linkedChar?.script_alias).toBe("梅拉蒂");
    expect(linkedScene?.rel_path).toBe(path.resolve(scenePath));
    expect(linkedScene?.script_alias).toBe("雅加达城市街道·大型商场门口");
  });

  it("batch-locks ready episodes while resolving MISSING assets from global library and skipping truly missing ones", () => {
    const nasDir = path.join(tmpRoot, "nas_lock_all");
    createProject(db, {
      project_code: "LA01",
      project_name: "批量锁定测试",
      nas_root_path: nasDir,
      total_episodes: 2,
    });
    const split = previewSplitScript(
      `EPISODE 1\n1-1 夜 外 办公室\n梅拉蒂 / MELATI\n你好！\n里奥 / LEO\n你好！\n\nEPISODE 2\n2-1 日 内 别墅\n神秘人 / MYSTERY\n谁？`,
    );
    commitSplitScripts(db, "LA01", split);

    // Pre-scan creates MISSING cards for both EP01 and EP02
    expect(scanEpisodeAssets(db, "LA01_EP01").missingCount).toBe(3);
    expect(scanEpisodeAssets(db, "LA01_EP02").missingCount).toBe(2);

    const pngBuf = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    registerAssetFile(db, { project_code: "LA01", category: "character", filename: "梅拉蒂.png", base64Data: pngBuf });
    registerAssetFile(db, { project_code: "LA01", category: "character", filename: "里奥.png", base64Data: pngBuf });
    registerAssetFile(db, { project_code: "LA01", category: "scene", filename: "办公室.png", base64Data: pngBuf });

    const lockRes = lockAllProjectEpisodeAssets(db, "LA01");
    expect(lockRes.total).toBe(2);
    expect(lockRes.locked).toEqual(["EP01"]);
    expect(lockRes.skipped).toEqual([{ episode_id: "EP02", missing: 2 }]);

    const ep1 = db.prepare("SELECT current_gate FROM episodes WHERE ep_uid = 'LA01_EP01'").get() as {
      current_gate: string;
    };
    const ep2 = db.prepare("SELECT current_gate FROM episodes WHERE ep_uid = 'LA01_EP02'").get() as {
      current_gate: string;
    };
    expect(ep1.current_gate).toBe("STAGE_1_ASSETS_LOCKED");
    expect(ep2.current_gate).toBe("STAGE_0_INIT");
  });

  it("ripples subsequent shot timestamps and group header total when retiming one shot", () => {
    const sampleGroup = `【G2｜20秒｜9:16】
【逐镜画面与声音】
镜头1〔0–4秒〕：
表演：开场
镜头2〔4–8秒〕：
表演：中段
镜头3〔8–9.5秒〕：
表演：特写
镜头4〔9.5–12秒〕：
表演：长台词
镜头5〔12–15秒〕：
表演：惊呼
镜头6〔15–20秒〕：
表演：离场`;

    const retimed = retimeGroupPrompt(sampleGroup, [4, 4, 1.5, 5, 3, 5]);
    expect(retimed.totalSeconds).toBe(22.5);
    expect(retimed.promptText).toContain("【G2｜22.5秒｜9:16】");
    expect(retimed.promptText).toContain("镜头4〔9.5–14.5秒〕：");
    expect(retimed.promptText).toContain("镜头5〔14.5–17.5秒〕：");
    expect(retimed.promptText).toContain("镜头6〔17.5–22.5秒〕：");

    const parsed = parseDraftMarkdown(retimed.promptText, 30);
    expect(parsed.groups[0].seconds).toBe(22.5);
    expect(parsed.groups[0].shots.map((s) => [s.start, s.end])).toEqual([
      [0, 4],
      [4, 8],
      [8, 9.5],
      [9.5, 14.5],
      [14.5, 17.5],
      [17.5, 22.5],
    ]);
  });

  it("persists retimed fenced group cleanly via retimeGroupAndRecheck without duplicate blocks", async () => {
    const nasDir = path.join(tmpRoot, "nas_retime_e2e");
    createProject(db, {
      project_code: "RT01",
      project_name: "调时持久化测试",
      nas_root_path: nasDir,
      total_episodes: 1,
    });
    const split = previewSplitScript(`EPISODE 1\n1-1 日 内 办公室\n顾沉 / GUCHEN\n测试。`);
    commitSplitScripts(db, "RT01", split);
    const pngBuf = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    registerAssetFile(db, { project_code: "RT01", category: "character", filename: "顾沉.png", base64Data: pngBuf });
    registerAssetFile(db, { project_code: "RT01", category: "scene", filename: "办公室.png", base64Data: pngBuf });
    scanEpisodeAssets(db, "RT01_EP01");

    const draft = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
日间办公室
【参考绑定】
顾沉｜@顾沉｜男主
办公室｜@办公室｜场景
【本场空间站位】
@顾沉：站立在窗边
【人物声音】
@顾沉｜沉稳男声
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：中景
运镜：固定
表演：@顾沉 说：“测试。”
\`\`\`

\`\`\`text
【G2｜5秒｜9:16】
【画面风格与环境】
日间办公室
【参考绑定】
顾沉｜@顾沉｜男主
办公室｜@办公室｜场景
【本场空间站位】
@顾沉：站在桌前
【人物声音】
@顾沉｜沉稳男声
【逐镜画面与声音】
镜头1〔0–2秒〕：
镜头位置：近景
运镜：推近
表演：@顾沉 点头。
镜头2〔2–5秒〕：
镜头位置：特写
运镜：固定
表演：@顾沉 转身。
\`\`\``;

    ingestDraftMarkdown(db, "RT01_EP01", draft);
    await retimeGroupAndRecheck(db, "RT01_EP01_G2", [3.5, 4]);

    const g1 = db.prepare("SELECT seconds FROM draw_groups WHERE group_uid = 'RT01_EP01_G1'").get() as { seconds: number };
    const g2 = db.prepare("SELECT seconds, shots_json FROM draw_groups WHERE group_uid = 'RT01_EP01_G2'").get() as {
      seconds: number;
      shots_json: string;
    };
    expect(g1.seconds).toBe(6);
    expect(g2.seconds).toBe(7.5);
    const shots2 = JSON.parse(g2.shots_json) as Array<{ start: number; end: number }>;
    expect(shots2.map((s) => [s.start, s.end])).toEqual([
      [0, 3.5],
      [3.5, 7.5],
    ]);

    const savedDraft = fs.readFileSync(
      path.join(nasDir, "RT01_调时持久化测试", "episodes", "EP01", "04_prompts", "第01集_Seedance提示词.md"),
      "utf-8",
    );
    expect(savedDraft.match(/【G2｜/g)?.length).toBe(1);
    expect(savedDraft.match(/```text/g)?.length).toBe(2);
  });

  it("extracts dialogue lines cleanly", () => {
    const lines = extractDialogueLines(`
场1 内 顶楼办公室 夜
场景：顶楼办公室
顾沉（冷笑）：你以为这样就能逃掉？
林晚：我从来没想过逃。
`);
    expect(lines).toEqual([
      { speaker: "顾沉", text: "你以为这样就能逃掉？" },
      { speaker: "林晚", text: "我从来没想过逃。" },
    ]);
  });

  it("discovers available local LLM providers", async () => {
    const snap = await discoverLlmProviders();
    expect(snap.providers.length).toBeGreaterThan(0);
    expect(snap.providers.some((p) => p.id === "codex")).toBe(true);
  });

  it("propagates DIRTY only to affected groups when an asset image changes", () => {
    const nasDir = path.join(tmpRoot, "nas_dag");
    createProject(db, {
      project_code: "DAG1",
      project_name: "指纹测试",
      nas_root_path: nasDir,
      total_episodes: 1,
    });

    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const png2 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );

    const a1 = registerAssetFile(db, {
      project_code: "DAG1",
      category: "character",
      filename: "顾沉.png",
      base64Data: png1.toString("base64"),
    });
    const a2 = registerAssetFile(db, {
      project_code: "DAG1",
      category: "character",
      filename: "林晚.png",
      base64Data: png2.toString("base64"),
    });

    const draft = `
\`\`\`text
【G1｜10秒｜9:16】
【画面风格与环境】
日间室内
【参考绑定】
顾沉｜@顾沉｜男主
【本场空间站位】
@顾沉：站立
【人物声音】
@顾沉｜沉稳
【逐镜画面与声音】
镜头1〔0–10秒〕：
镜头位置：中景
运镜：固定
表演：@顾沉 说：“测试台词一。”
\`\`\`

\`\`\`text
【G2｜10秒｜9:16】
【画面风格与环境】
日间室内
【参考绑定】
林晚｜@林晚｜女主
【本场空间站位】
@林晚：站立
【人物声音】
@林晚｜清亮
【逐镜画面与声音】
镜头1〔0–10秒〕：
镜头位置：中景
运镜：固定
表演：@林晚 说：“测试台词二。”
\`\`\`
`;
    ingestDraftMarkdown(db, "DAG1_EP01", draft);

    // Simulate both groups already drawn and SYNCED
    const g1 = db.prepare("SELECT * FROM draw_groups WHERE group_uid = 'DAG1_EP01_G1'").get() as {
      prompt_text: string;
      model: string;
      resolution: string;
      seconds: number;
    };
    const g2 = db.prepare("SELECT * FROM draw_groups WHERE group_uid = 'DAG1_EP01_G2'").get() as {
      prompt_text: string;
      model: string;
      resolution: string;
      seconds: number;
    };
    db.prepare("UPDATE draw_groups SET h_draw_recorded = ?, status = 'SYNCED' WHERE group_uid = 'DAG1_EP01_G1'").run(
      computeDrawHash(g1, [a1.asset.file_md5]),
    );
    db.prepare("UPDATE draw_groups SET h_draw_recorded = ?, status = 'SYNCED' WHERE group_uid = 'DAG1_EP01_G2'").run(
      computeDrawHash(g2, [a2.asset.file_md5]),
    );

    // Modify ONLY 顾沉.png
    const changedB64 = Buffer.from("modified-png-bytes-for-guchen-12345").toString("base64");
    registerAssetFile(db, {
      project_code: "DAG1",
      category: "character",
      filename: "顾沉.png",
      base64Data: changedB64,
    });

    const dirtyRes = recomputeEpisodeDirtyState(db, "DAG1_EP01");
    expect(dirtyRes.dirtyGroups).toContain("DAG1_EP01_G1");
    expect(dirtyRes.dirtyGroups).not.toContain("DAG1_EP01_G2");

    const row1 = db.prepare("SELECT status FROM draw_groups WHERE group_uid = 'DAG1_EP01_G1'").get() as {
      status: string;
    };
    const row2 = db.prepare("SELECT status FROM draw_groups WHERE group_uid = 'DAG1_EP01_G2'").get() as {
      status: string;
    };
    expect(row1.status).toBe("DIRTY");
    expect(row2.status).toBe("SYNCED");
  });

  it("executes full API workflow: project -> script -> assets -> draft -> timeline -> fcpxml/xmeml & tail-patch", async () => {
    const nasDir = path.join(tmpRoot, "nas_e2e");

    // 1. Create project
    const pRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "FS26",
        project_name: "测试短剧",
        nas_root_path: nasDir,
        fps: 25,
        default_capacity: 30,
      },
    });
    expect(pRes.statusCode).toBe(200);

    // 2. Split script
    const sRes = await app.inject({
      method: "POST",
      url: "/api/projects/FS26/scripts/split",
      payload: {
        commit: true,
        text: `第1集\n场景：顶楼办公室\n顾沉：合同签好了吗？\n\n第2集\n场景：顶楼办公室\n顾沉：明天一早发公告。`,
      },
    });
    expect(sRes.statusCode).toBe(200);
    expect(sRes.json().episodes.length).toBe(2);

    // 3. Register global assets
    const dummyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    await app.inject({
      method: "POST",
      url: "/api/projects/FS26/assets",
      payload: { category: "character", filename: "顾沉.png", base64Data: dummyPng },
    });
    await app.inject({
      method: "POST",
      url: "/api/projects/FS26/assets",
      payload: { category: "scene", filename: "顶楼办公室.png", base64Data: dummyPng },
    });

    // 4. Scan episode assets & lock whitelist
    const scanRes = await app.inject({ method: "POST", url: "/api/episodes/FS26_EP01/assets/scan" });
    expect(scanRes.statusCode).toBe(200);
    expect(scanRes.json().missingCount).toBe(0);

    const lockAssetsRes = await app.inject({ method: "POST", url: "/api/episodes/FS26_EP01/assets/lock" });
    expect(lockAssetsRes.statusCode).toBe(200);

    // 5. Parse draft & lock prompts
    const draftText = `\`\`\`text
【G1｜8秒｜9:16】
【画面风格与环境】
夜间办公室冷光
【参考绑定】
顾沉｜@顾沉｜主角
顶楼办公室｜@顶楼办公室｜场景
【本场空间站位】
@顾沉：站在窗前
【人物声音】
@顾沉｜低沉男声
【逐镜画面与声音】
镜头1〔0–8秒〕：
镜头位置：中近景
运镜：缓推
表演：@顾沉 说：“合同签好了吗？”
\`\`\``;
    const parseRes = await app.inject({
      method: "POST",
      url: "/api/episodes/FS26_EP01/prompts/parse",
      payload: { draft_text: draftText },
    });
    expect(parseRes.statusCode).toBe(200);
    expect(parseRes.json().groupsCount).toBe(1);

    const lockAllRes = await app.inject({ method: "POST", url: "/api/episodes/FS26_EP01/prompts/lock-all" });
    expect(lockAllRes.statusCode).toBe(200);

    // 6. Synthesize 2 real tiny MP4 takes via ffmpeg to simulate Dreamina download
    const takesDir = path.join(nasDir, "FS26_测试短剧", "episodes", "EP01", "05_takes");
    fs.mkdirSync(takesDir, { recursive: true });
    const mp4_1 = path.join(takesDir, "FS26_EP01_G1_take1.mp4");
    const mp4_2 = path.join(takesDir, "FS26_EP01_G1_take2.mp4");
    const ff = findFfmpeg();
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=360x640:d=8:r=25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      mp4_1,
    ]);
    fs.copyFileSync(mp4_1, mp4_2);

    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('FS26_EP01_G1_take1', 'FS26_EP01_G1', 1, '05_takes/FS26_EP01_G1_take1.mp4', 8.0, 'MAIN_V1', 'COMPLETED'),
              ('FS26_EP01_G1_take2', 'FS26_EP01_G1', 2, '05_takes/FS26_EP01_G1_take2.mp4', 8.0, 'STANDBY_TRACK', 'COMPLETED')`,
    ).run();

    // 7. Build OpenTake timeline & export both FCPXML + XMEML
    const tlRes = await app.inject({ method: "POST", url: "/api/episodes/FS26_EP01/timeline/build" });
    expect(tlRes.statusCode).toBe(200);
    const tlJson = tlRes.json();
    expect(path.basename(tlJson.bundlePath)).toBe("第01集_粗剪工程.opentake");
    expect(fs.existsSync(path.join(tlJson.bundlePath, "project.json"))).toBe(true);
    expect(fs.existsSync(path.join(tlJson.bundlePath, "media.json"))).toBe(true);

    const fcpRes = await app.inject({
      method: "POST",
      url: "/api/episodes/FS26_EP01/timeline/export",
      payload: { format: "fcpxml" },
    });
    expect(fcpRes.statusCode).toBe(200);
    expect(path.basename(fcpRes.json().outputPath)).toBe("第01集_粗剪时间线.fcpxml");
    expect(fs.readFileSync(fcpRes.json().outputPath, "utf-8")).toContain("<fcpxml");

    const xmlRes = await app.inject({
      method: "POST",
      url: "/api/episodes/FS26_EP01/timeline/export",
      payload: { format: "xmeml" },
    });
    expect(xmlRes.statusCode).toBe(200);
    expect(path.basename(xmlRes.json().outputPath)).toBe("第01集_粗剪时间线.xml");
    expect(fs.readFileSync(xmlRes.json().outputPath, "utf-8")).toContain("<xmeml");

    // 8. Test tail-patch (保头补尾)
    const patchRes = await app.inject({
      method: "POST",
      url: "/api/timeline/tail-patch",
      payload: {
        epUid: "FS26_EP01",
        mediaPath: mp4_1,
        splitTimeSec: 4.5,
        note: "4.5秒后动作崩了",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patchJson = patchRes.json();
    expect(patchJson.patchGroup.gid).toBe("G1p1");
    expect(fs.existsSync(patchJson.anchorPath)).toBe(true);
  }, 60_000);

  it("computes 10-episode shared canvas batch naming without zero padding", () => {
    expect(getCanvasBatchMeta("我的爱人", 1)).toEqual({
      batchStart: 1,
      batchEnd: 10,
      batchLabel: "EP1-10",
      canvasName: "我的爱人EP1-10",
    });
    expect(getCanvasBatchMeta("我的爱人", 10)).toEqual({
      batchStart: 1,
      batchEnd: 10,
      batchLabel: "EP1-10",
      canvasName: "我的爱人EP1-10",
    });
    expect(getCanvasBatchMeta("我的爱人", 11)).toEqual({
      batchStart: 11,
      batchEnd: 20,
      batchLabel: "EP11-20",
      canvasName: "我的爱人EP11-20",
    });
    expect(getCanvasBatchMeta("  我的爱人 ", 60)).toEqual({
      batchStart: 51,
      batchEnd: 60,
      batchLabel: "EP51-60",
      canvasName: "我的爱人EP51-60",
    });
  });

  it("compiles @tag prompt references into {{node:id}} longest-tag-first without prefix clobbering", () => {
    const tagToNode = new Map<string, string>([
      ["@梅拉蒂", "node_melati_casual"],
      ["@梅拉蒂-宴会服务员短裙制服", "node_melati_waitress"],
      ["@顾沉", "node_guchen"],
    ]);
    const input =
      "中景：@梅拉蒂-宴会服务员短裙制服 端着托盘走过，一旁的 @梅拉蒂 回头与 @顾沉 对视。";
    const compiled = compilePromptWithNodeRefs(input, tagToNode);
    expect(compiled).toBe(
      "中景：{{node:node_melati_waitress}} 端着托盘走过，一旁的 {{node:node_melati_casual}} 回头与 {{node:node_guchen}} 对视。",
    );
    expect(compiled).not.toContain("@");
  });

  it("enriches GET /api/projects/:code episodes with storyboard & prompt readiness and exposes batch status route", async () => {
    const nasDir = path.join(tmpRoot, "nas_batch_meta");
    createProject(db, {
      project_code: "BM01",
      project_name: "批产状态测试",
      nas_root_path: nasDir,
      total_episodes: 2,
    });
    const split = previewSplitScript("EPISODE 1\n1-1 日 内 房间\n甲：你好。\nEPISODE 2\n2-1 日 内 房间\n乙：你好。");
    commitSplitScripts(db, "BM01", split);

    // Write valid storyboard (>= 50 chars) for EP01 only
    const projRow = db.prepare("SELECT * FROM projects WHERE project_code = 'BM01'").get() as {
      project_code: string;
      project_name: string;
      nas_root_path: string;
    };
    const ep1SbDir = path.join(
      nasDir,
      `${projRow.project_code}_${projRow.project_name}`,
      "episodes",
      "EP01",
      "03_storyboard",
    );
    fs.mkdirSync(ep1SbDir, { recursive: true });
    const longSb = "# 第1集 电影级分镜脚本\n" + "镜头详情内容补足长度以便达到有效分镜阈值。".repeat(3);
    fs.writeFileSync(path.join(ep1SbDir, "EP01_storyboard.md"), longSb, "utf-8");

    // Register asset & ingest valid non-blocked prompt group for EP01
    const pngB64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    registerAssetFile(db, { project_code: "BM01", episode_id: "EP01", category: "character", filename: "甲.png", base64Data: pngB64 });

    ingestDraftMarkdown(
      db,
      "BM01_EP01",
      "```text\n【G1｜8秒｜9:16】\n【画面风格与环境】\n日间室内。\n【参考绑定】\n甲｜@甲｜主角\n【本场空间站位】\n场景参照：正前方；@甲 站在窗前。\n【人物声音】\n@甲｜青年女声\n【逐镜画面与声音】\n镜头1〔0–8秒〕：\n镜头位置：中景\n运镜：固定\n表演：@甲 微笑说：“你好。”\n```",
    );

    const projRes = await app.inject({ method: "GET", url: "/api/projects/BM01" });
    expect(projRes.statusCode).toBe(200);
    const body = projRes.json() as {
      episodes: Array<{
        episode_id: string;
        has_storyboard: boolean;
        storyboard_chars: number;
        groups_count: number;
        blocked_groups_count: number;
      }>;
    };
    const ep1 = body.episodes.find((e) => e.episode_id === "EP01");
    const ep2 = body.episodes.find((e) => e.episode_id === "EP02");
    expect(ep1?.has_storyboard).toBe(true);
    expect(ep1?.storyboard_chars).toBeGreaterThanOrEqual(50);
    expect(ep1?.groups_count).toBe(1);
    expect(ep1?.blocked_groups_count).toBe(0);
    expect(ep2?.has_storyboard).toBe(false);
    expect(ep2?.groups_count).toBe(0);

    const statusRes = await app.inject({ method: "GET", url: "/api/projects/BM01/batch/status" });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toEqual({ active: null, latest: null, recent: [] });
  });

  it("runs pipeline mode strictly Stage 1 (all episodes) before Stage 2 and honors skipExisting", async () => {
    const nasDir = path.join(tmpRoot, "nas_batch_pipe");
    createProject(db, {
      project_code: "BP01",
      project_name: "两阶段流水线",
      nas_root_path: nasDir,
      total_episodes: 3,
    });
    const split = previewSplitScript(
      "EPISODE 1\n1-1 日 内\n甲：一\nEPISODE 2\n2-1 日 内\n甲：二\nEPISODE 3\n3-1 日 内\n甲：三",
    );
    commitSplitScripts(db, "BP01", split);

    // Pre-populate EP01 storyboard (>= 50 chars) so skipExisting skips EP01 Stage 1
    const ep1SbDir = path.join(nasDir, "BP01_两阶段流水线", "episodes", "EP01", "03_storyboard");
    fs.mkdirSync(ep1SbDir, { recursive: true });
    fs.writeFileSync(
      path.join(ep1SbDir, "EP01_storyboard.md"),
      "# EP01 已存在分镜\n" + "测试已有分镜跳过逻辑。".repeat(5),
      "utf-8",
    );

    const callTrace: string[] = [];
    const { done } = startBatchRun(
      db,
      { projectCode: "BP01", mode: "pipeline", concurrency: 2, skipExisting: true },
      {
        generateStoryboard: async (_db, opts) => {
          callTrace.push(`SB:${opts.epUid}`);
          await new Promise((r) => setTimeout(r, 10));
          return {
            usedProviderId: "mock",
            storyboardPath: "",
            storyboardText: "# Generated\n" + "内容".repeat(40),
          };
        },
        generatePrompts: async (_db, opts) => {
          callTrace.push(`PR:${opts.epUid}`);
          await new Promise((r) => setTimeout(r, 10));
          return {
            usedProviderId: "mock",
            draftPath: "",
            check: { errors: [], warnings: [], groups: [] },
            groupsCount: 2,
            signals: [],
          };
        },
      },
    );

    const finalState = await done;
    expect(finalState.status).toBe("COMPLETED");
    expect(finalState.completed_units).toBe(6);
    expect(finalState.items.find((i) => i.episode_id === "EP01")?.storyboard_status).toBe("SKIPPED");
    expect(finalState.items.find((i) => i.episode_id === "EP02")?.storyboard_status).toBe("DONE");
    expect(finalState.items.find((i) => i.episode_id === "EP03")?.storyboard_status).toBe("DONE");

    const lastSbIdx = Math.max(...callTrace.map((c, idx) => (c.startsWith("SB:") ? idx : -1)));
    const firstPrIdx = callTrace.findIndex((c) => c.startsWith("PR:"));
    expect(firstPrIdx).toBeGreaterThan(lastSbIdx);
  });

  it("cancels queued batch episodes cleanly via cancelBatchRun", async () => {
    const nasDir = path.join(tmpRoot, "nas_batch_cancel");
    createProject(db, {
      project_code: "BC01",
      project_name: "取消批量测试",
      nas_root_path: nasDir,
      total_episodes: 3,
    });
    const split = previewSplitScript(
      "EPISODE 1\n1-1 日 内\n甲：一\nEPISODE 2\n2-1 日 内\n甲：二\nEPISODE 3\n3-1 日 内\n甲：三",
    );
    commitSplitScripts(db, "BC01", split);

    const { state, done } = startBatchRun(
      db,
      { projectCode: "BC01", mode: "storyboards", concurrency: 1, skipExisting: false },
      {
        generateStoryboard: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return {
            usedProviderId: "mock",
            storyboardPath: "",
            storyboardText: "# Generated\n" + "内容".repeat(40),
          };
        },
      },
    );

    // Wait briefly so EP01 starts, then cancel
    await new Promise((r) => setTimeout(r, 15));
    const cancelled = cancelBatchRun(state.batch_id);
    expect(cancelled.cancel_requested).toBe(true);

    const finished = await done;
    expect(finished.status).toBe("CANCELLED");
    expect(finished.items.some((i) => i.storyboard_status === "CANCELLED")).toBe(true);
  });

  it("attributes [MISSING_ASSET: X] only to the affected group instead of blocking clean groups", () => {
    const draft = `\`\`\`text
【G1｜8秒｜9:16】
【画面风格与环境】
写实都市质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
@梅拉蒂 站在窗前
【人物声音】
@梅拉蒂｜青年女性，清晰自然
【逐镜画面与声音】
镜头1〔0–8秒〕：
镜头位置：@梅拉蒂 单人中景
运镜：缓推
表演：@梅拉蒂 微笑点头。
\`\`\`

\`\`\`text
【G2｜8秒｜9:16】
【画面风格与环境】
写实都市质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
@梅拉蒂 与比马（[MISSING_ASSET: 比马]）站在门口
【人物声音】
@梅拉蒂｜青年女性，清晰自然
【逐镜画面与声音】
镜头1〔0–8秒〕：
镜头位置：@梅拉蒂 与比马（[MISSING_ASSET: 比马]）双人中景
运镜：固定
表演：@梅拉蒂 转头看向比马。
\`\`\``;

    const nasDir = path.join(tmpRoot, "nas_scoped_missing");
    createProject(db, {
      project_code: "SM01",
      project_name: "缺失资产分组归因",
      nas_root_path: nasDir,
      total_episodes: 1,
    });
    commitSplitScripts(db, "SM01", previewSplitScript("EPISODE 1\n1-1 日 内\n梅拉蒂：你好"));

    const parsed = parseDraftMarkdown(draft, 30);
    expect(parsed.signals.filter((s) => s.group === "G1")).toHaveLength(0);
    expect(parsed.signals.filter((s) => s.group === "G2")).toHaveLength(1);
    expect(parsed.signals.find((s) => s.group === "G2")?.msg).toContain("共 2 处");

    ingestDraftMarkdown(db, "SM01_EP01", draft);
    const g1 = db
      .prepare("SELECT status, dirty_reason FROM draw_groups WHERE group_uid = 'SM01_EP01_G1'")
      .get() as { status: string; dirty_reason: string | null };
    const g2 = db
      .prepare("SELECT status, dirty_reason FROM draw_groups WHERE group_uid = 'SM01_EP01_G2'")
      .get() as { status: string; dirty_reason: string | null };

    expect(g1.status).toBe("LOCKED");
    expect(g1.dirty_reason).toBeNull();
    expect(g2.status).toBe("BLOCKED");
    expect(g2.dirty_reason).toContain("[MISSING_ASSET: 比马]");
  });

  it("transforms real Chinese/English punctuation forms in applyMissingAssetFixToDraft", () => {
    const sample = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
写实室内
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
阿尔坎（[MISSING_ASSET: 阿尔坎]）站在门前，紧随比马（[MISSING_ASSET: 比马]，青年军官）与背影（阿尔坎，[MISSING_ASSET: 阿尔坎]），另有 [MISSING_ASSET: 阿尔坎] 出现。
【人物声音】
阿尔坎（[MISSING_ASSET: 阿尔坎]）｜低沉男声
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：前景（总裁阿尔坎，[MISSING_ASSET: 阿尔坎]，不露正脸）
运镜：固定
表演：@梅拉蒂 抬头看阿尔坎（[MISSING_ASSET: 阿尔坎]）。
\`\`\``;

    const mapped = applyMissingAssetFixToDraft(sample, "阿尔坎", {
      action: "map_asset",
      tag: "@阿尔坎",
      bindingLine: "阿尔坎｜@阿尔坎｜总裁人物参考",
      ensureBinding: true,
    });
    expect(mapped.replacements).toBe(6);
    expect(mapped.addedBindingGids).toEqual(["G1"]);
    expect(mapped.text).toContain("阿尔坎｜@阿尔坎｜总裁人物参考");
    expect(mapped.text).not.toContain("[MISSING_ASSET: 阿尔坎]");
    expect(mapped.text).toContain("@阿尔坎 站在门前");
    expect(mapped.text).toContain("（@阿尔坎）");
    expect(mapped.text).toContain("（总裁@阿尔坎，不露正脸）");

    const stripped = applyMissingAssetFixToDraft(sample, "比马", {
      action: "strip_tag",
    });
    expect(stripped.replacements).toBe(1);
    expect(stripped.text).toContain("紧随比马（青年军官）");
    expect(stripped.text).not.toContain("[MISSING_ASSET: 比马]");

    const custom = applyMissingAssetFixToDraft(sample, "比马", {
      action: "replace_text",
      replacementText: "神秘人",
    });
    expect(custom.replacements).toBe(1);
    expect(custom.text).toContain("紧随比马（神秘人，青年军官）");
  });

  it("supports end-to-end project issues report, batch fixes, dry-run replace, recheck, and group re-validation", async () => {
    const nasDir = path.join(tmpRoot, "nas_issues_e2e");
    createProject(db, {
      project_code: "IB01",
      project_name: "批改中心端到端",
      nas_root_path: nasDir,
      total_episodes: 2,
    });
    commitSplitScripts(
      db,
      "IB01",
      previewSplitScript(
        "EPISODE 1\n1-1 日 内\n人物：梅拉蒂、阿尔坎\n梅拉蒂：好的\nEPISODE 2\n2-1 日 内\n人物：梅拉蒂、阿尔坎\n梅拉蒂：明白",
      ),
    );

    const pngB64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");

    const melatiAsset = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/assets",
      payload: { category: "character", tag_name: "@梅拉蒂", script_alias: "梅拉蒂", filename: "梅拉蒂.png", base64Data: pngB64 },
    });
    expect(melatiAsset.statusCode).toBe(200);
    const melatiUid = melatiAsset.json().asset.asset_uid as string;
    await app.inject({
      method: "POST",
      url: "/api/episodes/IB01_EP01/assets/map",
      payload: { global_asset_uid: melatiUid, script_alias: "梅拉蒂" },
    });
    await app.inject({
      method: "POST",
      url: "/api/episodes/IB01_EP02/assets/map",
      payload: { global_asset_uid: melatiUid, script_alias: "梅拉蒂" },
    });

    const arkanAsset = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/assets",
      payload: { category: "character", tag_name: "@阿尔坎", script_alias: "阿尔坎", filename: "阿尔坎.png", base64Data: pngB64 },
    });
    expect(arkanAsset.statusCode).toBe(200);
    const arkanUid = arkanAsset.json().asset.asset_uid as string;

    const ep1Draft = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
写实现代室内质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
@梅拉蒂 面对阿尔坎（[MISSING_ASSET: 阿尔坎]）站在桌前
【人物声音】
@梅拉蒂｜青年女性，清晰自然
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：@梅拉蒂 与阿尔坎（[MISSING_ASSET: 阿尔坎]）平视中景
运镜：固定
表演：@梅拉蒂（画内，对阿尔坎）：“好的”
\`\`\``;

    const ep2Draft = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
写实现代室内质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
@梅拉蒂 看向阿尔坎（[MISSING_ASSET: 阿尔坎]）
【人物声音】
@梅拉蒂｜青年女性，清晰自然
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：@梅拉蒂 单人近景
运镜：缓推
表演：@梅拉蒂（画内，对 @阿尔坎）：“明白”
\`\`\``;

    // Seed EP01 and EP02 drafts with check
    await app.inject({
      method: "POST",
      url: "/api/episodes/IB01_EP01/prompts/parse",
      payload: { draft_text: ep1Draft, run_check: true },
    });
    await app.inject({
      method: "POST",
      url: "/api/episodes/IB01_EP02/prompts/parse",
      payload: { draft_text: ep2Draft, run_check: true },
    });

    // 1. Project issues report detects both missing asset (across EP01 & EP02) and unbound @阿尔坎 (in EP02)
    const issuesRes1 = await app.inject({ method: "GET", url: "/api/projects/IB01/issues" });
    expect(issuesRes1.statusCode).toBe(200);
    const issues1 = issuesRes1.json();
    expect(issues1.summary.total_episodes_with_issues).toBe(2);
    expect(issues1.missing_asset_targets[0].target).toBe("阿尔坎");
    expect(issues1.missing_asset_targets[0].occurrence_count).toBe(3);
    expect(issues1.missing_asset_targets[0].suggested_global_assets[0].asset_uid).toBe(arkanUid);
    expect(issues1.unbound_tag_targets.some((u: { tag: string }) => u.tag === "@阿尔坎")).toBe(true);

    // 2. Batch fix missing asset -> maps to @阿尔坎, binds to episodes, adds 【参考绑定】, rechecks!
    const fixMissingRes = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/batch/fix-missing-asset",
      payload: {
        target: "阿尔坎",
        action: "map_asset",
        target_asset_uid: arkanUid,
        ensure_binding: true,
        run_check: true,
      },
    });
    expect(fixMissingRes.statusCode).toBe(200);
    const fixMissingJson = fixMissingRes.json();
    expect(fixMissingJson.updated_episodes).toBe(2);
    expect(fixMissingJson.total_replacements).toBe(3);
    expect(
      fixMissingJson.results.map((r: { episode_id: string; after_blocked: number; remaining_errors: string[] }) => ({
        ep: r.episode_id,
        after: r.after_blocked,
        errs: r.remaining_errors,
      })),
    ).toEqual([
      { ep: "EP01", after: 0, errs: [] },
      { ep: "EP02", after: 0, errs: [] },
    ]);

    // 3. Verify dry-run replace leaves files untouched, then execute real replace + recheck
    const ep1DraftPath = path.join(nasDir, "IB01_批改中心端到端", "episodes", "EP01", "04_prompts", "第01集_Seedance提示词.md");
    const beforeReplaceText = fs.readFileSync(ep1DraftPath, "utf-8");

    const dryReplaceRes = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/batch/replace-text",
      payload: {
        find: "写实现代室内质感",
        replace: "写实温暖日光室内质感",
        scope: "prompts",
        dry_run: true,
      },
    });
    expect(dryReplaceRes.statusCode).toBe(200);
    expect(dryReplaceRes.json().total_matches).toBe(2);
    expect(fs.readFileSync(ep1DraftPath, "utf-8")).toBe(beforeReplaceText);

    const execReplaceRes = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/batch/replace-text",
      payload: {
        find: "写实现代室内质感",
        replace: "写实温暖日光室内质感",
        scope: "prompts",
        dry_run: false,
        run_check: true,
      },
    });
    expect(execReplaceRes.statusCode).toBe(200);
    expect(execReplaceRes.json().matched_episodes).toBe(2);
    expect(fs.readFileSync(ep1DraftPath, "utf-8")).toContain("写实温暖日光室内质感");

    // 4. Introduce an unbound tag in EP01 via PATCH /api/groups/:groupUid and verify it blocks & persists
    const patchBad = await app.inject({
      method: "PATCH",
      url: "/api/groups/IB01_EP01_G1",
      payload: {
        prompt_text: fs
          .readFileSync(ep1DraftPath, "utf-8")
          .replace("对阿尔坎", "对 @不存在的神秘人"),
      },
    });
    expect(patchBad.statusCode).toBe(200);
    expect(patchBad.json().status).toBe("BLOCKED");

    // 5. Fix unbound tag via batch/fix-unbound-tag (strip_at) and verify recheck clears BLOCKED
    const fixUnboundRes = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/batch/fix-unbound-tag",
      payload: {
        tag: "@不存在的神秘人",
        action: "strip_at",
        run_check: true,
      },
    });
    expect(fixUnboundRes.statusCode).toBe(200);
    expect(fixUnboundRes.json().updated_episodes).toBe(1);
    expect(fixUnboundRes.json().results[0].after_blocked).toBe(0);

    // 6. Batch recheck endpoint succeeds and leaves 0 blocked across project
    const recheckRes = await app.inject({
      method: "POST",
      url: "/api/projects/IB01/batch/recheck",
      payload: {},
    });
    expect(recheckRes.statusCode).toBe(200);
    expect(recheckRes.json().checked_episodes).toBe(2);
    expect(recheckRes.json().after_total_blocked).toBe(0);
  }, 30_000);

  it("ignores director notes and bilingual speaker-block colons in extractDialogueLines", () => {
    expect(
      extractDialogueLines(`
注：女主第一次称他"Mas"
甲：你好啊。
`),
    ).toEqual([{ speaker: "甲", text: "你好啊。" }]);

    expect(
      extractDialogueLines(`EPISODE 37
37-1 日 内 办公室
梅拉蒂 / MELATI
（关切）
你好吗？
Apa kabar?
阿尔坎 / ARKAN
（命令）
通知：立刻执行。
Umumkan: area itu ubah jadi ruang bermain.`),
    ).toEqual([]);
  });

  it("auto-fixes exact-match missing assets and unbound tags in one click via POST /batch/auto-fix", async () => {
    const nasDir = path.join(tmpRoot, "nas_autofix_e2e");
    createProject(db, {
      project_code: "AF01",
      project_name: "一键智能批修复",
      nas_root_path: nasDir,
      total_episodes: 1,
    });
    commitSplitScripts(
      db,
      "AF01",
      previewSplitScript("EPISODE 1\n1-1 日 内\n人物：梅拉蒂、阿尔坎\n梅拉蒂：好的"),
    );

    const pngB64 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");

    const melati = await app.inject({
      method: "POST",
      url: "/api/projects/AF01/assets",
      payload: { category: "character", tag_name: "@梅拉蒂", script_alias: "梅拉蒂", filename: "梅拉蒂.png", base64Data: pngB64 },
    });
    await app.inject({
      method: "POST",
      url: "/api/episodes/AF01_EP01/assets/map",
      payload: { global_asset_uid: melati.json().asset.asset_uid, script_alias: "梅拉蒂" },
    });
    const arkan = await app.inject({
      method: "POST",
      url: "/api/projects/AF01/assets",
      payload: { category: "character", tag_name: "@阿尔坎", script_alias: "阿尔坎", filename: "阿尔坎.png", base64Data: pngB64 },
    });
    const rio = await app.inject({
      method: "POST",
      url: "/api/projects/AF01/assets",
      payload: { category: "character", tag_name: "@里奥", script_alias: "里奥", filename: "里奥.png", base64Data: pngB64 },
    });
    await app.inject({
      method: "POST",
      url: "/api/episodes/AF01_EP01/assets/map",
      payload: { global_asset_uid: rio.json().asset.asset_uid, script_alias: "里奥" },
    });
    expect(arkan.statusCode).toBe(200);

    const draft = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
写实室内质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜主角
【本场空间站位】
@梅拉蒂 面对阿尔坎（[MISSING_ASSET: 阿尔坎]），身后站着 @里奥。
【人物声音】
@梅拉蒂｜青年女性，清晰自然
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：@梅拉蒂 与 @里奥 平视中景
运镜：固定
表演：@梅拉蒂（画内）：“好的”
\`\`\``;

    await app.inject({
      method: "POST",
      url: "/api/episodes/AF01_EP01/prompts/parse",
      payload: { draft_text: draft, run_check: true },
    });

    const beforeIssues = (await app.inject({ method: "GET", url: "/api/projects/AF01/issues" })).json();
    expect(beforeIssues.summary.total_blocked_groups).toBe(1);

    const autoFixRes = await app.inject({
      method: "POST",
      url: "/api/projects/AF01/batch/auto-fix",
    });
    expect(autoFixRes.statusCode).toBe(200);
    const autoJson = autoFixRes.json();
    expect(autoJson.fixed_missing_assets).toEqual([
      { target: "阿尔坎", tag: "@阿尔坎", updated_episodes: 1, replacements: 1 },
    ]);
    expect(autoJson.fixed_unbound_tags).toEqual([
      { tag: "@里奥", updated_episodes: 1, replacements: 1 },
    ]);
    expect(autoJson.before_blocked_groups).toBe(1);
    expect(autoJson.after_blocked_groups).toBe(0);
    expect(autoJson.remaining_issues).toBe(0);
  }, 30_000);

  it("detects transient Dreamina upload/timeout errors for auto-retry and auto-heal", () => {
    expect(
      isTransientDreaminaError({
        exitCode: 1,
        stdout: "",
        stderr: "",
        json: {
          ok: false,
          error: {
            code: 40012,
            message: "The operation outcome could not be confirmed.",
          },
        },
      }),
    ).toBe(true);
    expect(isTransientDreaminaError(null, "dreamina-canvas 超时 (60s): resource upload")).toBe(true);
    expect(isTransientDreaminaError(null, "Image upload allocation: The network request timed out.")).toBe(true);
    expect(isTransientDreaminaError({ exitCode: 1, json: { error: { code: 40001, message: "Invalid parameter" } } })).toBe(
      false,
    );

    expect(
      isTransientUploadOrCanvasError(
        "上传参考图失败 (拉特娜奶奶的包.png): The operation outcome could not be confirmed.",
      ),
    ).toBe(true);
    expect(isTransientUploadOrCanvasError("The network request timed out")).toBe(true);
    expect(isTransientUploadOrCanvasError("参考图 @阿尔坎 未绑定")).toBe(false);
  });

  it("names trailing partial batches by actual episode count and lists project batches", async () => {
    expect(getCanvasBatchMeta("我的爱人", 1, 23)).toEqual({
      batchStart: 1,
      batchEnd: 10,
      batchLabel: "EP1-10",
      canvasName: "我的爱人EP1-10",
    });
    expect(getCanvasBatchMeta("我的爱人", 11, 23)).toEqual({
      batchStart: 11,
      batchEnd: 20,
      batchLabel: "EP11-20",
      canvasName: "我的爱人EP11-20",
    });
    expect(getCanvasBatchMeta("我的爱人", 21, 23)).toEqual({
      batchStart: 21,
      batchEnd: 23,
      batchLabel: "EP21-23",
      canvasName: "我的爱人EP21-23",
    });
    expect(getCanvasBatchMeta("我的爱人", 21, 21)).toEqual({
      batchStart: 21,
      batchEnd: 21,
      batchLabel: "EP21",
      canvasName: "我的爱人EP21",
    });
    expect(getCanvasBatchMeta("我的爱人", 1, 5)).toEqual({
      batchStart: 1,
      batchEnd: 5,
      batchLabel: "EP1-5",
      canvasName: "我的爱人EP1-5",
    });

    const nasDir = path.join(tmpRoot, "nas_pb23");
    createProject(db, {
      project_code: "PB23",
      project_name: "我的爱人",
      nas_root_path: nasDir,
      total_episodes: 23,
    });
    const batches = listProjectCanvasBatches(db, "PB23");
    expect(batches.map((b) => ({ batchLabel: b.batchLabel, canvasName: b.canvasName, count: b.episodeCount }))).toEqual([
      { batchLabel: "EP1-10", canvasName: "我的爱人EP1-10", count: 10 },
      { batchLabel: "EP11-20", canvasName: "我的爱人EP11-20", count: 10 },
      { batchLabel: "EP21-23", canvasName: "我的爱人EP21-23", count: 3 },
    ]);

    const statusRes = await app.inject({
      method: "GET",
      url: "/api/projects/PB23/draw/stage-all-batches/status",
    });
    expect(statusRes.statusCode).toBe(200);
    const statusJson = statusRes.json();
    expect(statusJson.ok).toBe(true);
    expect(statusJson.run).toBeNull();
    expect(statusJson.batches).toHaveLength(3);
    expect(statusJson.batches[2].canvasName).toBe("我的爱人EP21-23");
  });

  it("decides staging image need conditionally and compiles/injects staging prompt refs", () => {
    const categories = new Map<string, string>([
      ["@梅拉蒂", "character"],
      ["@阿尔坎", "character"],
      ["@秘书部", "scene"],
      ["@文件", "prop"],
    ]);

    const multiChar = evaluateStagingImageNeed({
      promptText: "【画面风格与环境】日间办公室\n【本场空间站位】@梅拉蒂 站在左侧。",
      bindings: [
        { name: "梅拉蒂", tag: "@梅拉蒂", duty: "女主", file: "a.png", file_md5: "1", missing: false },
        { name: "阿尔坎", tag: "@阿尔坎", duty: "男主", file: "b.png", file_md5: "2", missing: false },
        { name: "秘书部", tag: "@秘书部", duty: "场景", file: "c.png", file_md5: "3", missing: false },
      ],
      assetCategoriesByTag: categories,
    });
    expect(multiChar).toEqual({ needed: true, reason: "multi_character", characterCount: 2 });

    const singleSimple = evaluateStagingImageNeed({
      promptText: "【画面风格与环境】特写\n【本场空间站位】@梅拉蒂 低头看文件。",
      bindings: [
        { name: "梅拉蒂", tag: "@梅拉蒂", duty: "女主", file: "a.png", file_md5: "1", missing: false },
        { name: "文件", tag: "@文件", duty: "道具", file: "d.png", file_md5: "4", missing: false },
      ],
      assetCategoriesByTag: categories,
    });
    expect(singleSimple).toEqual({ needed: false, reason: "not_needed", characterCount: 1 });

    const singleSpatial = evaluateStagingImageNeed({
      promptText:
        "【画面风格与环境】现代办公区\n【本场空间站位】@梅拉蒂 站在左侧落地窗旁第一排工位桌前低头整理文件夹，右侧为主过道通往深处走廊纵深门前，前景工位摆着文件与水杯，镜头锁定左右位置层次。",
      bindings: [
        { name: "梅拉蒂", tag: "@梅拉蒂", duty: "女主", file: "a.png", file_md5: "1", missing: false },
        { name: "秘书部", tag: "@秘书部", duty: "场景", file: "c.png", file_md5: "3", missing: false },
      ],
      assetCategoriesByTag: categories,
    });
    expect(singleSpatial).toEqual({ needed: true, reason: "spatial_staging", characterCount: 1 });

    const tagToNode = new Map<string, string>([
      ["@梅拉蒂", "node_melati"],
      ["@阿尔坎", "node_arkan"],
      ["@秘书部", "node_dept"],
    ]);
    const rawGroupPrompt = `【G3｜15秒｜9:16】
【画面风格与环境】
日间 @秘书部 办公室，冷白顶光。
【参考绑定】
梅拉蒂｜@梅拉蒂｜女主
阿尔坎｜@阿尔坎｜男主
秘书部｜@秘书部｜场景
【本场空间站位】
@梅拉蒂 在左侧，@阿尔坎 在右侧门前面对她。
【逐镜画面与声音】
镜头1〔0–5秒〕：测试`;

    const stagingPrompt = buildStagingImagePrompt(rawGroupPrompt, "9:16", tagToNode);
    expect(stagingPrompt).toContain("9:16竖屏写实短剧首帧空间站位参考图");
    expect(stagingPrompt).toContain("{{node:node_dept}}");
    expect(stagingPrompt).toContain("{{node:node_melati}}");
    expect(stagingPrompt).toContain("{{node:node_arkan}}");
    expect(stagingPrompt).not.toContain("@");

    const compiledVideo = compilePromptWithNodeRefs(rawGroupPrompt, tagToNode);
    const injected = injectStagingRefIntoVideoPrompt(compiledVideo, "EP51_G03_站位图", "node_staging_1", "9:16");
    expect(injected).toContain(
      "秘书部｜{{node:node_dept}}｜场景\nEP51_G03_站位图｜{{node:node_staging_1}}｜本场9:16首帧空间站位参考图，锁定全员左右站位、景深层次与服装道具落点。\n【本场空间站位】",
    );
    expect(injectStagingRefIntoVideoPrompt(injected, "EP51_G03_站位图", "node_staging_1", "9:16")).toBe(injected);
  });

  it("detects deleted/unavailable Dreamina canvas errors cleanly", () => {
    expect(
      isCanvasUnavailableError(
        new Error('查询画布节点失败: {"schemaVersion":"2","ok":false,"error":{"code":20009,"message":"The canvas is unavailable."}}'),
      ),
    ).toBe(true);
    expect(isCanvasUnavailableError(new Error("The canvas is unavailable"))).toBe(true);
    expect(isCanvasUnavailableError(new Error("timed out"))).toBe(false);
  });

  it("audits project canvases for deleted canvases, missing staging images, and healthy batches", async () => {
    const nasDir = path.join(tmpRoot, "nas_audit");
    createProject(db, {
      project_code: "AU21",
      project_name: "画布自检剧",
      nas_root_path: nasDir,
      total_episodes: 21,
    });

    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const png2 = Buffer.concat([png1, Buffer.from("AU21_SECOND_ASSET")]);
    registerAssetFile(db, {
      project_code: "AU21",
      category: "character",
      filename: "梅拉蒂.png",
      base64Data: png1.toString("base64"),
    });
    registerAssetFile(db, {
      project_code: "AU21",
      category: "character",
      filename: "阿尔坎.png",
      base64Data: png2.toString("base64"),
    });

    const scriptBody = `1-1 日 内 办公室\n人物：梅拉蒂，阿尔坎\n@梅拉蒂 看着 @阿尔坎。\n梅拉蒂 / MELATI\n测试台词。\n阿尔坎 / ARKAN\n好的。`;
    for (const epNum of [1, 11, 21]) {
      const epId = `EP${String(epNum).padStart(2, "0")}`;
      const epUid = `AU21_${epId}`;
      const epScriptDir = path.join(nasDir, "AU21_画布自检剧", "episodes", epId, "01_script");
      fs.mkdirSync(epScriptDir, { recursive: true });
      fs.writeFileSync(path.join(epScriptDir, `${epId}_script.md`), scriptBody, "utf-8");
      scanEpisodeAssets(db, epUid);

      const draft = `\`\`\`text
【G1｜6秒｜9:16】
【画面风格与环境】
写实都市办公质感
【参考绑定】
梅拉蒂｜@梅拉蒂｜女主
阿尔坎｜@阿尔坎｜男主
【本场空间站位】
@梅拉蒂 站在左侧，@阿尔坎 站在右侧门前面对她。
【人物声音】
@梅拉蒂｜清晰女声
【逐镜画面与声音】
镜头1〔0–6秒〕：
镜头位置：双人中景
运镜：固定
表演：@梅拉蒂 看向 @阿尔坎。
\`\`\``;
      ingestDraftMarkdown(db, epUid, draft);
    }

    db.prepare(
      "UPDATE episodes SET dreamina_canvas_id = 'canvas_deleted_1' WHERE project_code = 'AU21' AND episode_num BETWEEN 1 AND 10",
    ).run();
    db.prepare(
      "UPDATE episodes SET dreamina_canvas_id = 'canvas_incomplete_2' WHERE project_code = 'AU21' AND episode_num BETWEEN 11 AND 20",
    ).run();
    db.prepare(
      "UPDATE episodes SET dreamina_canvas_id = 'canvas_healthy_3' WHERE project_code = 'AU21' AND episode_num = 21",
    ).run();

    const remoteCanvasesOverride = [
      { projectId: "canvas_incomplete_2", name: "画布自检剧EP11-20", webUrl: "https://example.com/2" },
      { projectId: "canvas_healthy_3", name: "画布自检剧EP21", webUrl: "https://example.com/3" },
    ];
    const remoteNodesByCanvasOverride = new Map([
      [
        "canvas_incomplete_2",
        [
          { nodeId: "img_m2", type: "image", status: "ready", title: "梅拉蒂" },
          { nodeId: "img_a2", type: "image", status: "ready", title: "阿尔坎" },
          { nodeId: "txt_11", type: "text", status: "empty", title: "第11集｜EP11 分组" },
          { nodeId: "vid_11_g1", type: "video", status: "empty", title: "EP11_G1" },
        ],
      ],
      [
        "canvas_healthy_3",
        [
          { nodeId: "img_m3", type: "image", status: "ready", title: "梅拉蒂" },
          { nodeId: "img_a3", type: "image", status: "ready", title: "阿尔坎" },
          { nodeId: "txt_21", type: "text", status: "empty", title: "第21集｜EP21 分组" },
          { nodeId: "stg_21_g1", type: "image", status: "empty", title: "EP21_G1_站位图" },
          { nodeId: "vid_21_g1", type: "video", status: "empty", title: "EP21_G1" },
        ],
      ],
    ]);

    const report = await auditProjectCanvases(db, "AU21", {
      autoCleanDeleted: true,
      remoteCanvasesOverride,
      remoteNodesByCanvasOverride,
    });

    expect(report.summary).toEqual({
      totalBatches: 3,
      healthyBatches: 1,
      deletedBatches: 1,
      missingCanvasBatches: 0,
      incompleteBatches: 1,
      noPromptBatches: 0,
      totalMissingAssets: 2,
      totalMissingHeaders: 1,
      totalMissingStaging: 2,
      totalMissingVideos: 1,
    });

    expect(report.batches[0].status).toBe("DELETED_CANVAS");
    expect(report.batches[0].cleanedDeletedCanvasId).toBe("canvas_deleted_1");
    expect(report.batches[1].status).toBe("INCOMPLETE");
    expect(report.batches[1].missingStagingTitles).toEqual(["EP11_G1_站位图"]);
    expect(report.batches[2].status).toBe("HEALTHY");
    expect(report.batches[2].canvasName).toBe("画布自检剧EP21");

    const ep1After = db.prepare("SELECT dreamina_canvas_id FROM episodes WHERE ep_uid = 'AU21_EP01'").get() as {
      dreamina_canvas_id: string | null;
    };
    expect(ep1After.dreamina_canvas_id).toBeNull();
  });

  it("persists studio global settings and updates Codex config.toml preserving TOML tables", async () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "ml-cfg-test-"));
    const settingsPath = path.join(cfgDir, "studio-settings.json");
    const codexPath = path.join(cfgDir, "config.toml");

    fs.writeFileSync(
      codexPath,
      [
        'model = "gpt-5.6-sol"',
        'model_reasoning_effort = "low"',
        "",
        "[mcp_servers.opentake]",
        'command = "node"',
      ].join("\n"),
      "utf-8",
    );

    const beforeCodex = readCodexConfig(codexPath);
    expect(beforeCodex.exists).toBe(true);
    expect(beforeCodex.model).toBe("gpt-5.6-sol");
    expect(beforeCodex.reasoningEffort).toBe("low");

    const updatedCodex = updateCodexModel(
      { model: "codex-6.3", reasoningEffort: "high" },
      { codexConfigPath: codexPath, studioSettingsPath: settingsPath },
    );
    expect(updatedCodex.model).toBe("codex-6.3");
    expect(updatedCodex.reasoningEffort).toBe("high");

    const savedToml = fs.readFileSync(codexPath, "utf-8");
    expect(savedToml).toContain('[mcp_servers.opentake]');
    expect(savedToml).toContain('command = "node"');
    expect(savedToml.indexOf('model = "codex-6.3"')).toBeLessThan(savedToml.indexOf('[mcp_servers.opentake]'));

    const savedSettings = await updateStudioSettings(
      {
        defaultAspectRatio: "16:9",
        defaultCapacity: 15,
        defaultResolution: "1080P",
        defaultVideoModel: "seedance_2.5_flash",
        creditCeilingPerTake: 420,
      },
      { studioSettingsPath: settingsPath, codexConfigPath: codexPath, syncProvider: false },
    );
    expect(savedSettings.defaultAspectRatio).toBe("16:9");
    expect(savedSettings.defaultCapacity).toBe(15);
    expect(savedSettings.defaultResolution).toBe("1080P");
    expect(savedSettings.creditCeilingPerTake).toBe(420);

    const reloaded = loadStudioSettings(settingsPath, codexPath);
    expect(reloaded.codexModel).toBe("codex-6.3");
    expect(reloaded.defaultResolution).toBe("1080P");

    expect(() =>
      updateCodexModel({ model: "bad model name!" }, { codexConfigPath: codexPath }),
    ).toThrow(/无效的 Codex 模型名称/);
  });

  it("scans project outputs across stages and rejects path traversal on text preview", async () => {
    const outRoot = path.join(tmpRoot, "outputs_nas");
    const created = createProject(db, {
      project_code: "OUT1",
      project_name: "产出扫描剧",
      nas_root_path: outRoot,
      total_episodes: 1,
    });

    const epDir = path.join(created.projectDir, "episodes", "EP01");
    fs.mkdirSync(path.join(epDir, "04_prompts"), { recursive: true });
    fs.mkdirSync(path.join(epDir, "06_timeline"), { recursive: true });
    fs.writeFileSync(path.join(epDir, "01_script", "EP01_script.txt"), "第一集正文内容", "utf-8");
    fs.writeFileSync(path.join(epDir, "04_prompts", "draft.md"), "# Seedance draft\n镜头1", "utf-8");
    const fcpxmlPath = path.join(epDir, "06_timeline", "EP01_rough.fcpxml");
    fs.writeFileSync(fcpxmlPath, "<fcpxml version=\"1.10\"></fcpxml>", "utf-8");

    const report = scanProjectOutputs(db, "OUT1");
    expect(report.summary.scripts).toBe(1);
    expect(report.summary.prompts).toBe(1);
    expect(report.summary.timelines).toBe(1);
    expect(report.summary.total_files).toBeGreaterThanOrEqual(3);

    const res = await app.inject({ method: "GET", url: "/api/projects/OUT1/outputs" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as ReturnType<typeof scanProjectOutputs>;
    expect(body.project_code).toBe("OUT1");

    const textPreview = readProjectTextFile(db, fcpxmlPath);
    expect(textPreview.content).toContain("<fcpxml");

    const outsideFile = path.join(os.tmpdir(), "outside_secret_probe.txt");
    fs.writeFileSync(outsideFile, "secret", "utf-8");
    expect(() => readProjectTextFile(db, outsideFile)).toThrow(/仅允许预览已登记短剧项目目录内的文件/);
  });

  it("uses 第XX集_<中文名> for new project outputs while falling back cleanly to legacy filenames", async () => {
    expect(formatEpisodeCnPrefix("EP1")).toBe("第01集");
    expect(formatEpisodeCnPrefix("EP12")).toBe("第12集");
    expect(buildTakeVideoFileName("EP02", "G8", 1)).toBe("第02集_G8_卡1.mp4");
    expect(path.basename(buildTimelineExportPath(tmpRoot, "EP03", "fcpxml"))).toBe("第03集_粗剪时间线.fcpxml");

    const cnRoot = path.join(tmpRoot, "cn_outputs_nas");
    const proj = createProject(db, {
      project_code: "CN01",
      project_name: "中文命名剧",
      nas_root_path: cnRoot,
      total_episodes: 1,
    });
    const splitCn = previewSplitScript("EPISODE 1\n1-1 日 内\n女主：大家好");
    commitSplitScripts(db, "CN01", splitCn);

    const epDir = path.join(proj.projectDir, "episodes", "EP01");
    expect(fs.existsSync(path.join(epDir, "01_script", "第01集_剧本.md"))).toBe(true);

    const draftBody = "```text\n【G1｜6秒｜9:16】\n镜头1〔0–6秒〕：\n台词（音色：女声）：“大家好”\n```";
    const ingested = await recheckAndIngestDraft(db, "CN01_EP01", draftBody);
    expect(ingested.groupsCount).toBe(1);
    expect(fs.existsSync(path.join(epDir, "02_assets", "第01集_资产清单.json"))).toBe(true);
    expect(fs.existsSync(path.join(epDir, "04_prompts", "第01集_Seedance提示词.md"))).toBe(true);
    expect(fs.existsSync(path.join(epDir, "04_prompts", "第01集_抽卡队列.json"))).toBe(true);
    expect(fs.existsSync(path.join(epDir, "04_prompts", "第01集_原剧台词.txt"))).toBe(true);

    // Verify legacy fallback resolution on an existing legacy episode directory
    const legacyEpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ml-legacy-ep-"));
    fs.mkdirSync(path.join(legacyEpDir, "01_script"), { recursive: true });
    fs.mkdirSync(path.join(legacyEpDir, "04_prompts"), { recursive: true });
    const legacyScript = path.join(legacyEpDir, "01_script", "EP01_script.md");
    const legacyDraft = path.join(legacyEpDir, "04_prompts", "draft.md");
    fs.writeFileSync(legacyScript, "old script", "utf-8");
    fs.writeFileSync(legacyDraft, "old draft", "utf-8");
    expect(resolveEpisodeFile(legacyEpDir, "EP01", "script")).toBe(legacyScript);
    expect(resolveEpisodeFile(legacyEpDir, "EP01", "prompts_draft")).toBe(legacyDraft);
  });

  it("completes the Phase 1 structured rework loop (snapshot -> prompt lock -> hot-swap -> timeline rebuild)", async () => {
    const rwRoot = path.join(tmpRoot, "rw_loop_nas");
    const proj = createProject(db, {
      project_code: "RW01",
      project_name: "返修闭环剧",
      nas_root_path: rwRoot,
      total_episodes: 1,
    });
    commitSplitScripts(db, "RW01", previewSplitScript("EPISODE 1\n场景：办公室\n林晚：别碰我！"));

    const dummyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    registerAssetFile(db, { project_code: "RW01", category: "character", filename: "林晚.png", base64Data: dummyPng });
    registerAssetFile(db, { project_code: "RW01", category: "scene", filename: "办公室.png", base64Data: dummyPng });
    scanEpisodeAssets(db, "RW01_EP01");
    lockAllProjectEpisodeAssets(db, "RW01");

    const draft = `
\`\`\`text
【G1｜5秒｜9:16】
【画面风格与环境】
办公室冷色调电影质感
【参考绑定】
林晚｜@林晚｜女主
办公室｜@办公室｜场景
【本场空间站位】
@林晚：站在@办公室办公桌前
【人物声音】
@林晚｜清冷女声
【逐镜画面与声音】
镜头1〔0–5秒〕：
镜头位置：特写
运镜：固定
表演：@林晚 果断转身甩开手臂说：“别碰我！”
\`\`\`
`;
    await recheckAndIngestDraft(db, "RW01_EP01", draft);

    const epDir = path.join(proj.projectDir, "episodes", "EP01");
    const takesDir = path.join(epDir, "05_takes");
    fs.mkdirSync(takesDir, { recursive: true });
    const ff = findFfmpeg();
    const mp4_1 = path.join(takesDir, "第01集_G1_卡1.mp4");
    const mp4_2 = path.join(takesDir, "第01集_G1_卡2.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=360x640:d=3:r=25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      mp4_1,
    ]);
    fs.copyFileSync(mp4_1, mp4_2);

    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('RW01_EP01_G1_t1', 'RW01_EP01_G1', 1, '05_takes/第01集_G1_卡1.mp4', 3.0, 'MAIN_V1', 'COMPLETED')`,
    ).run();

    const ticket = await createStructuredReworkTicket(db, {
      epUid: "RW01_EP01",
      mediaPath: mp4_1,
      mode: "redraw",
      timecodeSec: 1.2,
      defectTags: ["人物崩坏/穿模", "动作不连贯"],
      reasonCategory: "DRAW_DEFECT",
      comment: "1.2秒处手臂动作出现重影",
    });

    expect(ticket.status).toBe("OPEN");
    expect(ticket.group_uid).toBe("RW01_EP01_G1");
    expect(ticket.source_take_uid).toBe("RW01_EP01_G1_t1");
    expect(ticket.snapshot_path && fs.existsSync(ticket.snapshot_path)).toBe(true);
    expect(JSON.parse(ticket.defect_tags || "[]")).toEqual(["人物崩坏/穿模", "动作不连贯"]);

    const dirtyGroup = db
      .prepare("SELECT status FROM draw_groups WHERE group_uid = 'RW01_EP01_G1'")
      .get() as { status: string };
    expect(dirtyGroup.status).toBe("DIRTY");

    const fixedPrompt = draft.replace(
      "表演：@林晚 果断转身甩开手臂说：“别碰我！”",
      "表演：@林晚 清晰转身迈步离开，避免手臂快速挥动穿模，冷冷说：“别碰我！”",
    );
    const locked = await applyTicketPromptAndLock(db, ticket.ticket_id, fixedPrompt);
    expect(locked.group.human_locked).toBe(1);
    expect(locked.group.status).toBe("LOCKED");
    expect(locked.ticket.suggested_prompt).toContain("避免手臂快速挥动穿模");

    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('RW01_EP01_G1_t2', 'RW01_EP01_G1', 2, '05_takes/第01集_G1_卡2.mp4', 3.0, 'STANDBY_TRACK', 'COMPLETED')`,
    ).run();

    const swapRes = await app.inject({
      method: "POST",
      url: `/api/tickets/${ticket.ticket_id}/hot-swap`,
      payload: { newTakeUid: "RW01_EP01_G1_t2" },
    });
    expect(swapRes.statusCode).toBe(200);
    const swapJson = swapRes.json() as { bundlePath: string; ticket: { status: string; replacement_take_uid: string } };
    expect(swapJson.ticket.status).toBe("RESOLVED");
    expect(swapJson.ticket.replacement_take_uid).toBe("RW01_EP01_G1_t2");
    expect(fs.existsSync(swapJson.bundlePath)).toBe(true);

    const t1Role = db
      .prepare("SELECT timeline_role FROM video_takes WHERE take_uid = 'RW01_EP01_G1_t1'")
      .get() as { timeline_role: string };
    const t2Role = db
      .prepare("SELECT timeline_role FROM video_takes WHERE take_uid = 'RW01_EP01_G1_t2'")
      .get() as { timeline_role: string };
    const syncedGroup = db
      .prepare("SELECT status FROM draw_groups WHERE group_uid = 'RW01_EP01_G1'")
      .get() as { status: string };
    expect(t1Role.timeline_role).toBe("STANDBY_TRACK");
    expect(t2Role.timeline_role).toBe("MAIN_V1");
    expect(syncedGroup.status).toBe("SYNCED");
  });

  it("supports Phase 2 smart auto-rough-cut (SRT + trim detection) and AI edit plan apply", async () => {
    const aeRoot = path.join(tmpRoot, "ai_editor_nas");
    const proj = createProject(db, {
      project_code: "AE01",
      project_name: "智能剪辑测试",
      nas_root_path: aeRoot,
      total_episodes: 1,
    });
    commitSplitScripts(db, "AE01", previewSplitScript("EPISODE 1\n1-1 日 内\n女主：你竟然还敢回来？"));

    const draft = `
\`\`\`text
【G1｜4秒｜9:16】
【画面风格与环境】
日间办公室
【参考绑定】
无
【逐镜画面与声音】
镜头1〔0–4秒〕：
镜头位置：近景
表演：角色冷眼看向门口。
台词（音色：女声）：“你竟然还敢回来？”
\`\`\`
`;
    await recheckAndIngestDraft(db, "AE01_EP01", draft);

    const takesDir = path.join(proj.projectDir, "episodes", "EP01", "05_takes");
    fs.mkdirSync(takesDir, { recursive: true });
    const mp4 = path.join(takesDir, "第01集_G1_卡1.mp4");
    const ff = findFfmpeg();
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=360x640:d=3:r=25",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-t",
      "3",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      mp4,
    ]);

    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('AE01_EP01_G1_t1', 'AE01_EP01_G1', 1, '05_takes/第01集_G1_卡1.mp4', 3.0, 'MAIN_V1', 'COMPLETED')`,
    ).run();

    const smartRes = await app.inject({
      method: "POST",
      url: "/api/episodes/AE01_EP01/timeline/smart-build",
      payload: { autoTrim: true, autoSelectBestTake: true, generateSrt: true },
    });
    expect(smartRes.statusCode).toBe(200);
    const smartJson = smartRes.json() as Awaited<ReturnType<typeof smartAutoRoughCut>>;
    expect(fs.existsSync(smartJson.bundlePath)).toBe(true);
    expect(smartJson.srtPath && fs.existsSync(smartJson.srtPath)).toBe(true);
    expect(smartJson.srtCues).toBeGreaterThanOrEqual(1);
    const srtContent = fs.readFileSync(smartJson.srtPath!, "utf-8");
    expect(srtContent).toContain("你竟然还敢回来？");

    const applyRes = await app.inject({
      method: "POST",
      url: "/api/episodes/AE01_EP01/timeline/ai-apply",
      payload: {
        actions: [
          {
            id: "act_trim_1",
            type: "trim",
            group_uid: "AE01_EP01_G1",
            gid: "G1",
            take_uid: "AE01_EP01_G1_t1",
            trim_in_sec: 0.4,
            trim_out_sec: 2.6,
            reason: "切掉前0.4秒起幅静止帧",
          },
          {
            id: "act_rw_1",
            type: "flag_rework",
            group_uid: "AE01_EP01_G1",
            gid: "G1",
            reason: "句尾台词气口与口型略有脱节",
            defect_tags: ["口型/台词不符"],
            timecode_sec: 2.1,
          },
        ],
      },
    });
    expect(applyRes.statusCode).toBe(200);
    const applyJson = applyRes.json() as Awaited<ReturnType<typeof applyAiEditPlan>>;
    expect(applyJson.appliedTrim).toBe(1);
    expect(applyJson.flaggedRework).toBe(1);

    const updatedTake = db
      .prepare("SELECT trim_in_sec, trim_out_sec FROM video_takes WHERE take_uid = 'AE01_EP01_G1_t1'")
      .get() as { trim_in_sec: number | null; trim_out_sec: number | null };
    expect(updatedTake.trim_in_sec).toBeCloseTo(0.4, 2);
    expect(updatedTake.trim_out_sec).toBeCloseTo(2.6, 2);

    const createdTicket = db
      .prepare("SELECT reason_category, defect_tags FROM review_tickets WHERE ep_uid = 'AE01_EP01'")
      .get() as { reason_category: string; defect_tags: string } | undefined;
    expect(createdTicket?.reason_category).toBe("EDIT_PACING");
    expect(JSON.parse(createdTicket?.defect_tags || "[]")).toContain("口型/台词不符");
  });

  it("builds full-capability Codex director args/JSONL telemetry and extracts vision contact sheets", async () => {
    const firstArgs = buildCodexDirectorArgs({
      epDir: "F:/proj/episodes/EP01",
      projectDir: "F:/proj",
      model: "codex-6.3",
      reasoningEffort: "medium",
      sandboxMode: "workspace-write",
      imagePaths: ["F:/proj/episodes/EP01/06_timeline/.codex_frames/G1_t1.jpg"],
      outputSchemaPath: "/tmp/schema.json",
      outputFilePath: "/tmp/out.json",
      threadId: null,
    });
    expect(firstArgs[0]).toBe("exec");
    expect(firstArgs).toContain("-C");
    expect(firstArgs).toContain("--add-dir");
    expect(firstArgs).toContain("-s");
    expect(firstArgs).toContain("workspace-write");
    expect(firstArgs).toContain("--approve-for-me");
    expect(firstArgs).toContain("-i");
    expect(firstArgs).toContain("--output-schema");
    expect(firstArgs).toContain("codex-6.3");

    const resumeArgs = buildCodexDirectorArgs({
      epDir: "F:/proj/episodes/EP01",
      projectDir: "F:/proj",
      model: "codex-6.3",
      sandboxMode: "danger-full-access",
      imagePaths: [],
      outputSchemaPath: "/tmp/schema.json",
      outputFilePath: "/tmp/out.json",
      threadId: "thr_abc123",
    });
    expect(resumeArgs.slice(0, 3)).toEqual(["exec", "resume", "thr_abc123"]);
    expect(resumeArgs).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(resumeArgs).not.toContain("--sandbox");

    const pThread = parseCodexJsonlLine(JSON.stringify({ type: "thread.started", thread_id: "thr_9988" }), "X_EP01");
    expect(pThread.threadId).toBe("thr_9988");
    expect(pThread.event?.kind).toBe("thread");

    const pCmd = parseCodexJsonlLine(
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ffprobe -v error", aggregated_output: "ok" } }),
      "X_EP01",
    );
    expect(pCmd.event?.kind).toBe("command");
    expect(pCmd.event?.text).toContain("ffprobe");

    const resetState = resetCodexDirectorSession("AE01_EP01");
    expect(resetState.threadId).toBeNull();
    expect(resetState.history).toEqual([]);

    const aeProj = db.prepare("SELECT * FROM projects WHERE project_code = 'AE01'").get() as { nas_root_path: string };
    const aeEpDir = path.join(aeProj.nas_root_path, "AE01_智能剪辑测试", "episodes", "EP01");
    const aeGroups = db.prepare("SELECT * FROM draw_groups WHERE ep_uid = 'AE01_EP01'").all() as any[];
    const aeTakes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = 'AE01_EP01_G1' AND status = 'COMPLETED'")
      .all() as any[];
    const map = new Map<string, any[]>([["AE01_EP01_G1", aeTakes]]);
    const sheets = await extractEpisodeContactSheets(aeEpDir, aeGroups, map);
    expect(sheets.length).toBe(1);
    expect(fs.existsSync(sheets[0])).toBe(true);
    expect(fs.statSync(sheets[0]).size).toBeGreaterThan(200);
  });

  it("runs Phase 3 delivery QC and packages MP4 + SRT + FCPXML + PR XML + report cleanly", async () => {
    const dlRoot = path.join(tmpRoot, "delivery_nas");
    const proj = createProject(db, {
      project_code: "DL01",
      project_name: "交付打包测试",
      nas_root_path: dlRoot,
      total_episodes: 1,
    });
    commitSplitScripts(db, "DL01", previewSplitScript("EPISODE 1\n1-1 日 内\n林晚：终于到收尾这一刻了。"));

    const draft = `
\`\`\`text
【G1｜3秒｜9:16】
【画面风格与环境】
温暖逆光办公室
【参考绑定】
无
【逐镜画面与声音】
镜头1〔0–3秒〕：
镜头位置：特写
表演：角色微笑抬头。
台词（音色：女声）：“终于到收尾这一刻了。”
\`\`\`
`;
    await recheckAndIngestDraft(db, "DL01_EP01", draft);

    // 1. Before any video take exists -> QC must return BLOCK
    const qcBlockRes = await app.inject({ method: "GET", url: "/api/episodes/DL01_EP01/delivery/qc" });
    expect(qcBlockRes.statusCode).toBe(200);
    const qcBlock = qcBlockRes.json() as DeliveryQcReport;
    expect(qcBlock.status).toBe("BLOCK");
    expect(qcBlock.clipCount).toBe(0);

    // 2. Synthesize 2 video slices (one silent, one with AAC) to test mixed-stream normalization & concat
    const epDir = path.join(proj.projectDir, "episodes", "EP01");
    const takesDir = path.join(epDir, "05_takes");
    fs.mkdirSync(takesDir, { recursive: true });
    const mp4NoAudio = path.join(takesDir, "第01集_G1_卡1.mp4");
    const ff = findFfmpeg();
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=purple:s=360x640:d=2:r=25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      mp4NoAudio,
    ]);
    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('DL01_EP01_G1_t1', 'DL01_EP01_G1', 1, '05_takes/第01集_G1_卡1.mp4', 2.0, 'MAIN_V1', 'COMPLETED')`,
    ).run();

    // 3. One-click delivery package
    const pkgRes = await app.inject({
      method: "POST",
      url: "/api/episodes/DL01_EP01/delivery/package",
      payload: { includeMp4: true, includeSrt: true, includeFcpxml: true, includeXmeml: true },
    });
    expect(pkgRes.statusCode).toBe(200);
    const pkg = pkgRes.json() as DeliveryPackageResult;
    expect(pkg.ok).toBe(true);
    expect(pkg.mp4Path && fs.existsSync(pkg.mp4Path)).toBe(true);
    expect(fs.statSync(pkg.mp4Path!).size).toBeGreaterThan(1000);
    expect(pkg.srtPath && fs.existsSync(pkg.srtPath)).toBe(true);
    expect(pkg.fcpxmlPath && fs.existsSync(pkg.fcpxmlPath)).toBe(true);
    expect(pkg.xmemlPath && fs.existsSync(pkg.xmemlPath)).toBe(true);
    expect(fs.existsSync(pkg.bundlePath)).toBe(true);
    expect(fs.existsSync(pkg.reportPath)).toBe(true);
    expect(pkg.qc.status).toBe("PASS");

    // 4. Confirm scanProjectOutputs includes MP4 + SRT + report while hiding .codex_frames
    const outReport = scanProjectOutputs(db, "DL01");
    const tlFiles = outReport.episodes[0]?.files.filter((f) => f.stage === "timeline").map((f) => f.name) || [];
    expect(tlFiles).toContain("第01集_粗剪成片.mp4");
    expect(tlFiles).toContain("第01集_字幕.srt");
    expect(tlFiles).toContain("第01集_交付质检报告.json");
    expect(tlFiles.some((n) => n.includes(".codex_frames"))).toBe(false);
  });

  it("enforces bounded concurrency, fast cached LLM discovery/selection, and parallel FFmpeg clip concat", async () => {
    // 1. Bounded concurrency preserves order & limits max active workers
    let active = 0;
    let peak = 0;
    const orderInputs = [30, 10, 25, 5, 20, 15, 5, 10];
    const results = await runWithConcurrency(orderInputs, 3, async (ms, idx) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active -= 1;
      return `${idx}:${ms}`;
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(results).toEqual(orderInputs.map((ms, idx) => `${idx}:${ms}`));

    // 2. Warm LLM discovery & provider selection skip redundant CLI spawns
    const firstSnap = await discoverLlmProviders();
    const t0 = Date.now();
    const secondSnap = await discoverLlmProviders();
    const cachedMs = Date.now() - t0;
    expect(cachedMs).toBeLessThan(30);
    expect(secondSnap.updatedAt).toBe(firstSnap.updatedAt);

    const t1 = Date.now();
    const selected = await selectLlmProvider(firstSnap.selectedId);
    const selectMs = Date.now() - t1;
    expect(selectMs).toBeLessThan(80);
    expect(selected.selectedId).toBe(firstSnap.selectedId);

    // 3. Parallel FFmpeg mixed-stream normalization & concat (3 clips: silent + AAC + silent)
    const epDir = path.join(tmpRoot, "parallel_ffmpeg_ep");
    const takesDir = path.join(epDir, "05_takes");
    fs.mkdirSync(takesDir, { recursive: true });
    const ff = findFfmpeg();
    const silentMp4 = path.join(takesDir, "clip_silent.mp4");
    const audioMp4 = path.join(takesDir, "clip_audio.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=360x640:d=1.2:r=25",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      silentMp4,
    ]);
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=360x640:d=1.2:r=25",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=16000:cl=mono",
      "-t",
      "1.2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      audioMp4,
    ]);

    const outConcat = path.join(epDir, "06_timeline", "parallel_concat.mp4");
    await renderRoughCutMp4WithFfmpeg(
      epDir,
      [
        { absPath: silentMp4, trimIn: 0, trimOut: 1.2 },
        { absPath: audioMp4, trimIn: 0, trimOut: 1.2 },
        { absPath: silentMp4, trimIn: 0.2, trimOut: 1.0 },
      ],
      outConcat,
      { fps: 25, width: 360, height: 640 },
    );
    expect(fs.existsSync(outConcat)).toBe(true);
    expect(fs.statSync(outConcat).size).toBeGreaterThan(2000);
  });

  it("migrates legacy assets CHECK constraint cleanly and supports creative categories, 3-layer assets, and keyframe dirty tracking", async () => {
    // 1. Verify legacy DB migration for old 4-category assets table with foreign_keys enabled
    const legacyDbPath = path.join(tmpRoot, "legacy_migrate.db");
    const rawLegacy = new Database(legacyDbPath);
    rawLegacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (
        project_code TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        nas_root_path TEXT NOT NULL
      );
      CREATE TABLE episodes (
        ep_uid TEXT PRIMARY KEY,
        project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
        episode_id TEXT NOT NULL,
        episode_num INTEGER NOT NULL
      );
      CREATE TABLE assets (
        asset_uid TEXT PRIMARY KEY,
        project_code TEXT NOT NULL REFERENCES projects(project_code) ON DELETE CASCADE,
        episode_id TEXT,
        category TEXT NOT NULL CHECK(category IN ('character', 'scene', 'prop', 'patch_anchor')),
        tag_name TEXT NOT NULL,
        script_alias TEXT,
        voice_profile TEXT,
        rel_path TEXT,
        file_md5 TEXT,
        resolution TEXT,
        status TEXT NOT NULL DEFAULT 'READY',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE draw_groups (
        group_uid TEXT PRIMARY KEY,
        ep_uid TEXT NOT NULL REFERENCES episodes(ep_uid) ON DELETE CASCADE,
        gid TEXT NOT NULL,
        order_index REAL NOT NULL
      );
      CREATE TABLE review_tickets (
        ticket_id TEXT PRIMARY KEY,
        ep_uid TEXT NOT NULL REFERENCES episodes(ep_uid) ON DELETE CASCADE,
        group_uid TEXT REFERENCES draw_groups(group_uid),
        timecode TEXT,
        reason_category TEXT NOT NULL DEFAULT 'DRAW_DEFECT',
        comment TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO projects (project_code, project_name, nas_root_path) VALUES ('LEG1', '旧项目', 'C:/tmp');
      INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name) VALUES ('LEG1_G_CHAR', 'LEG1', NULL, 'character', '@主角');
    `);
    rawLegacy.close();

    const migratedDb = initDatabase(legacyDbPath);
    try {
      const oldAsset = migratedDb
        .prepare("SELECT asset_layer, parent_asset_uids FROM assets WHERE asset_uid = 'LEG1_G_CHAR'")
        .get() as { asset_layer: string; parent_asset_uids: string };
      expect(oldAsset.asset_layer).toBe("master");
      expect(oldAsset.parent_asset_uids).toBe("[]");
      expect(() =>
        migratedDb
          .prepare(
            "INSERT INTO assets (asset_uid, project_code, episode_id, category, asset_layer, tag_name) VALUES ('LEG1_G_PROD', 'LEG1', NULL, 'product', 'master', '@精华液')",
          )
          .run(),
      ).not.toThrow();
      const tplTable = migratedDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'creative_templates'")
        .get() as { name: string } | undefined;
      expect(tplTable?.name).toBe("creative_templates");
    } finally {
      migratedDb.close();
    }

    // 2. Creative categories endpoint
    const catRes = await app.inject({ method: "GET", url: "/api/creative/categories" });
    expect(catRes.statusCode).toBe(200);
    const categories = catRes.json() as Array<{ id: string }>;
    expect(categories.map((c) => c.id)).toEqual([
      "drama_promo",
      "commercial_ad",
      "visual_creative",
    ]);

    // 3. Create creative workspace project (0 initial episodes) + CR01 creative item
    const nasCreative = path.join(tmpRoot, "nas_creative");
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "CR99",
        project_name: "创意视频测试",
        nas_root_path: nasCreative,
        workspace_mode: "creative",
        default_category: "commercial_ad",
        total_episodes: 0,
      },
    });
    expect(projRes.statusCode).toBe(200);
    expect(projRes.json().workspace_mode).toBe("creative");
    expect(projRes.json().default_category).toBe("commercial_ad");

    const projDetailBefore = await app.inject({ method: "GET", url: "/api/projects/CR99" });
    expect(projDetailBefore.json().episodes.length).toBe(0);

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/CR99/creatives",
      payload: {
        title: "精华液3秒吸睛广告",
        category_id: "commercial_ad",
        source_type: "MANUAL_BRIEF",
        brief_text: "雨夜手持精华液特写，快速转场实验对比效果。",
      },
    });
    expect(crRes.statusCode).toBe(200);
    const crEp = crRes.json() as { ep_uid: string; episode_id: string; category_id: string; current_gate: string };
    expect(crEp.episode_id).toBe("CR01");
    expect(crEp.category_id).toBe("commercial_ad");
    expect(crEp.current_gate).toBe("STAGE_1_ASSETS_LOCKED");

    // 4. Register 3-layer assets (master product, recipe style_ref, derived keyframe with lineage)
    const png1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    const png2 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");

    const prodReg = registerAssetFile(db, {
      project_code: "CR99",
      category: "product",
      tag_name: "@精华液瓶",
      filename: "essence.png",
      base64Data: png1,
    });
    expect(prodReg.asset.asset_layer).toBe("master");

    const styleReg = registerAssetFile(db, {
      project_code: "CR99",
      category: "style_ref",
      tag_name: "@赛博霓虹",
      filename: "neon.png",
      base64Data: png1,
    });
    expect(styleReg.asset.asset_layer).toBe("recipe");

    const kfReg = registerAssetFile(db, {
      project_code: "CR99",
      episode_id: "CR01",
      category: "keyframe",
      asset_layer: "derived",
      parent_asset_uids: [prodReg.asset.asset_uid, styleReg.asset.asset_uid],
      remix_mode: "keyframe_staging",
      remix_prompt: "霓虹桌面上的精华液特写",
      tag_name: "@CR01_G1_首帧",
      filename: "cr01_g1_kf.png",
      base64Data: png1,
    });
    expect(kfReg.asset.asset_layer).toBe("derived");
    expect(JSON.parse(kfReg.asset.parent_asset_uids)).toEqual([prodReg.asset.asset_uid, styleReg.asset.asset_uid]);

    // 5. Save blueprint -> add group -> patch video_mode & keyframe -> delete group
    const saved = saveBlueprintAndGroups(db, crEp.ep_uid, {
      category_id: "commercial_ad",
      source_type: "MANUAL_BRIEF",
      title: "精华液3秒吸睛广告",
      hook: "水滴爆破特写",
      style_dna: "冷色调高质感",
      beats: [
        {
          gid: "G1",
          seconds: 5,
          title: "高光特写",
          visual_desc: "@精华液瓶 悬浮特写",
          camera_move: "极速推进",
          audio_narration: "",
          keyframe_prompt: "@精华液瓶 站在霓虹桌面",
          video_prompt: "水珠沿着瓶身滑落",
          bound_asset_tags: ["@精华液瓶"],
          recommended_video_mode: "first_frame",
        },
      ],
    });
    expect(saved.groups.length).toBe(1);
    expect(saved.groups[0].seconds).toBe(5);
    expect(saved.groups[0].video_mode).toBe("first_frame");

    const addRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${crEp.ep_uid}/groups/add`,
      payload: { seconds: 10, video_mode: "first_last_frame", prompt_text: "手动追加第二卡" },
    });
    expect(addRes.statusCode).toBe(200);
    const addedGroup = addRes.json() as { group_uid: string; gid: string };
    expect(addedGroup.gid).toBe("G2");

    const delRes = await app.inject({ method: "DELETE", url: `/api/groups/${addedGroup.group_uid}` });
    expect(delRes.statusCode).toBe(200);

    // 6. Bind keyframe -> simulate completed take -> modify keyframe file -> recomputeEpisodeDirtyState marks DIRTY
    const g1Uid = saved.groups[0].group_uid;
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/groups/${g1Uid}`,
      payload: { video_mode: "first_frame", keyframe_asset_uid: kfReg.asset.asset_uid },
    });
    expect(patchRes.statusCode).toBe(200);

    const g1Row = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(g1Uid) as {
      prompt_text: string;
      model: string;
      resolution: string;
      seconds: number;
      video_mode: string;
    };
    const recordedHash = computeDrawHash(
      {
        ...g1Row,
        keyframe_md5: kfReg.asset.file_md5,
      },
      [prodReg.asset.file_md5],
    );
    db.prepare("UPDATE draw_groups SET h_draw_recorded = ?, status = 'SYNCED' WHERE group_uid = ?").run(
      recordedHash,
      g1Uid,
    );
    db.prepare(
      "INSERT INTO video_takes (take_uid, group_uid, take_num, status, is_stale) VALUES ('CR99_CR01_G1_take1', ?, 1, 'COMPLETED', 0)",
    ).run(g1Uid);

    // Replace keyframe image content -> triggers DIRTY & take is_stale = 1
    registerAssetFile(db, {
      project_code: "CR99",
      episode_id: "CR01",
      category: "keyframe",
      asset_layer: "derived",
      tag_name: "@CR01_G1_首帧",
      filename: "cr01_g1_kf.png",
      base64Data: png2,
    });
    const dirtyCheck = recomputeEpisodeDirtyState(db, crEp.ep_uid);
    expect(dirtyCheck.dirtyGroups).toContain(g1Uid);
    const updatedG1 = db.prepare("SELECT status FROM draw_groups WHERE group_uid = ?").get(g1Uid) as { status: string };
    const updatedTake = db.prepare("SELECT is_stale FROM video_takes WHERE take_uid = 'CR99_CR01_G1_take1'").get() as {
      is_stale: number;
    };
    expect(updatedG1.status).toBe("DIRTY");
    expect(updatedTake.is_stale).toBe(1);
  });

  it("supports editing project config (with directory rename) and deleting projects with optional disk cleanup", async () => {
    const nasDir = path.join(tmpRoot, "nas_proj_mgr");
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PM01",
        project_name: "原项目名",
        nas_root_path: nasDir,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });
    expect(createRes.statusCode).toBe(200);
    const oldDir = path.join(nasDir, "PM01_原项目名");
    expect(fs.existsSync(oldDir)).toBe(true);

    const editRes = await app.inject({
      method: "PATCH",
      url: "/api/projects/PM01",
      payload: {
        project_name: "新项目名",
        default_category: "visual_creative",
        aspect_ratio: "16:9",
        resolution: "1080P",
        default_model: "seedance_2.5_flash",
        credit_ceiling_per_take: 450,
      },
    });
    expect(editRes.statusCode).toBe(200);
    const edited = editRes.json() as {
      project_name: string;
      default_category: string;
      aspect_ratio: string;
      resolution: string;
      default_model: string;
      credit_ceiling_per_take: number;
    };
    expect(edited.project_name).toBe("新项目名");
    expect(edited.default_category).toBe("visual_creative");
    expect(edited.aspect_ratio).toBe("16:9");
    expect(edited.resolution).toBe("1080P");
    expect(edited.default_model).toBe("seedance_2.5_flash");
    expect(edited.credit_ceiling_per_take).toBe(450);

    const newDir = path.join(nasDir, "PM01_新项目名");
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(newDir)).toBe(true);

    // Delete keeping disk files (default deleteFiles=0)
    const delKeepRes = await app.inject({
      method: "DELETE",
      url: "/api/projects/PM01?deleteFiles=0",
    });
    expect(delKeepRes.statusCode).toBe(200);
    expect(delKeepRes.json().deleted_files).toBe(false);
    expect(fs.existsSync(newDir)).toBe(true);

    const listAfterKeep = await app.inject({ method: "GET", url: "/api/projects" });
    expect((listAfterKeep.json() as Array<{ project_code: string }>).some((p) => p.project_code === "PM01")).toBe(
      false,
    );

    // Create second project & delete with disk files cleanup (deleteFiles=1)
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PM02",
        project_name: "待删除目录项目",
        nas_root_path: nasDir,
        workspace_mode: "creative",
        total_episodes: 0,
      },
    });
    const pm02Dir = path.join(nasDir, "PM02_待删除目录项目");
    expect(fs.existsSync(pm02Dir)).toBe(true);

    const delPurgeRes = await app.inject({
      method: "DELETE",
      url: "/api/projects/PM02?deleteFiles=1",
    });
    expect(delPurgeRes.statusCode).toBe(200);
    expect(delPurgeRes.json().deleted_files).toBe(true);
    expect(fs.existsSync(pm02Dir)).toBe(false);
  });

  it("Phase 2 & 3: reference video FFmpeg segmentation, templates, light blueprint remix, A/B clone variant & take frame harvesting", async () => {
    const nasP23 = path.join(tmpRoot, "nas_p23_creative");
    const createProjRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "P23",
        project_name: "创意二三阶段闭环测试",
        nas_root_path: nasP23,
        workspace_mode: "creative",
        default_category: "commercial_ad",
        total_episodes: 0,
      },
    });
    expect(createProjRes.statusCode).toBe(200);
    const { getProjectDir } = await import("../orchestrator/fingerprint.js");
    const p23ProjectDir = getProjectDir(createProjRes.json());

    // Prepare 3 real PNG assets via registerAssetFile
    const { registerAssetFile } = await import("../orchestrator/asset-manager.js");
    const { getFfmpegBinary } = await import("../orchestrator/auto-editor.js");
    const { execFileSync } = await import("node:child_process");

    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const oldSerumPng = path.join(tmpRoot, "old_serum.png");
    const newSerumPng = path.join(tmpRoot, "new_serum.png");
    const heroinePng = path.join(tmpRoot, "heroine.png");
    const kfKeepPng = path.join(tmpRoot, "kf_keep.png");
    const kfSwapPng = path.join(tmpRoot, "kf_swap.png");
    for (const p of [oldSerumPng, newSerumPng, heroinePng, kfKeepPng, kfSwapPng]) {
      fs.writeFileSync(p, tinyPng);
    }

    const oldSerum = registerAssetFile(db, {
      project_code: "P23",
      episode_id: null,
      category: "product",
      tag_name: "@旧精华",
      script_alias: "旧精华",
      filename: "旧精华.png",
      sourceFilePath: oldSerumPng,
    }).asset;
    const newSerum = registerAssetFile(db, {
      project_code: "P23",
      episode_id: null,
      category: "product",
      tag_name: "@新品精华",
      script_alias: "新品精华",
      filename: "新品精华.png",
      sourceFilePath: newSerumPng,
    }).asset;
    registerAssetFile(db, {
      project_code: "P23",
      episode_id: null,
      category: "character",
      tag_name: "@女主",
      script_alias: "女主",
      filename: "女主.png",
      sourceFilePath: heroinePng,
    });
    const kfKeep = registerAssetFile(db, {
      project_code: "P23",
      episode_id: null,
      category: "keyframe",
      asset_layer: "derived",
      tag_name: "@保留首帧",
      script_alias: "保留首帧",
      filename: "保留首帧.png",
      sourceFilePath: kfKeepPng,
    }).asset;
    const kfSwap = registerAssetFile(db, {
      project_code: "P23",
      episode_id: null,
      category: "keyframe",
      asset_layer: "derived",
      tag_name: "@替换首帧",
      script_alias: "替换首帧",
      filename: "替换首帧.png",
      sourceFilePath: kfSwapPng,
    }).asset;

    // 1. Synthesize 6-second 3-color MP4 with hard scene cuts at 2s and 4s
    const ff = getFfmpegBinary();
    const refMp4 = path.join(tmpRoot, "ref_3colors.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x240:d=2:r=24",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=320x240:d=2:r=24",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=320x240:d=2:r=24",
      "-filter_complex",
      "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map",
      "[v]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      refMp4,
    ]);

    // 2. Create VIDEO_REMIX creative item & run FFmpeg physical segmentation
    const cr1Res = await app.inject({
      method: "POST",
      url: "/api/projects/P23/creatives",
      payload: {
        title: "参考爆款拉片测试",
        category_id: "commercial_ad",
        source_type: "VIDEO_REMIX",
        blueprint: {
          category_id: "commercial_ad",
          source_type: "VIDEO_REMIX",
          title: "三段硬切口播",
          hook: "前2秒特写抓眼",
          style_dna: "高饱和商业广告感",
          target_total_seconds: 10,
          replaceable_slots: [{ slot: "核心产品", role: "卖点商品", default_tag: "@旧精华" }],
          beats: [
            {
              gid: "G1",
              seconds: 5,
              title: "痛点开场",
              visual_desc: "@旧精华 特写对比",
              camera_move: "推镜",
              audio_narration: "还在用传统精华？",
              keyframe_prompt: "@旧精华 桌面微距",
              video_prompt: "0-5秒：展示 @旧精华 的微距质感",
              bound_asset_tags: ["@旧精华"],
              recommended_video_mode: "first_frame",
            },
            {
              gid: "G2",
              seconds: 5,
              title: "女主种草",
              visual_desc: "@女主 展示效果",
              camera_move: "环绕",
              audio_narration: "一抹焕亮",
              keyframe_prompt: "@女主 微笑特写",
              video_prompt: "0-5秒：@女主 自信微笑面对镜头",
              bound_asset_tags: ["@女主"],
              recommended_video_mode: "first_frame",
            },
          ],
        },
      },
    });
    expect(cr1Res.statusCode).toBe(200);
    const cr1 = cr1Res.json() as { ep_uid: string };

    const segRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${cr1.ep_uid}/creative/reference-video`,
      payload: { videoPath: refMp4 },
    });
    expect(segRes.statusCode).toBe(200);
    const segJson = segRes.json() as {
      ok: boolean;
      analysis_meta: {
        contact_sheet_path: string;
        segments: Array<{ start_frame_path: string; frame_asset_uid?: string }>;
      };
    };
    expect(segJson.ok).toBe(true);
    expect(segJson.analysis_meta.segments.length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(segJson.analysis_meta.contact_sheet_path)).toBe(true);
    expect(fs.existsSync(segJson.analysis_meta.segments[0].start_frame_path)).toBe(true);
    const frameAssets = db
      .prepare("SELECT * FROM assets WHERE project_code = 'P23' AND category = 'video_frame'")
      .all();
    expect(frameAssets.length).toBeGreaterThanOrEqual(2);

    // 3. Save blueprint as Creative Template & apply to CR2
    const saveTplRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${cr1.ep_uid}/creative/save-template`,
      payload: {
        name: "三段硬切爆款结构",
        description: "痛点+种草模板",
        tags: ["高转化", "硬切"],
      },
    });
    expect(saveTplRes.statusCode).toBe(200);
    const savedTpl = saveTplRes.json() as { template_uid: string; name: string };
    expect(savedTpl.name).toBe("三段硬切爆款结构");

    const listTplRes = await app.inject({
      method: "GET",
      url: "/api/creative/templates?categoryId=commercial_ad",
    });
    expect(listTplRes.statusCode).toBe(200);
    const tpls = listTplRes.json() as Array<{ template_uid: string }>;
    expect(tpls.some((t) => t.template_uid === savedTpl.template_uid)).toBe(true);

    const cr2Res = await app.inject({
      method: "POST",
      url: "/api/projects/P23/creatives",
      payload: {
        title: "模板套用与裂变源",
        category_id: "commercial_ad",
        source_type: "MANUAL_BRIEF",
      },
    });
    expect(cr2Res.statusCode).toBe(200);
    const cr2 = cr2Res.json() as { ep_uid: string };

    const applyRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${cr2.ep_uid}/creative/apply-template`,
      payload: { templateUid: savedTpl.template_uid },
    });
    expect(applyRes.statusCode).toBe(200);
    const applyJson = applyRes.json() as { groups: Array<{ group_uid: string; gid: string; prompt_text: string }> };
    expect(applyJson.groups.length).toBe(2);

    // 4. Test light deterministic remix-blueprint on CR2
    const remixBpRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${cr2.ep_uid}/creative/remix-blueprint`,
      payload: {
        rewriteLevel: "light",
        slotMapping: { 核心产品: "@新品精华" },
      },
    });
    expect(remixBpRes.statusCode).toBe(200);
    const remixBpJson = remixBpRes.json() as { groups: Array<{ gid: string; prompt_text: string }> };
    const remixedG1 = remixBpJson.groups.find((g) => g.gid === "G1");
    expect(remixedG1?.prompt_text).toContain("@新品精华");
    expect(remixedG1?.prompt_text).not.toContain("@旧精华");

    // 5. Bind keyframe on G1 & G2, then test A/B clone-variant swapping @新品精华 -> @旧精华
    const g1After = remixBpJson.groups.find((g) => g.gid === "G1") as unknown as { group_uid: string };
    const g2After = remixBpJson.groups.find((g) => g.gid === "G2") as unknown as { group_uid: string };
    await app.inject({
      method: "PATCH",
      url: `/api/groups/${g1After.group_uid}`,
      payload: { keyframe_asset_uid: kfSwap.asset_uid, video_mode: "first_frame" },
    });
    await app.inject({
      method: "PATCH",
      url: `/api/groups/${g2After.group_uid}`,
      payload: { keyframe_asset_uid: kfKeep.asset_uid, video_mode: "first_frame" },
    });

    const cloneRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${cr2.ep_uid}/creative/clone-variant`,
      payload: {
        title: "AB换品对照版",
        replacements: [{ fromTag: "@新品精华", toAssetUid: oldSerum.asset_uid }],
        copyKeyframes: true,
      },
    });
    expect(cloneRes.statusCode).toBe(200);
    const cloneJson = cloneRes.json() as {
      replacedCount: number;
      groups: Array<{ gid: string; prompt_text: string; keyframe_asset_uid: string | null }>;
    };
    expect(cloneJson.replacedCount).toBeGreaterThanOrEqual(1);
    const clonedG1 = cloneJson.groups.find((g) => g.gid === "G1");
    const clonedG2 = cloneJson.groups.find((g) => g.gid === "G2");
    expect(clonedG1?.prompt_text).toContain("@旧精华");
    expect(clonedG1?.keyframe_asset_uid).toBeNull();
    expect(clonedG2?.keyframe_asset_uid).toBe(kfKeep.asset_uid);
    void newSerum;

    // 6. Test POST /api/takes/:takeUid/harvest-frame with a real MP4 take
    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, actual_duration_sec, timeline_role, status)
       VALUES ('P23_TAKE_HARVEST_1', ?, 1, ?, 6.0, 'MAIN_V1', 'COMPLETED')`,
    ).run(g1After.group_uid, refMp4);

    const harvestRes = await app.inject({
      method: "POST",
      url: "/api/takes/P23_TAKE_HARVEST_1/harvest-frame",
      payload: { timecodeSec: 1.5, scope: "global", category: "video_frame" },
    });
    expect(harvestRes.statusCode).toBe(200);
    const harvestJson = harvestRes.json() as {
      timecodeSec: number;
      asset: { asset_layer: string; rel_path: string | null; file_md5: string | null };
    };
    expect(harvestJson.timecodeSec).toBe(1.5);
    expect(harvestJson.asset.asset_layer).toBe("derived");
    expect(Boolean(harvestJson.asset.file_md5)).toBe(true);
    expect(Boolean(harvestJson.asset.rel_path)).toBe(true);
    expect(fs.existsSync(path.join(p23ProjectDir, harvestJson.asset.rel_path!))).toBe(true);

    // 7. Delete template
    const delTplRes = await app.inject({
      method: "DELETE",
      url: `/api/creative/templates/${savedTpl.template_uid}`,
    });
    expect(delTplRes.statusCode).toBe(200);
  });

  it("supports project script library (.docx + scene-prefix 1-1/2-1 splitting), episode combo creation, batch video import & creative batch lock_ready", async () => {
    const zlib = await import("node:zlib");
    const { getFfmpegBinary } = await import("../orchestrator/auto-editor.js");
    const { parseFullScriptIntoEpisodes, buildSelectedEpisodesPromptText } = await import(
      "../orchestrator/script-library.js"
    );
    const { execFileSync } = await import("node:child_process");

    // 1. Verify Chinese header parser directly
    const explicitParsed = parseFullScriptIntoEpisodes(
      "第1集 开篇\n林晚走进房间。\n\n第十二集 真相大白\n顾沉掏出证据！",
    );
    expect(explicitParsed.parseMode).toBe("explicit_header");
    expect(explicitParsed.episodes.length).toBe(2);
    expect(explicitParsed.episodes[1].episode_num).toBe(12);

    // 2. Build a real minimal DEFLATE-compressed .docx buffer (ZIP) containing a 3-ep scene-prefix script
    const scriptBody = [
      "1-1 日 外 咖啡厅门口",
      "人物：林晚、顾沉",
      "林晚把咖啡泼在顾沉西装上：我们退婚！",
      "",
      "2-1 夜 外 皇家天空酒店门口",
      "人物：梅拉蒂、阿尔坎",
      "阿尔坎冷笑：真相马上揭穿！",
      "2-2 夜 内 宴会大厅",
      "梅拉蒂震惊质问：你竟然背叛我！",
      "",
      "3-1 日 内 总裁办公室",
      "人物：顾沉、助理",
      "顾沉冷声道：全部资产已经冻结！",
    ].join("\n");

    const xmlEscaped = scriptBody
      .split("\n")
      .map((line) => `<w:p><w:r><w:t>${line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</w:t></w:r></w:p>`)
      .join("");
    const docXml = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${xmlEscaped}</w:body></w:document>`,
      "utf-8",
    );
    const compressed = zlib.deflateRawSync(docXml);
    const fileNameBuf = Buffer.from("word/document.xml", "utf-8");

    const lfh = Buffer.alloc(30 + fileNameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(docXml.length, 22);
    lfh.writeUInt16LE(fileNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    fileNameBuf.copy(lfh, 30);

    const cdhOffset = lfh.length + compressed.length;
    const cdh = Buffer.alloc(46 + fileNameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(docXml.length, 24);
    cdh.writeUInt16LE(fileNameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(0, 42);
    fileNameBuf.copy(cdh, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdh.length, 12);
    eocd.writeUInt32LE(cdhOffset, 16);

    const docxBuf = Buffer.concat([lfh, compressed, cdh, eocd]);

    // 3. Create project & import .docx into script-library
    const nasPsl = path.join(tmpRoot, "nas_psl_batch");
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PSL",
        project_name: "剧本分集与批量视频测试",
        nas_root_path: nasPsl,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });
    expect(createProj.statusCode).toBe(200);

    const importRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSL/script-library/import",
      payload: { docxBase64: docxBuf.toString("base64"), filename: "全集.docx" },
    });
    expect(importRes.statusCode).toBe(200);
    const importJson = importRes.json() as {
      parseMode: string;
      totalEpisodes: number;
      episodes: Array<{ episode_num: number; episode_label: string; scene_count: number; characters_json: string; hook_score: number }>;
    };
    expect(importJson.parseMode).toBe("scene_prefix");
    expect(importJson.totalEpisodes).toBe(3);
    expect(importJson.episodes[1].episode_label).toBe("第02集");
    expect(importJson.episodes[1].scene_count).toBe(2);
    expect(importJson.episodes[1].characters_json).toContain("梅拉蒂");
    expect(importJson.episodes[1].hook_score).toBeGreaterThanOrEqual(40);

    const listLibRes = await app.inject({ method: "GET", url: "/api/projects/PSL/script-library" });
    expect(listLibRes.statusCode).toBe(200);
    expect((listLibRes.json() as unknown[]).length).toBe(3);

    // 4. Verify selected-episode isolation
    const isolatedPrompt = buildSelectedEpisodesPromptText(db, "PSL", [1, 3], 12000);
    expect(isolatedPrompt).toContain("第01集");
    expect(isolatedPrompt).toContain("第03集");
    expect(isolatedPrompt).not.toContain("皇家天空酒店门口");

    // 5. Batch create creatives from script episode combinations
    const comboCreateRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSL/script-library/batch-create-from-combos",
      payload: {
        categoryId: "drama_promo",
        combos: [
          { title: "单集高光2", episode_nums: [2], strategy_label: "单点爆破", suggested_hook: "酒店对峙" },
          { title: "跨集1+3", episode_nums: [1, 3], strategy_label: "首尾反转" },
        ],
      },
    });
    expect(comboCreateRes.statusCode).toBe(200);
    const comboJson = comboCreateRes.json() as {
      ok: boolean;
      created: Array<{ ep_uid: string; blueprint_json: string }>;
    };
    expect(comboJson.ok).toBe(true);
    expect(comboJson.created.length).toBe(2);
    const bp2 = JSON.parse(comboJson.created[1].blueprint_json) as {
      selected_episode_nums?: number[];
      script_source_text?: string;
      target_total_seconds?: number;
    };
    expect(bp2.selected_episode_nums).toEqual([1, 3]);
    expect(bp2.target_total_seconds).toBe(35);
    expect(bp2.script_source_text).toContain("第01集");
    expect(bp2.script_source_text).not.toContain("皇家天空酒店门口");

    // 6. Batch create video creative tasks from a folder of MP4 files + run creative batch lock_ready
    const vidDir = path.join(tmpRoot, "batch_videos_folder");
    fs.mkdirSync(vidDir, { recursive: true });
    const ff = getFfmpegBinary();
    for (const fname of ["v01_开场.mp4", "v02_反转.mp4"]) {
      execFileSync(ff, [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=240x320:d=3:r=24",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        path.join(vidDir, fname),
      ]);
    }

    const batchVidRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSL/creatives/batch-video",
      payload: {
        folderPath: vidDir,
        category_id: "drama_promo",
        autoSegment: true,
        autoAnalyze: false,
      },
    });
    expect(batchVidRes.statusCode).toBe(200);
    const batchVidJson = batchVidRes.json() as {
      ok: boolean;
      createdCount: number;
      segmentedCount: number;
      epUids: string[];
      results: Array<{ ok: boolean; segments_count?: number }>;
    };
    expect(batchVidJson.ok).toBe(true);
    expect(batchVidJson.createdCount).toBe(2);
    expect(batchVidJson.segmentedCount).toBe(2);
    expect(batchVidJson.epUids.length).toBe(2);
    expect(batchVidJson.results.every((r) => r.ok && (r.segments_count || 0) >= 1)).toBe(true);

    // Add 1 clean draw_group per video creative task, then test batch-run mode: "lock_ready"
    for (const epUid of batchVidJson.epUids) {
      const addG = await app.inject({
        method: "POST",
        url: `/api/episodes/${epUid}/groups/add`,
        payload: { seconds: 5, video_mode: "first_frame", prompt_text: "特写镜头光影流动质感" },
      });
      expect(addG.statusCode).toBe(200);
    }

    const batchRunRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSL/creative/batch-run",
      payload: {
        mode: "lock_ready",
        epUids: batchVidJson.epUids,
        waitForCompletion: true,
      },
    });
    expect(batchRunRes.statusCode).toBe(200);
    const runJson = batchRunRes.json() as {
      status: string;
      completed_items: number;
      items: Array<{ status: string }>;
    };
    expect(runJson.status).toBe("COMPLETED");
    expect(runJson.completed_items).toBe(2);
    expect(runJson.items.every((i) => i.status === "DONE")).toBe(true);

    const statusRes = await app.inject({ method: "GET", url: "/api/projects/PSL/creative/batch-status" });
    expect(statusRes.statusCode).toBe(200);
    expect((statusRes.json() as { latest: { status: string } }).latest.status).toBe("COMPLETED");

    for (const epUid of batchVidJson.epUids) {
      const epRow = db.prepare("SELECT current_gate FROM episodes WHERE ep_uid = ?").get(epUid) as { current_gate: string };
      expect(epRow.current_gate).toBe("STAGE_2_PROMPTS_LOCKED");
    }

    const delLibRes = await app.inject({ method: "DELETE", url: "/api/projects/PSL/script-library" });
    expect(delLibRes.statusCode).toBe(200);
    expect(delLibRes.json().deleted).toBe(3);
  });

  it("formats concise Codex CLI errors without echoed prompt leaks and auto-overrides retired Codex models via models_cache.json", async () => {
    const { formatCodexExecError } = await import("../workers/skill-runner.js");
    const { resolveEffectiveCodexModel, readCodexConfig } = await import("../orchestrator/studio-settings.js");

    const hugePromptNoise = "剧情长文本背景".repeat(2500);
    const fakeStderr = [
      "2026-12-23T15:19:05Z ERROR codex_core::session::session: failed to load skill bad/SKILL.md",
      `user\n${hugePromptNoise}`,
      "ERROR: The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
    ].join("\n");

    const formatted = formatCodexExecError(1, fakeStderr, "", "codex exec");
    expect(formatted.length).toBeLessThanOrEqual(420);
    expect(formatted).not.toContain("剧情长文本背景");
    expect(formatted).toContain("gpt-5.6-sol");
    expect(formatted).toContain("ChatGPT 账号");

    const codexDir = path.join(tmpRoot, "fake_codex_home");
    fs.mkdirSync(codexDir, { recursive: true });
    const cfgPath = path.join(codexDir, "config.toml");
    fs.writeFileSync(cfgPath, 'model = "gpt-5.6-sol"\nmodel_reasoning_effort = "low"\n', "utf-8");
    fs.writeFileSync(
      path.join(codexDir, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list" },
          { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list" },
          { slug: "hidden-exp", display_name: "Hidden", visibility: "hide" },
        ],
      }),
      "utf-8",
    );

    const resolved = resolveEffectiveCodexModel(cfgPath);
    expect(resolved.configuredModel).toBe("gpt-5.6-sol");
    expect(resolved.overrideModel).toBe("gpt-5.6-luna");
    expect(resolved.availableListSlugs).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);

    const cfgInfo = readCodexConfig(cfgPath);
    expect(cfgInfo.presets[0].id).toBe("gpt-6-luna");
    expect(cfgInfo.presets[1].id).toBe("gpt-5.6-luna");
    expect(cfgInfo.presets.some((p) => p.id === "hidden-exp")).toBe(false);
  });

  it("supports 3-frame storyboard strips, ASR segment alignment, beat patch, lock-free draw dryRun, and matrix fission dryRun", async () => {
    const { alignTranscriptToSegments } = await import("../workers/local-asr.js");

    // 1. Local AI tools discovery endpoint
    const toolsRes = await app.inject({ method: "GET", url: "/api/system/local-ai-tools" });
    expect(toolsRes.statusCode).toBe(200);
    const toolsJson = toolsRes.json() as {
      asr: { pythonAvailable: boolean };
      ollama: { running: boolean; visionModels: string[] };
      cli: { codexAvailable: boolean; dreaminaAvailable: boolean };
    };
    expect(typeof toolsJson.asr.pythonAvailable).toBe("boolean");
    expect(typeof toolsJson.ollama.running).toBe("boolean");
    expect(typeof toolsJson.cli.dreaminaAvailable).toBe("boolean");

    // 2. Align ASR cues onto shot time ranges
    const aligned = alignTranscriptToSegments(
      [
        { start: 0.2, end: 2.1, text: "前三秒高能开场！" },
        { start: 2.6, end: 4.8, text: "立刻反转打脸全场。" },
      ],
      [
        { start_sec: 0, end_sec: 2.5 },
        { start_sec: 2.5, end_sec: 5.0 },
      ],
    );
    expect(aligned).toEqual(["前三秒高能开场！", "立刻反转打脸全场。"]);

    // 3. Create creative project, register 2 reference assets, synthesize 3s video & segment with skipAsr
    const nasFission = path.join(tmpRoot, "nas_fission");
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "FIS1",
        project_name: "裂变与拉片测试",
        nas_root_path: nasFission,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });
    expect(createRes.statusCode).toBe(200);

    const ff = findFfmpeg();
    const img1 = path.join(tmpRoot, "char_a.png");
    const img2 = path.join(tmpRoot, "char_b.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", img1]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", img2]);

    const a1 = registerAssetFile(db, {
      project_code: "FIS1",
      category: "character",
      filename: "女主.png",
      base64Data: fs.readFileSync(img1).toString("base64"),
    }).asset;
    const a2 = registerAssetFile(db, {
      project_code: "FIS1",
      category: "character",
      filename: "模特甲.png",
      base64Data: fs.readFileSync(img2).toString("base64"),
    }).asset;

    const epRes = await app.inject({
      method: "POST",
      url: "/api/projects/FIS1/creatives",
      payload: { title: "矩阵测试单", category_id: "drama_promo", source_type: "VIDEO_REMIX" },
    });
    expect(epRes.statusCode).toBe(200);
    const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

    const refVid = path.join(tmpRoot, "ref_strip_test.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=purple:s=240x320:d=3:r=24",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      refVid,
    ]);
    const segRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/reference-video`,
      payload: { videoPath: refVid, skipAsr: true },
    });
    expect(segRes.statusCode).toBe(200);
    const segMeta = (segRes.json() as {
      analysis_meta: {
        asr_status?: string;
        segments: Array<{ end_frame_path?: string; storyboard_strip_path?: string }>;
      };
    }).analysis_meta;
    expect(segMeta.asr_status).toBe("skipped");
    expect(segMeta.segments.length).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(segMeta.segments[0].end_frame_path || "")).toBe(true);
    expect(fs.existsSync(segMeta.segments[0].storyboard_strip_path || "")).toBe(true);

    // 4. Add 2 shots & update beat via PATCH /creative/beat/:gid (remain human_locked = 0 initially)
    const bindings1 = JSON.stringify([
      { name: "女主", tag: a1.tag_name, duty: "主体人物", asset_uid: a1.asset_uid },
    ]);
    await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/groups/add`,
      payload: { seconds: 10, video_mode: "multimodal_ref", prompt_text: "特写 @女主 雨中转身", bindings_json: bindings1 },
    });
    await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/groups/add`,
      payload: { seconds: 10, video_mode: "multimodal_ref", prompt_text: "近景 @女主 甩出协议", bindings_json: bindings1 },
    });

    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/episodes/${epUid}/creative/beat/G1`,
      payload: {
        title: "开场雨夜暴击",
        visual_desc: "暴雨中女主回头特写",
        camera_move: "极速推进",
        audio_narration: "你凭什么开除我？",
        seconds: 10,
        prompt_text: "极速推进特写 @女主 雨中冷笑",
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const updatedG1 = patchRes.json() as { prompt_text: string; human_locked: number };
    expect(updatedG1.prompt_text).toBe("极速推进特写 @女主 雨中冷笑");

    // 5. Lock-free draw/start dryRun on creative episode (even with human_locked = 0)
    db.prepare("UPDATE draw_groups SET human_locked = 0 WHERE ep_uid = ?").run(epUid);
    const drawDryRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/draw/start`,
      payload: { dryRun: true },
    });
    expect(drawDryRes.statusCode).toBe(200);
    const drawDryJson = drawDryRes.json() as { ok: boolean; results: Array<{ ok: boolean }> };
    expect(drawDryJson.ok).toBe(true);
    expect(drawDryJson.results.length).toBe(2);
    expect(drawDryJson.results.every((r) => r.ok)).toBe(true);

    // 6. Dreamina Matrix Fission dryRun (2 variants x 2 shots = 4 cells with asset swap & shared asset upload)
    const matrixRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/dreamina/matrix-push`,
      payload: {
        mode: "stage_only",
        dryRun: true,
        variants: [
          { name: "原版", replacements: [] },
          { name: "换模特甲版", replacements: [{ fromTag: "@女主", toAssetUid: a2.asset_uid }] },
        ],
      },
    });
    expect(matrixRes.statusCode).toBe(200);
    const matrixJson = matrixRes.json() as {
      ok: boolean;
      uploadedAssetsCount: number;
      totalNodes: number;
      succeededNodes: number;
      results: Array<{ variantName: string; gid: string; promptText: string; refNodeIds: string[]; status: string }>;
    };
    expect(matrixJson.ok).toBe(true);
    expect(matrixJson.totalNodes).toBe(4);
    expect(matrixJson.succeededNodes).toBe(4);
    expect(matrixJson.uploadedAssetsCount).toBe(2);
    expect(matrixJson.results[0].promptText).toContain("{{node:dry_node_女主}}");
    expect(matrixJson.results[0].refNodeIds).toEqual(["dry_node_女主"]);
    expect(matrixJson.results[2].variantName).toBe("换模特甲版");
    expect(matrixJson.results[2].promptText).toContain("{{node:dry_node_模特甲}}");
    expect(matrixJson.results[2].promptText).not.toContain("dry_node_女主");
    expect(matrixJson.results[2].refNodeIds).toEqual(["dry_node_模特甲"]);
  });

  it("populates abs_path on project global_assets, streams cached FFmpeg thumbnails, recursively links nested category dirs, and supports asset category update + safe DB-only delete", async () => {
    const ff = findFfmpeg();
    const nasExtProj = path.join(tmpRoot, "nas_ext_links");
    const extRoot = path.join(tmpRoot, "external_art_assets");
    const charDir = path.join(extRoot, "人物资产", "女一");
    const sceneDir = path.join(extRoot, "场景资产");
    const prodDir = path.join(extRoot, "商品图");
    fs.mkdirSync(charDir, { recursive: true });
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.mkdirSync(prodDir, { recursive: true });

    const charImg = path.join(charDir, "玛丽莎-高定.png");
    const sceneImg = path.join(sceneDir, "豪宅走廊.png");
    const prodImg = path.join(prodDir, "精华液主图.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=512x512", "-frames:v", "1", charImg]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=512x512", "-frames:v", "1", sceneImg]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=yellow:s=512x512", "-frames:v", "1", prodImg]);

    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "LNK2",
        project_name: "递归资产链接与缩略图测试",
        nas_root_path: nasExtProj,
        workspace_mode: "creative",
        total_episodes: 0,
      },
    });

    const linkRes = await app.inject({
      method: "POST",
      url: "/api/projects/LNK2/assets/link-dir",
      payload: { dir_path: extRoot, default_category: "auto", recursive: true },
    });
    expect(linkRes.statusCode).toBe(200);
    const linkJson = linkRes.json() as {
      linkedGlobalCount: number;
      categoryCounts: Record<string, number>;
    };
    expect(linkJson.linkedGlobalCount).toBe(3);
    expect(linkJson.categoryCounts.character).toBe(1);
    expect(linkJson.categoryCounts.scene).toBe(1);
    expect(linkJson.categoryCounts.product).toBe(1);

    // GET /api/projects/:code must attach abs_path on every global_asset
    const projRes = await app.inject({ method: "GET", url: "/api/projects/LNK2" });
    expect(projRes.statusCode).toBe(200);
    const projJson = projRes.json() as {
      global_assets: Array<{ asset_uid: string; tag_name: string; category: string; abs_path: string | null }>;
    };
    expect(projJson.global_assets.length).toBe(3);
    expect(projJson.global_assets.every((a) => Boolean(a.abs_path) && fs.existsSync(a.abs_path!))).toBe(true);

    const marissa = projJson.global_assets.find((a) => a.tag_name === "@玛丽莎-高定")!;
    expect(marissa.category).toBe("character");

    // GET /api/media?path=...&thumb=1 returns 200 image/jpeg thumbnail
    const thumbRes = await app.inject({
      method: "GET",
      url: `/api/media?path=${encodeURIComponent(marissa.abs_path!)}&thumb=1`,
    });
    expect(thumbRes.statusCode).toBe(200);
    expect(thumbRes.headers["content-type"]).toBe("image/jpeg");
    expect(thumbRes.rawPayload.length).toBeGreaterThan(100);

    // PATCH /api/assets/:uid updates category safely
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/assets/${encodeURIComponent(marissa.asset_uid)}`,
      payload: { category: "style_ref" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect((patchRes.json() as { category: string; abs_path: string | null }).category).toBe("style_ref");
    expect((patchRes.json() as { abs_path: string | null }).abs_path).toBe(path.resolve(charImg));

    // DELETE /api/assets/:uid deletes DB record ONLY, keeping external file intact
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/assets/${encodeURIComponent(marissa.asset_uid)}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(1);
    expect(fs.existsSync(charImg)).toBe(true);

    const afterProjRes = await app.inject({ method: "GET", url: "/api/projects/LNK2" });
    expect((afterProjRes.json() as { global_assets: unknown[] }).global_assets.length).toBe(2);
  });

  it("supports two-stage creative flow: storyboard draft review/editing followed by Seedance prompt compilation (full & single-shot)", async () => {
    const ff = findFfmpeg();
    const nasTwo = path.join(tmpRoot, "nas_twostage");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "TWO1",
        project_name: "分镜后提示词测试",
        nas_root_path: nasTwo,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });

    const assetImg = path.join(tmpRoot, "marissa.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=pink:s=64x64", "-frames:v", "1", assetImg]);
    const marissa = registerAssetFile(db, {
      project_code: "TWO1",
      category: "character",
      filename: "玛丽莎-真丝睡袍.png",
      base64Data: fs.readFileSync(assetImg).toString("base64"),
    }).asset;

    const epRes = await app.inject({
      method: "POST",
      url: "/api/projects/TWO1/creatives",
      payload: { title: "两段式分镜校准测试", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    expect(epRes.statusCode).toBe(200);
    const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

    // 1. Save storyboard-only blueprint (simulating Stage 2 output)
    const sbSaved = saveBlueprintAndGroups(
      db,
      epUid,
      {
        category_id: "drama_promo",
        source_type: "MANUAL_BRIEF",
        title: "两段式分镜校准测试",
        hook: "前3秒豪宅暴雨冲突",
        style_dna: "电影冷暖对比光影",
        beats: [
          {
            gid: "G1",
            seconds: 10,
            title: "初始分镜1",
            visual_desc: "初始画面描述1",
            camera_move: "慢推",
            audio_narration: "初始旁白1",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
          {
            gid: "G2",
            seconds: 10,
            title: "初始分镜2",
            visual_desc: "初始画面描述2",
            camera_move: "跟拍",
            audio_narration: "",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [marissa.tag_name],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );

    expect(sbSaved.blueprint.stage).toBe("STORYBOARD_DRAFT");
    expect(sbSaved.groups.length).toBe(2);
    expect(sbSaved.groups.every((g) => g.prompt_text === "" && g.human_locked === 0)).toBe(true);

    // 2. User edits G1 storyboard during Stage 3A correction
    const updatedBindings = JSON.stringify([
      { name: "玛丽莎-真丝睡袍", tag: marissa.tag_name, duty: "character", asset_uid: marissa.asset_uid },
    ]);
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/api/episodes/${epUid}/creative/beat/G1`,
      payload: {
        title: "用户校正标题1",
        visual_desc: "用户修改后的暴雨门口对峙动作",
        camera_move: "极速急推",
        audio_narration: "你们谁敢动我？",
        seconds: 15,
        bindings_json: updatedBindings,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const g1AfterPatch = patchRes.json() as { prompt_text: string; shots_json: string; human_locked: number; seconds: number };
    expect(g1AfterPatch.prompt_text).toBe("");
    expect(g1AfterPatch.human_locked).toBe(0);
    expect(g1AfterPatch.seconds).toBe(15);
    expect(g1AfterPatch.shots_json).toContain("用户修改后的暴雨门口对峙动作");

    // 3. Compile all prompts from edited storyboard (dryRun) -> prompts reflect edited content + gate transitions
    const compileAllRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dryRun: true },
    });
    expect(compileAllRes.statusCode).toBe(200);
    const compileAllJson = compileAllRes.json() as {
      ok: boolean;
      compiledCount: number;
      check: { errors: string[]; warnings: string[]; groups: Array<{ id: string; seconds: number }> };
      blueprint: { stage: string; beats: Array<{ gid: string; visual_desc: string }> };
      groups: Array<{ gid: string; prompt_text: string }>;
    };
    expect(compileAllJson.ok).toBe(true);
    expect(compileAllJson.compiledCount).toBe(2);
    expect(compileAllJson.check.errors).toEqual([]);
    expect(compileAllJson.check.groups.length).toBe(2);
    expect(compileAllJson.blueprint.stage).toBe("PROMPTS_READY");
    expect(compileAllJson.blueprint.beats[0].visual_desc).toBe("用户修改后的暴雨门口对峙动作");
    expect(compileAllJson.groups[0].prompt_text).toContain("【G1｜15秒｜9:16】");
    expect(compileAllJson.groups[0].prompt_text).toContain("【画面风格与环境】");
    expect(compileAllJson.groups[0].prompt_text).toContain("【参考绑定】");
    expect(compileAllJson.groups[0].prompt_text).toContain("【本场空间站位】");
    expect(compileAllJson.groups[0].prompt_text).toContain("【人物声音】");
    expect(compileAllJson.groups[0].prompt_text).toContain("【逐镜画面与声音】");
    expect(compileAllJson.groups[0].prompt_text).toContain("镜头位置：");
    expect(compileAllJson.groups[0].prompt_text).toContain("运镜：");
    expect(compileAllJson.groups[0].prompt_text).toContain("表演：");
    expect(compileAllJson.groups[0].prompt_text).toContain("【结束状态】");
    expect(compileAllJson.groups[0].prompt_text).toContain("用户修改后的暴雨门口对峙动作");
    expect(compileAllJson.groups[0].prompt_text).toContain(marissa.tag_name);
    expect(compileAllJson.groups[0].prompt_text).toContain("极速急推");
    expect(compileAllJson.groups[0].prompt_text).toContain("你们谁敢动我？");

    const epRow = db.prepare("SELECT current_gate FROM episodes WHERE ep_uid = ?").get(epUid) as { current_gate: string };
    expect(epRow.current_gate).toBe("STAGE_2_PROMPTS_LOCKED");

    // 4. Customize G2 prompt manually, then recompile ONLY G1 -> G2 manual prompt stays untouched
    await app.inject({
      method: "PATCH",
      url: `/api/episodes/${epUid}/creative/beat/G2`,
      payload: { prompt_text: "手动精修G2提示词-保持不变" },
    });
    await app.inject({
      method: "PATCH",
      url: `/api/episodes/${epUid}/creative/beat/G1`,
      payload: { visual_desc: "G1再次修改的新动作" },
    });
    const recompileOneRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { gids: ["G1"], dryRun: true },
    });
    expect(recompileOneRes.statusCode).toBe(200);
    const recompileOneJson = recompileOneRes.json() as {
      compiledCount: number;
      groups: Array<{ gid: string; prompt_text: string }>;
    };
    expect(recompileOneJson.compiledCount).toBe(1);
    expect(recompileOneJson.groups[0].prompt_text).toContain("G1再次修改的新动作");
    expect(recompileOneJson.groups[1].prompt_text).toBe("手动精修G2提示词-保持不变");
  });

  it("supports Role Casting Map: exact-name auto-match, AI pre-selection with cross-drama fallback, manual mapping API, and cn.34 prompt compilation", async () => {
    const ff = findFfmpeg();
    const nasCast = path.join(tmpRoot, "nas_casting");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "CAST1",
        project_name: "角色选角与AI预选测试",
        nas_root_path: nasCast,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });

    const imgA = path.join(tmpRoot, "cast_marissa.png");
    const imgB = path.join(tmpRoot, "cast_frank.png");
    const imgExact = path.join(tmpRoot, "cast_somi_exact.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", imgA]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", imgB]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", imgExact]);

    const marissa = registerAssetFile(db, {
      project_code: "CAST1",
      category: "character",
      filename: "玛丽莎-连衣裙配羊绒披肩.png",
      base64Data: fs.readFileSync(imgA).toString("base64"),
    }).asset;
    const frank = registerAssetFile(db, {
      project_code: "CAST1",
      category: "character",
      filename: "弗兰克-高定西装.png",
      base64Data: fs.readFileSync(imgB).toString("base64"),
    }).asset;

    // 1. Storyboard characters (梅拉蒂 / 赫尔曼) have NO same-name assets in CAST1
    const ep1Res = await app.inject({
      method: "POST",
      url: "/api/projects/CAST1/creatives",
      payload: {
        title: "跨剧角色选角测试",
        category_id: "drama_promo",
        source_type: "SCRIPT_EXTEND",
      },
    });
    expect(ep1Res.statusCode).toBe(200);
    const ep1 = ep1Res.json() as { ep_uid: string };

    saveBlueprintAndGroups(
      db,
      ep1.ep_uid,
      {
        category_id: "drama_promo",
        source_type: "SCRIPT_EXTEND",
        title: "跨剧角色选角测试",
        hook: "酒店走廊拦截反转",
        style_dna: "电影感写实光影",
        beats: [
          {
            gid: "G1",
            seconds: 10,
            title: "酒店走廊逃跑",
            visual_desc: "人物：梅拉蒂\n梅拉蒂穿着服务员裙装仓皇跑入酒店走廊。",
            camera_move: "跟拍急推",
            audio_narration: "放开我！",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
          {
            gid: "G2",
            seconds: 10,
            title: "走廊拦截对峙",
            visual_desc: "人物：梅拉蒂、赫尔曼\n赫尔曼在包间门口伸手拦住梅拉蒂去路。",
            camera_move: "中景对峙",
            audio_narration: "今晚谁也别想走！",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );

    // 2. auto-cast with allowCrossDramaFallback = false -> detects roles as unmatched
    const strictCastRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${ep1.ep_uid}/creative/auto-cast`,
      payload: { allowCrossDramaFallback: false, applyToGroups: true, dryRun: true },
    });
    expect(strictCastRes.statusCode).toBe(200);
    const strictJson = strictCastRes.json() as {
      ok: boolean;
      casting: Array<{ role_name: string; asset_uid: string | null; match_source: string }>;
    };
    expect(strictJson.ok).toBe(true);
    expect(strictJson.casting.length).toBeGreaterThanOrEqual(2);
    expect(strictJson.casting.every((c) => c.asset_uid === null && c.match_source === "unmatched")).toBe(true);

    // 3. auto-cast with allowCrossDramaFallback = true -> AI pre-selects cross-drama actors
    const autoCastRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${ep1.ep_uid}/creative/auto-cast`,
      payload: { allowCrossDramaFallback: true, applyToGroups: true, dryRun: true },
    });
    expect(autoCastRes.statusCode).toBe(200);
    const autoJson = autoCastRes.json() as {
      ok: boolean;
      casting: Array<{ role_name: string; asset_uid: string | null; asset_tag: string | null; match_source: string }>;
    };
    expect(autoJson.ok).toBe(true);
    const melatiAuto = autoJson.casting.find((c) => c.role_name === "梅拉蒂");
    const hermanAuto = autoJson.casting.find((c) => c.role_name === "赫尔曼");
    expect(melatiAuto?.asset_uid).toBeTruthy();
    expect(hermanAuto?.asset_uid).toBeTruthy();
    expect(melatiAuto?.match_source).toBe("ai_semantic");

    // 4. User manually refines casting via PUT /creative/casting (梅拉蒂 in G1+G2, 赫尔曼 in G2 only)
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/episodes/${ep1.ep_uid}/creative/casting`,
      payload: {
        casting: [
          {
            role_name: "梅拉蒂",
            role_type: "character",
            role_desc: "女主",
            gids: ["G1", "G2"],
            asset_uid: marissa.asset_uid,
            asset_tag: marissa.tag_name,
            match_source: "manual",
          },
          {
            role_name: "赫尔曼",
            role_type: "character",
            role_desc: "反派主管",
            gids: ["G2"],
            asset_uid: frank.asset_uid,
            asset_tag: frank.tag_name,
            match_source: "manual",
          },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);
    const putJson = putRes.json() as {
      ok: boolean;
      groups: Array<{ gid: string; bindings_json: string }>;
      blueprint: { role_casting?: Array<{ role_name: string; asset_tag?: string | null }> };
    };
    expect(putJson.ok).toBe(true);
    expect(putJson.blueprint.role_casting?.length).toBe(2);
    const g1Bindings = JSON.parse(putJson.groups[0].bindings_json) as Array<{ name: string; tag: string }>;
    const g2Bindings = JSON.parse(putJson.groups[1].bindings_json) as Array<{ name: string; tag: string }>;
    expect(g1Bindings).toHaveLength(1);
    expect(g1Bindings[0]).toMatchObject({ name: "梅拉蒂", tag: marissa.tag_name });
    expect(g2Bindings).toHaveLength(2);
    expect(g2Bindings.map((b) => b.name)).toEqual(["梅拉蒂", "赫尔曼"]);

    // 5. Compile prompts -> 【参考绑定】 preserves script role name in col 1 and real @tag in col 2, 0 submit_check errors
    const compileRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${ep1.ep_uid}/creative/compile-prompts`,
      payload: { dryRun: true },
    });
    expect(compileRes.statusCode).toBe(200);
    const compileJson = compileRes.json() as {
      ok: boolean;
      check: { errors: string[] };
      groups: Array<{ gid: string; prompt_text: string }>;
    };
    expect(compileJson.ok).toBe(true);
    expect(compileJson.check.errors).toEqual([]);
    expect(compileJson.groups[0].prompt_text).toContain(`梅拉蒂｜${marissa.tag_name}｜`);
    expect(compileJson.groups[1].prompt_text).toContain(`梅拉蒂｜${marissa.tag_name}｜`);
    expect(compileJson.groups[1].prompt_text).toContain(`赫尔曼｜${frank.tag_name}｜`);

    // 6. Same-name exact match during saveBlueprintAndGroups (storyboardOnly: true)
    const somi = registerAssetFile(db, {
      project_code: "CAST1",
      category: "character",
      filename: "苏米-职场风衣.png",
      base64Data: fs.readFileSync(imgExact).toString("base64"),
    }).asset;
    const epExactRes = await app.inject({
      method: "POST",
      url: "/api/projects/CAST1/creatives",
      payload: {
        title: "同名资产自动直配测试",
        category_id: "drama_promo",
        source_type: "MANUAL_BRIEF",
      },
    });
    expect(epExactRes.statusCode).toBe(200);
    const epExact = epExactRes.json() as { ep_uid: string };
    const exactSaved = saveBlueprintAndGroups(
      db,
      epExact.ep_uid,
      {
        category_id: "drama_promo",
        source_type: "MANUAL_BRIEF",
        title: "同名资产自动直配测试",
        hook: "苏米霸气回归",
        style_dna: "冷色调电影风",
        beats: [
          {
            gid: "G1",
            seconds: 10,
            title: "苏米推门进场",
            visual_desc: "苏米冷冷推开包间大门，目光锐利。",
            camera_move: "推镜特写",
            audio_narration: "",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );
    expect(exactSaved.blueprint.role_casting?.[0]).toMatchObject({
      role_name: "苏米",
      asset_uid: somi.asset_uid,
      asset_tag: somi.tag_name,
      match_source: "exact_name",
    });
    const exactG1Bindings = JSON.parse(exactSaved.groups[0].bindings_json) as Array<{ name: string; tag: string }>;
    expect(exactG1Bindings[0]).toMatchObject({ name: "苏米", tag: somi.tag_name });
  });

  it("prevents same-prefix face collision in auto-cast, keeps text-only missing roles clean in prompts, and generates missing assets via Dreamina CLI", async () => {
    const ff = findFfmpeg();
    const nasColl = path.join(tmpRoot, "nas_collision_cli");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "MISS1",
        project_name: "防撞脸与缺失生图测试",
        nas_root_path: nasColl,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });

    const img1 = path.join(tmpRoot, "miss_m1.png");
    const img2 = path.join(tmpRoot, "miss_m2.png");
    const img3 = path.join(tmpRoot, "miss_f1.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", img1]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=pink:s=64x64", "-frames:v", "1", img2]);
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", img3]);

    // 2 variants sharing @玛丽莎 prefix + 1 distinct male @弗兰克
    registerAssetFile(db, {
      project_code: "MISS1",
      category: "character",
      filename: "玛丽莎-连衣裙.png",
      base64Data: fs.readFileSync(img1).toString("base64"),
    });
    registerAssetFile(db, {
      project_code: "MISS1",
      category: "character",
      filename: "玛丽莎-风衣.png",
      base64Data: fs.readFileSync(img2).toString("base64"),
    });
    const frank = registerAssetFile(db, {
      project_code: "MISS1",
      category: "character",
      filename: "弗兰克-西装.png",
      base64Data: fs.readFileSync(img3).toString("base64"),
    }).asset;

    const epRes = await app.inject({
      method: "POST",
      url: "/api/projects/MISS1/creatives",
      payload: { title: "防撞脸与缺失补齐单", category_id: "drama_promo", source_type: "SCRIPT_EXTEND" },
    });
    expect(epRes.statusCode).toBe(200);
    const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

    saveBlueprintAndGroups(
      db,
      epUid,
      {
        category_id: "drama_promo",
        source_type: "SCRIPT_EXTEND",
        title: "防撞脸与缺失补齐单",
        hook: "三人同镜对峙",
        style_dna: "冷暖电影光影",
        beats: [
          {
            gid: "G1",
            seconds: 10,
            title: "三人对峙",
            visual_desc: "人物：梅拉蒂、苏米、赫尔曼\n梅拉蒂、苏米与赫尔曼在走廊对峙。",
            camera_move: "三人群像推进",
            audio_narration: "今晚必须给个说法。",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );

    // 1. Same-prefix anti-collision: at most 1 role in G1 gets @玛丽莎-*; remaining face stays unmatched
    const autoRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/auto-cast`,
      payload: { allowCrossDramaFallback: true, applyToGroups: true, dryRun: true },
    });
    expect(autoRes.statusCode).toBe(200);
    const autoJson = autoRes.json() as {
      ok: boolean;
      casting: Array<{ role_name: string; asset_tag: string | null; match_source: string }>;
    };
    const assignedPrefixes = autoJson.casting
      .map((c) => (c.asset_tag ? c.asset_tag.split(/[-_—·\s]/)[0] : null))
      .filter((p): p is string => Boolean(p));
    expect(new Set(assignedPrefixes).size).toBe(assignedPrefixes.length);
    const unmatchedCount = autoJson.casting.filter((c) => c.asset_tag === null).length;
    expect(unmatchedCount).toBe(1);

    // 2. Manual casting with bound character (赫尔曼 -> @弗兰克-西装) + text-only missing scene (VIP包间 -> null)
    const putRes = await app.inject({
      method: "PUT",
      url: `/api/episodes/${epUid}/creative/casting`,
      payload: {
        casting: [
          {
            role_name: "赫尔曼",
            role_type: "character",
            role_desc: "主角",
            gids: ["G1"],
            asset_uid: frank.asset_uid,
            asset_tag: frank.tag_name,
            match_source: "manual",
          },
          {
            role_name: "VIP包间",
            role_type: "scene",
            role_desc: "金黑奢华酒店走廊尽头包间",
            gids: ["G1"],
            asset_uid: null,
            asset_tag: null,
            match_source: "unmatched",
          },
        ],
      },
    });
    expect(putRes.statusCode).toBe(200);

    const compileTextOnlyRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dryRun: true },
    });
    expect(compileTextOnlyRes.statusCode).toBe(200);
    const compileTextOnlyJson = compileTextOnlyRes.json() as {
      ok: boolean;
      check: { errors: string[] };
      groups: Array<{ prompt_text: string }>;
    };
    expect(compileTextOnlyJson.check.errors).toEqual([]);
    expect(compileTextOnlyJson.groups[0].prompt_text).toContain(`赫尔曼｜${frank.tag_name}｜`);
    expect(compileTextOnlyJson.groups[0].prompt_text).not.toContain("无参考");

    // 3. Dreamina CLI generation for missing role/scene -> registers @VIP包间 globally, binds to G1, compiles cleanly
    const genRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/generate-missing-assets`,
      payload: { dryRun: true },
    });
    expect(genRes.statusCode).toBe(200);
    const genJson = genRes.json() as {
      ok: boolean;
      generatedCount: number;
      failedCount: number;
      results: Array<{ role_name: string; ok: boolean; asset_tag?: string }>;
      casting: Array<{ role_name: string; asset_tag: string | null }>;
    };
    expect(genJson.ok).toBe(true);
    expect(genJson.generatedCount).toBe(1);
    expect(genJson.failedCount).toBe(0);
    expect(genJson.results[0]).toMatchObject({ role_name: "VIP包间", ok: true, asset_tag: "@VIP包间" });
    expect(genJson.casting.find((c) => c.role_name === "VIP包间")?.asset_tag).toBe("@VIP包间");

    // Verify new asset appears in project's global_assets
    const projRes = await app.inject({ method: "GET", url: "/api/projects/MISS1" });
    const projJson = projRes.json() as { global_assets: Array<{ tag_name: string; category: string }> };
    expect(projJson.global_assets.some((a) => a.tag_name === "@VIP包间" && a.category === "scene")).toBe(true);

    // Recompile with generated asset -> VIP包间｜@VIP包间 appears in 【参考绑定】 and passes submit_check
    const compileAfterGenRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dryRun: true },
    });
    expect(compileAfterGenRes.statusCode).toBe(200);
    const compileAfterGenJson = compileAfterGenRes.json() as {
      check: { errors: string[] };
      groups: Array<{ prompt_text: string }>;
    };
    expect(compileAfterGenJson.check.errors).toEqual([]);
    expect(compileAfterGenJson.groups[0].prompt_text).toContain("VIP包间｜@VIP包间｜");
  });

  it("defaults creative categories to multimodal_ref >= 25s and compiles 25s & 30s groups cleanly through submit_check", async () => {
    const catRes = await app.inject({ method: "GET", url: "/api/creative/categories" });
    expect(catRes.statusCode).toBe(200);
    const cats = catRes.json() as Array<{
      id: string;
      default_shot_seconds: number;
      allowed_shot_seconds: number[];
      default_video_mode: string;
    }>;
    expect(cats.length).toBeGreaterThanOrEqual(3);
    for (const c of cats) {
      expect(c.default_shot_seconds).toBe(25);
      expect(c.allowed_shot_seconds).toContain(25);
      expect(c.allowed_shot_seconds).toContain(30);
      expect(c.default_video_mode).toBe("multimodal_ref");
    }

    const nasDur = path.join(tmpRoot, "nas_dur25");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "DUR25",
        project_name: "25秒时长校验测试",
        nas_root_path: nasDur,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });

    const epRes = await app.inject({
      method: "POST",
      url: "/api/projects/DUR25/creatives",
      payload: { title: "长时长25秒单", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    expect(epRes.statusCode).toBe(200);
    const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

    // Adding a shot with no explicit seconds uses default or saving 25s & 30s beats compiles cleanly
    saveBlueprintAndGroups(
      db,
      epUid,
      {
        category_id: "drama_promo",
        source_type: "MANUAL_BRIEF",
        title: "长时长25秒单",
        hook: "25秒超长一镜到底反转",
        style_dna: "电影胶片写实质感",
        beats: [
          {
            gid: "G1",
            seconds: 25,
            title: "25秒长镜开场",
            visual_desc: "奢华酒店大厅长镜头跟随推演，情绪层层递进到反转对峙。",
            camera_move: "稳定长镜跟随",
            audio_narration: "今晚这笔账，该算清楚了。",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
          {
            gid: "G2",
            seconds: 30,
            title: "30秒高潮终局",
            visual_desc: "总裁亮明身份逆转局势，全场震惊落幕。",
            camera_move: "缓推环绕特写",
            audio_narration: "我是这里的真正主人。",
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: [],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );

    const compileRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dryRun: true },
    });
    expect(compileRes.statusCode).toBe(200);
    const compileJson = compileRes.json() as {
      ok: boolean;
      check: { errors: string[]; groups: Array<{ id: string; seconds: number }> };
      groups: Array<{ gid: string; seconds: number; prompt_text: string }>;
    };
    expect(compileJson.ok).toBe(true);
    expect(compileJson.check.errors).toEqual([]);
    expect(compileJson.check.groups).toHaveLength(2);
    expect(compileJson.check.groups[0].seconds).toBe(25);
    expect(compileJson.check.groups[1].seconds).toBe(30);
    expect(compileJson.groups[0].prompt_text).toContain("【G1｜25秒｜9:16】");
    expect(compileJson.groups[1].prompt_text).toContain("【G2｜30秒｜9:16】");
  });

  it("syncs completed remote Dreamina canvas videos into PENDING local takes, promotes MAIN_V1, and skips duplicates on re-sync", async () => {
    const nasSync = path.join(tmpRoot, "nas_sync_canvas");
    const createProjRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PSYN",
        project_name: "Sync Canvas Test",
        root_dir: nasSync,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });
    expect(createProjRes.statusCode).toBe(200);

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSYN/creatives",
      payload: {
        title: "Remote Sync Creative",
        category_id: "drama_promo",
        source_type: "MANUAL_BRIEF",
      },
    });
    expect(crRes.statusCode).toBe(200);
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;

    const { groups } = saveBlueprintAndGroups(db, epUid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "Remote Sync Creative",
      hook: "开场悬念钩子",
      style_dna: "9:16竖屏短剧质感",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "豪华走廊悬疑开场",
          visual_desc: "主角站在走廊转角警惕四顾。",
          camera_move: "缓慢推进",
          audio_narration: "低沉心跳与环境风声。",
          keyframe_prompt: "",
          video_prompt: "【G1｜25秒｜9:16】\n【画面风格与环境】\n测试描述",
          bound_asset_tags: [],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    });
    expect(groups).toHaveLength(1);
    const g1 = groups[0];

    db.prepare("UPDATE episodes SET dreamina_canvas_id = ? WHERE ep_uid = ?").run("canvas_sync_mock_1", epUid);
    const pendingTakeUid = `${g1.group_uid}_take1`;
    db.prepare(
      `INSERT INTO video_takes (
         take_uid, group_uid, take_num, status, timeline_role, dreamina_node_id, rel_file_path
       ) VALUES (?, ?, 1, 'PENDING', 'STANDBY_TRACK', ?, NULL)`,
    ).run(pendingTakeUid, g1.group_uid, "node_mock_1");

    const ff = findFfmpeg();
    const mockMp4 = path.join(tmpRoot, "remote_mock_sync.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=navy:s=180x320:d=1.5",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      "1.5",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      mockMp4,
    ]);

    const firstSync = await syncEpisodeTakesFromCanvas(db, epUid, {
      dryRun: true,
      mockRemoteNodes: [
        {
          nodeId: "node_mock_1",
          title: "CR01_G1",
          status: "success",
          resourceId: "res_uuid_sync_1",
          durationSeconds: 25.04,
          localSourcePath: mockMp4,
        },
      ],
    });
    expect(firstSync.ok).toBe(true);
    expect(firstSync.downloadedCount).toBe(1);
    expect(firstSync.alreadySyncedCount).toBe(0);
    expect(firstSync.items[0].take_uid).toBe(pendingTakeUid);
    expect(firstSync.items[0].resource_id).toBe("res_uuid_sync_1");
    expect(firstSync.items[0].timeline_role).toBe("MAIN_V1");

    const detailRes = await app.inject({ method: "GET", url: `/api/episodes/${epUid}` });
    expect(detailRes.statusCode).toBe(200);
    const detailJson = detailRes.json() as {
      episode: { current_gate: string };
      groups: Array<{ group_uid: string; status: string }>;
      takes: Array<{ take_uid: string; status: string; timeline_role: string; abs_path?: string | null }>;
    };
    expect(detailJson.episode.current_gate).toBe("STAGE_3_TAKES_READY");
    expect(detailJson.groups[0].status).toBe("SYNCED");
    expect(detailJson.takes[0].status).toBe("COMPLETED");
    expect(detailJson.takes[0].timeline_role).toBe("MAIN_V1");
    expect(Boolean(detailJson.takes[0].abs_path && fs.existsSync(detailJson.takes[0].abs_path))).toBe(true);

    const secondSync = await syncEpisodeTakesFromCanvas(db, epUid, {
      dryRun: true,
      mockRemoteNodes: [
        {
          nodeId: "node_mock_1",
          title: "CR01_G1",
          status: "success",
          resourceId: "res_uuid_sync_1",
          durationSeconds: 25.04,
          localSourcePath: mockMp4,
        },
      ],
    });
    expect(secondSync.downloadedCount).toBe(0);
    expect(secondSync.alreadySyncedCount).toBe(1);
  });

  it("supports configurable dialogueLanguage (Bahasa Indonesia & Silent) in compile-prompts with submit_check compliance", async () => {
    const ff = findFfmpeg();
    const nasLang = path.join(tmpRoot, "nas_lang_compile");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PLNG",
        project_name: "Language Prompt Test",
        root_dir: nasLang,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });

    const roleImg = path.join(tmpRoot, "hero_lang.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=64x64", "-frames:v", "1", roleImg]);
    const regRole = registerAssetFile(db, {
      project_code: "PLNG",
      category: "character",
      filename: "女一-日常装.png",
      base64Data: fs.readFileSync(roleImg).toString("base64"),
      voice_profile: "清亮坚定的年轻女声",
    }).asset;

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/PLNG/creatives",
      payload: { title: "印尼语对白测试", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;

    saveBlueprintAndGroups(db, epUid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "印尼语对白测试",
      hook: "开场悬念",
      style_dna: "9:16竖屏短剧质感，紧凑剪辑",
      dialogue_language: "Bahasa Indonesia",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "包间对峙",
          visual_desc: "主角站在包间桌前直视镜头，右手按在桌面文件上。",
          camera_move: "中景稳推转近景",
          audio_narration: "Apa kabar, kenapa kamu ada di sini?",
          keyframe_prompt: "",
          video_prompt: "",
          bound_asset_tags: [regRole.tag_name],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    });

    const idRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dialogueLanguage: "Bahasa Indonesia", dryRun: true },
    });
    expect(idRes.statusCode).toBe(200);
    const idJson = idRes.json() as {
      ok: boolean;
      check: { errors: string[] };
      blueprint: { dialogue_language?: string };
      groups: Array<{ prompt_text: string }>;
    };
    expect(idJson.ok).toBe(true);
    expect(idJson.check.errors).toEqual([]);
    expect(idJson.blueprint.dialogue_language).toBe("Bahasa Indonesia");
    expect(idJson.groups[0].prompt_text).toContain("对白语言：Bahasa Indonesia；仅引号内为实际发声台词。");
    expect(idJson.groups[0].prompt_text).toContain("Apa kabar, kenapa kamu ada di sini?");

    const silentRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dialogueLanguage: "无对白", dryRun: true },
    });
    expect(silentRes.statusCode).toBe(200);
    const silentJson = silentRes.json() as {
      ok: boolean;
      check: { errors: string[] };
      blueprint: { dialogue_language?: string };
      groups: Array<{ prompt_text: string }>;
    };
    expect(silentJson.ok).toBe(true);
    expect(silentJson.check.errors).toEqual([]);
    expect(silentJson.blueprint.dialogue_language).toBe("无对白");
    expect(silentJson.groups[0].prompt_text).toContain("无人声（纯画面与环境音效/BGM，无发声台词）。");
    expect(silentJson.groups[0].prompt_text).not.toContain("对白语言：");
    expect(silentJson.groups[0].prompt_text).not.toContain("Apa kabar");
  });

  it("preserves Chinese-first prompts with bilingual glosses during review and auto-strips glosses before Dreamina or on strip-glosses finalization", async () => {
    const sample = [
      "【G1｜25秒｜9:16】",
      "【人物声音】",
      "@女一-主角｜清亮坚定的年轻女声",
      "对白语言：English；仅引号内为实际发声台词。",
      "【逐镜画面与声音】",
      "镜头1〔0–4秒〕：",
      "镜头位置：中近景推镜；主体居画面中央。",
      "运镜：稳定跟拍推进",
      "表演：@女一-主角护住老人，@女一-主角（画内，对前景方向）：“Stop pushing her!”〔译：别推她！〕【中：备用注释】",
    ].join("\n");

    expect(countPromptDialogueGlosses(sample)).toBe(2);
    const cleanedSample = stripPromptDialogueGlosses(sample);
    expect(cleanedSample).toContain("镜头1〔0–4秒〕：");
    expect(cleanedSample).toContain("【G1｜25秒｜9:16】");
    expect(cleanedSample).toContain("【人物声音】");
    expect(cleanedSample).toContain("“Stop pushing her!”");
    expect(cleanedSample).not.toContain("〔译：别推她！〕");
    expect(cleanedSample).not.toContain("【中：备用注释】");

    const ff = findFfmpeg();
    const nasBilingual = path.join(tmpRoot, "nas_bilingual_gloss");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PGLS",
        project_name: "Bilingual Review & Gloss Strip",
        root_dir: nasBilingual,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });

    const roleImg = path.join(tmpRoot, "hero_bilingual.png");
    execFileSync(ff, ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=orange:s=64x64", "-frames:v", "1", roleImg]);
    const regRole = registerAssetFile(db, {
      project_code: "PGLS",
      category: "character",
      filename: "梅拉蒂-风衣.png",
      base64Data: fs.readFileSync(roleImg).toString("base64"),
      voice_profile: "坚定有力年轻女声",
    }).asset;

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/PGLS/creatives",
      payload: { title: "街头护老冲突", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;

    saveBlueprintAndGroups(db, epUid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "街头护老冲突",
      hook: "众目睽睽下恶霸推倒老人，下一秒豪车列队刹停",
      style_dna: "9:16竖屏短剧质感，强情绪张力",
      dialogue_language: "English",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "街头出手相救",
          visual_desc: "主角冲进拥挤人群扶起跌倒老人，怒视推搡者。",
          camera_move: "手持稳推接近景",
          audio_narration: "“Stop pushing her!”〔译：别推她！〕",
          keyframe_prompt: "",
          video_prompt: "",
          bound_asset_tags: [regRole.tag_name],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    });

    const compileRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/compile-prompts`,
      payload: { dialogueLanguage: "English", dryRun: true },
    });
    expect(compileRes.statusCode).toBe(200);
    const compileJson = compileRes.json() as {
      ok: boolean;
      check: { errors: string[] };
      groups: Array<{ prompt_text: string }>;
    };
    expect(compileJson.ok).toBe(true);
    expect(compileJson.check.errors).toEqual([]);
    const promptWithGloss = compileJson.groups[0].prompt_text;
    expect(promptWithGloss).toContain("对白语言：English；仅引号内为实际发声台词。");
    expect(promptWithGloss).toContain("：“Stop pushing her!”〔译：别推她！〕");

    // Pre-Dreamina compilation strips glosses even when node map is empty or populated
    const noRefDreamina = compilePromptWithNodeRefs(promptWithGloss, new Map());
    expect(noRefDreamina).not.toContain("〔译：");
    expect(noRefDreamina).toContain("“Stop pushing her!”");

    const refDreamina = compilePromptWithNodeRefs(
      promptWithGloss,
      new Map([[regRole.tag_name, "node_hero_99"]]),
    );
    expect(refDreamina).not.toContain("〔译：");
    expect(refDreamina).toContain("{{node:node_hero_99}}");
    expect(refDreamina).toContain("“Stop pushing her!”");

    // Stage 3B manual finalize endpoint persists stripped prompt and rewrites 04_prompts draft
    const stripRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/strip-glosses`,
      payload: {},
    });
    expect(stripRes.statusCode).toBe(200);
    const stripJson = stripRes.json() as {
      ok: boolean;
      updatedGroupsCount: number;
      removedGlossCount: number;
      groups: Array<{ prompt_text: string }>;
    };
    expect(stripJson.ok).toBe(true);
    expect(stripJson.updatedGroupsCount).toBe(1);
    expect(stripJson.removedGlossCount).toBeGreaterThanOrEqual(1);
    expect(countPromptDialogueGlosses(stripJson.groups[0].prompt_text)).toBe(0);
    expect(stripJson.groups[0].prompt_text).toContain("“Stop pushing her!”");
    expect(stripJson.groups[0].prompt_text).toContain("镜头1〔0–");

    const epRow = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as { episode_id: string };
    const projRow = db.prepare("SELECT * FROM projects WHERE project_code = 'PGLS'").get() as {
      nas_root_path: string;
      project_code: string;
      project_name: string;
      workspace_mode?: "LOCAL" | "LAN_SHARED";
    };
    const draftPath = resolveEpisodeFile(
      getEpisodeDir(projRow as Parameters<typeof getEpisodeDir>[0], epRow.episode_id),
      epRow.episode_id,
      "prompts_draft",
    );
    const draftDisk = fs.readFileSync(draftPath, "utf-8");
    expect(draftDisk).toContain("“Stop pushing her!”");
    expect(draftDisk).not.toContain("〔译：");
  });

  it("accumulates script proposals across repeated ideate runs and supports deleting single proposals or clearing all", async () => {
    const nasProp = path.join(tmpRoot, "nas_proposals_append");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PPRP",
        project_name: "Proposal Append & Delete",
        root_dir: nasProp,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/PPRP/creatives",
      payload: { title: "叠加提案测试单", category_id: "drama_promo", source_type: "SCRIPT_EXTEND" },
    });
    expect(crRes.statusCode).toBe(200);
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;

    const batch1Res = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/script-ideate`,
      payload: {
        scriptText: "第1集 梅拉蒂在商场门外扶起老太太。",
        dialogueLanguage: "English",
        dryRun: true,
      },
    });
    expect(batch1Res.statusCode).toBe(200);
    const batch1Json = batch1Res.json() as {
      ok: boolean;
      proposals: Array<{ id: string; title: string; dialogue_language?: string }>;
      addedProposals: Array<{ id: string; title: string }>;
    };
    expect(batch1Json.ok).toBe(true);
    expect(batch1Json.proposals).toHaveLength(4);
    expect(batch1Json.proposals[0].dialogue_language).toBe("English");

    const batch2Res = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/script-ideate`,
      payload: {
        scriptText: "第2集 豪车列队抵达酒店门前。",
        dialogueLanguage: "Bahasa Indonesia",
        dryRun: true,
      },
    });
    expect(batch2Res.statusCode).toBe(200);
    const batch2Json = batch2Res.json() as {
      ok: boolean;
      proposals: Array<{ id: string; title: string; dialogue_language?: string }>;
      addedProposals: Array<{ id: string; title: string }>;
    };
    expect(batch2Json.ok).toBe(true);
    expect(batch2Json.addedProposals).toHaveLength(4);
    expect(batch2Json.proposals).toHaveLength(8);
    expect(new Set(batch2Json.proposals.map((p) => p.id)).size).toBe(8);
    expect(batch2Json.proposals[0].id).toBe(batch2Json.addedProposals[0].id);
    expect(batch2Json.proposals[0].dialogue_language).toBe("Bahasa Indonesia");

    const targetDeleteId = batch2Json.proposals[2].id;
    const delOneRes = await app.inject({
      method: "DELETE",
      url: `/api/episodes/${epUid}/creative/proposals/${encodeURIComponent(targetDeleteId)}`,
    });
    expect(delOneRes.statusCode).toBe(200);
    const delOneJson = delOneRes.json() as { ok: boolean; deleted: boolean; proposals: Array<{ id: string }> };
    expect(delOneJson.ok).toBe(true);
    expect(delOneJson.deleted).toBe(true);
    expect(delOneJson.proposals).toHaveLength(7);
    expect(delOneJson.proposals.some((p) => p.id === targetDeleteId)).toBe(false);

    const epDetailRes = await app.inject({ method: "GET", url: `/api/episodes/${epUid}` });
    expect(epDetailRes.statusCode).toBe(200);
    const persistedBp = JSON.parse(
      (epDetailRes.json() as { episode: { blueprint_json: string } }).episode.blueprint_json,
    ) as { proposals: Array<{ id: string }> };
    expect(persistedBp.proposals).toHaveLength(7);

    const clearRes = await app.inject({
      method: "DELETE",
      url: `/api/episodes/${epUid}/creative/proposals`,
    });
    expect(clearRes.statusCode).toBe(200);
    const clearJson = clearRes.json() as { ok: boolean; clearedCount: number; proposals: unknown[] };
    expect(clearJson.ok).toBe(true);
    expect(clearJson.clearedCount).toBe(7);
    expect(clearJson.proposals).toEqual([]);
  });

  it("supports Volcengine Ark Seedream API image generation and Step 3A shot scene/staging generation", async () => {
    expect(mapAspectToArkSize("9:16", "2K")).toBe("1440x2560");
    expect(mapAspectToArkSize("16:9", "1K")).toBe("1280x720");

    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const refImg = path.join(tmpRoot, "ark_ref_hero.png");
    fs.writeFileSync(refImg, Buffer.from(tinyPngB64, "base64"));

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      const headers = (init?.headers || {}) as Record<string, string>;
      capturedAuth = headers.Authorization || "";
      capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ data: [{ b64_json: tinyPngB64 }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const arkOut = path.join(tmpRoot, "ark_generated_scene.png");
    const arkRes = await generateImageViaArkSeedream({
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3/",
      apiKey: "test-ark-key-123",
      model: "doubao-seedream-4-0-250828",
      prompt: "@玛丽莎-风衣 站在铁门旁",
      ratio: "9:16",
      resolution: "2K",
      referenceFilePaths: [refImg],
      outFilePath: arkOut,
      fetchImpl: mockFetch,
    });
    expect(arkRes.size).toBe("1440x2560");
    expect(capturedUrl).toBe("https://ark.cn-beijing.volces.com/api/v3/images/generations");
    expect(capturedAuth).toBe("Bearer test-ark-key-123");
    expect(capturedBody?.["prompt"]).toBe("玛丽莎-风衣 站在铁门旁");
    expect(String(capturedBody?.["image"] || "")).toMatch(/^data:image\/png;base64,/);
    expect(fs.existsSync(arkOut)).toBe(true);

    // Step 3A shot missing scene + staging asset generation endpoint
    const nasShotAsset = path.join(tmpRoot, "nas_shot_asset");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PSHT",
        project_name: "Shot Asset Gen",
        root_dir: nasShotAsset,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });
    const heroAsset = registerAssetFile(db, {
      project_code: "PSHT",
      category: "character",
      filename: "梅拉蒂-风衣.png",
      base64Data: tinyPngB64,
    }).asset;

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/PSHT/creatives",
      payload: { title: "铁门场景测试", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;
    saveBlueprintAndGroups(db, epUid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "铁门场景测试",
      hook: "冷金日光穿透铁门栅栏",
      style_dna: "9:16竖屏短剧写实质感",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "铁门重逢",
          visual_desc: "破旧铁门两侧母子隔栏相望。",
          camera_move: "慢推中景",
          audio_narration: "",
          keyframe_prompt: "",
          video_prompt: "【G1｜25秒｜9:16】\n【画面风格与环境】\n铁门与暖阳\n【参考绑定】\n梅拉蒂｜@梅拉蒂-风衣｜主角",
          bound_asset_tags: [heroAsset.tag_name],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    });

    // Missing scene asset in creative mode requires staging when requireSceneAsset: true
    expect(
      evaluateStagingImageNeed({
        promptText: "【画面风格与环境】铁门【本场空间站位】主角站定",
        bindings: [{ name: "梅拉蒂", tag: heroAsset.tag_name, duty: "主角" }],
        assetCategoriesByTag: new Map([[heroAsset.tag_name, "character"]]),
        requireSceneAsset: true,
      }),
    ).toMatchObject({ needed: true, reason: "missing_scene" });

    // Generate scene asset in Step 3A
    const sceneRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/generate-shot-asset`,
      payload: { gid: "G1", kind: "scene", dryRun: true },
    });
    expect(sceneRes.statusCode).toBe(200);
    const sceneJson = sceneRes.json() as { ok: boolean; asset: { tag_name: string; category: string } };
    expect(sceneJson.ok).toBe(true);
    expect(sceneJson.asset.category).toBe("scene");

    // Generate staging asset in Step 3A -> binds @..._首帧站位_... and satisfies staging check
    const stagingRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/generate-shot-asset`,
      payload: { gid: "G1", kind: "staging", dryRun: true },
    });
    expect(stagingRes.statusCode).toBe(200);
    const stagingJson = stagingRes.json() as {
      ok: boolean;
      asset: { tag_name: string };
      group: { bindings_json: string };
    };
    const updatedBindings = JSON.parse(stagingJson.group.bindings_json) as Array<{ tag: string }>;
    expect(updatedBindings.some((b) => b.tag.includes("首帧站位"))).toBe(true);
    expect(
      evaluateStagingImageNeed({
        promptText: "【画面风格与环境】铁门【本场空间站位】主角站定",
        bindings: updatedBindings.map((b) => ({ name: b.tag, tag: b.tag, duty: "参考" })),
        assetCategoriesByTag: new Map([[heroAsset.tag_name, "character"], [stagingJson.asset.tag_name, "scene"]]),
        requireSceneAsset: true,
      }),
    ).toMatchObject({ needed: false, reason: "already_has_staging" });
  });

  it("isolates single-canvas node titles by prompt fingerprint and auto-polls completed videos across multiple creatives", async () => {
    const tA = buildGroupCanvasTitles(
      { episode_id: "CR01", source_type: "MANUAL_BRIEF" },
      { workspace_mode: "creative" },
      { gid: "G1", h_group: "aaaaaa111111", prompt_text: "old hotel story" },
      1,
    );
    const tB = buildGroupCanvasTitles(
      { episode_id: "CR01", source_type: "MANUAL_BRIEF" },
      { workspace_mode: "creative" },
      { gid: "G1", h_group: "bbbbbb222222", prompt_text: "new iron gate story" },
      1,
    );
    expect(tA.stagingTitle).toBe("CR01_G1_aaaaaa_站位图");
    expect(tB.stagingTitle).toBe("CR01_G1_bbbbbb_站位图");
    expect(tA.videoTitle).toBe("CR01_G1_aaaaaa_T1");
    expect(tB.videoTitle).toBe("CR01_G1_bbbbbb_T1");

    const nasPoll = path.join(tmpRoot, "nas_poll_shared");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PPOL",
        project_name: "Shared Canvas Poller",
        root_dir: nasPoll,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        workspace_mode: "creative",
      },
    });
    const projRow = db.prepare("SELECT * FROM projects WHERE project_code = 'PPOL'").get() as {
      nas_root_path: string;
      project_code: string;
      project_name: string;
    };

    const cr1Res = await app.inject({
      method: "POST",
      url: "/api/projects/PPOL/creatives",
      payload: { title: "新故事一", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    const cr2Res = await app.inject({
      method: "POST",
      url: "/api/projects/PPOL/creatives",
      payload: { title: "新故事二", category_id: "drama_promo", source_type: "MANUAL_BRIEF" },
    });
    const ep1Uid = (cr1Res.json() as { ep_uid: string }).ep_uid;
    const ep2Uid = (cr2Res.json() as { ep_uid: string }).ep_uid;

    const g1 = saveBlueprintAndGroups(db, ep1Uid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "新故事一",
      hook: "hook1",
      style_dna: "dna1",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "镜头一",
          visual_desc: "铁门内外",
          camera_move: "推镜",
          audio_narration: "",
          keyframe_prompt: "",
          video_prompt: "【G1｜25秒｜9:16】\n【画面风格与环境】\n铁门",
          bound_asset_tags: [],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    }).groups[0];
    const g2 = saveBlueprintAndGroups(db, ep2Uid, {
      category_id: "drama_promo",
      source_type: "MANUAL_BRIEF",
      title: "新故事二",
      hook: "hook2",
      style_dna: "dna2",
      beats: [
        {
          gid: "G1",
          seconds: 25,
          title: "镜头一",
          visual_desc: "客厅重逢",
          camera_move: "环绕",
          audio_narration: "",
          keyframe_prompt: "",
          video_prompt: "【G1｜25秒｜9:16】\n【画面风格与环境】\n客厅",
          bound_asset_tags: [],
          recommended_video_mode: "multimodal_ref",
        },
      ],
    }).groups[0];

    const sharedCanvasId = "canvas_shared_poller_1";
    db.prepare("UPDATE episodes SET dreamina_canvas_id = ? WHERE ep_uid IN (?, ?)").run(sharedCanvasId, ep1Uid, ep2Uid);
    db.prepare(
      "INSERT INTO video_takes (take_uid, group_uid, take_num, status, timeline_role, dreamina_node_id) VALUES (?, ?, 1, 'SUBMITTED', 'STANDBY_TRACK', ?)",
    ).run(`${g1.group_uid}_take1`, g1.group_uid, "node_poller_cr1");
    db.prepare(
      "INSERT INTO video_takes (take_uid, group_uid, take_num, status, timeline_role, dreamina_node_id) VALUES (?, ?, 1, 'SUBMITTED', 'STANDBY_TRACK', ?)",
    ).run(`${g2.group_uid}_take1`, g2.group_uid, "node_poller_cr2");

    const ff = findFfmpeg();
    const mockMp4 = path.join(tmpRoot, "poller_mock.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=180x320:d=1.2",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=44100:cl=mono",
      "-t",
      "1.2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      mockMp4,
    ]);

    const pollRes = await pollActiveCanvasesOnce(db, {
      dryRun: true,
      mockNodesByCanvas: new Map([
        [
          sharedCanvasId,
          [
            {
              nodeId: "node_poller_cr1",
              title: "CR01_G1_fp1_T1",
              status: "success",
              resourceId: "res_poll_cr1",
              durationSeconds: 25.0,
              localSourcePath: mockMp4,
            },
            {
              nodeId: "node_poller_cr2",
              title: "CR02_G1_fp2_T1",
              status: "success",
              resourceId: "res_poll_cr2",
              durationSeconds: 25.0,
              localSourcePath: mockMp4,
            },
          ],
        ],
      ]),
    });

    expect(pollRes.canvasesChecked).toBe(1);
    expect(pollRes.episodesChecked).toBe(2);
    expect(pollRes.totalDownloaded).toBe(2);

    const ep1Detail = (await app.inject({ method: "GET", url: `/api/episodes/${ep1Uid}` })).json() as {
      takes: Array<{ status: string; timeline_role: string; abs_path?: string | null }>;
    };
    const ep2Detail = (await app.inject({ method: "GET", url: `/api/episodes/${ep2Uid}` })).json() as {
      takes: Array<{ status: string; timeline_role: string; abs_path?: string | null }>;
    };
    expect(ep1Detail.takes[0].status).toBe("COMPLETED");
    expect(ep1Detail.takes[0].timeline_role).toBe("MAIN_V1");
    expect(ep2Detail.takes[0].status).toBe("COMPLETED");
    expect(ep2Detail.takes[0].timeline_role).toBe("MAIN_V1");
    expect(Boolean(projRow.project_code && ep1Detail.takes[0].abs_path && fs.existsSync(ep1Detail.takes[0].abs_path))).toBe(true);
    expect(Boolean(ep2Detail.takes[0].abs_path && fs.existsSync(ep2Detail.takes[0].abs_path))).toBe(true);
  });

  it("orchestrates end-to-end Autopilot pipeline with checkpoints, budget fuse guard, and resume", async () => {
    const nasAuto = path.join(tmpRoot, "nas_autopilot");
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "PAUT",
        project_name: "Autopilot Batch Studio",
        root_dir: nasAuto,
        aspect_ratio: "9:16",
        duration_capacity: 30,
        credit_ceiling_per_take: 100,
        workspace_mode: "creative",
      },
    });
    expect(createProj.statusCode).toBe(200);

    // Force credit_ceiling_per_take = 100 cleanly so budget threshold is deterministic
    db.prepare("UPDATE projects SET credit_ceiling_per_take = 100 WHERE project_code = 'PAUT'").run();

    // 1. Start Autopilot stopping at "prompts" checkpoint (0 video spend, generates scene assets & English bilingual prompts)
    const startRes = await app.inject({
      method: "POST",
      url: "/api/projects/PAUT/autopilot/start",
      payload: {
        source: "manual_briefs",
        manualBriefs: [
          { title: "铁门重逢片段", briefText: "母子隔着破旧铁门重逢。" },
          { title: "豪车车队救场", briefText: "豪车列队刹停酒店门口，奶奶现身认孙媳。" },
        ],
        categoryId: "drama_promo",
        dialogueLanguage: "English",
        generateMissingAssets: true,
        stopAt: "prompts",
        maxTotalCredits: 150,
        concurrency: 1,
        dryRun: true,
        waitForCompletion: true,
      },
    });
    expect(startRes.statusCode).toBe(200);
    const run1 = startRes.json() as {
      run_id: string;
      status: string;
      stop_at: string;
      total_items: number;
      completed_items: number;
      spent_credits_est: number;
      items: Array<{ ep_uid: string; status: string; reached_stage: string }>;
    };
    expect(run1.status).toBe("PAUSED_AT_CHECKPOINT");
    expect(run1.total_items).toBe(2);
    expect(run1.completed_items).toBe(2);
    expect(run1.spent_credits_est).toBe(0);
    expect(run1.items.every((i) => i.status === "PAUSED_AT_CHECKPOINT" && i.reached_stage === "prompts")).toBe(true);

    // Verify scene assets were auto-generated & prompts compiled cleanly
    const epDetail = (await app.inject({ method: "GET", url: `/api/episodes/${run1.items[0].ep_uid}` })).json() as {
      groups: Array<{ prompt_text: string; bindings_json: string }>;
    };
    expect(epDetail.groups[0].prompt_text).toContain("对白语言：English");
    expect(epDetail.groups[0].bindings_json).toContain("场景_");

    // 2. Resume up to "video_submitted" with maxTotalCredits = 150 (enough for 1 item = 100, blocks 2nd = 200 > 150)
    const resumeFuseRes = await app.inject({
      method: "POST",
      url: `/api/autopilot/${run1.run_id}/resume`,
      payload: {
        nextStopAt: "video_submitted",
        maxTotalCredits: 150,
        dryRun: true,
        waitForCompletion: true,
      },
    });
    expect(resumeFuseRes.statusCode).toBe(200);
    const run2 = resumeFuseRes.json() as typeof run1;
    expect(run2.status).toBe("AWAITING_APPROVAL");
    expect(run2.spent_credits_est).toBe(100);
    expect(run2.items[0].status).toBe("DONE");
    expect(run2.items[0].reached_stage).toBe("video_submitted");
    expect(run2.items[1].status).toBe("AWAITING_APPROVAL");
    expect(run2.items[1].reached_stage).toBe("canvas_draft");

    // 3. Approve higher budget (maxTotalCredits = 500) and resume through "delivered"
    const resumeFinalRes = await app.inject({
      method: "POST",
      url: `/api/autopilot/${run1.run_id}/resume`,
      payload: {
        nextStopAt: "delivered",
        maxTotalCredits: 500,
        dryRun: true,
        waitForCompletion: true,
      },
    });
    expect(resumeFinalRes.statusCode).toBe(200);
    const run3 = resumeFinalRes.json() as typeof run1;
    expect(run3.status).toBe("COMPLETED");
    expect(run3.spent_credits_est).toBe(200);
    expect(run3.items.every((i) => i.status === "DONE" && i.reached_stage === "delivered")).toBe(true);

    // 4. Verify GET runs endpoint returns latest run
    const runsListRes = await app.inject({ method: "GET", url: "/api/projects/PAUT/autopilot/runs" });
    expect(runsListRes.statusCode).toBe(200);
    const runsList = runsListRes.json() as { latest: { run_id: string }; runs: unknown[] };
    expect(runsList.latest.run_id).toBe(run1.run_id);
    expect(runsList.runs.length).toBeGreaterThanOrEqual(1);
  });

  it("handles MCP JSON-RPC initialize, tools/list, redacted health check, and Autopilot tool calls", async () => {
    const injectFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/studio/settings") {
        return new Response(
          JSON.stringify({ arkApiKey: "secret-ark-key-999", arkApiBaseUrl: "https://ark.example/v3" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/api/dreamina/status") {
        return new Response(JSON.stringify({ ok: true, credit: 888 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      const res = await app.inject({
        method: (init?.method || "GET") as "GET" | "POST" | "DELETE" | "PATCH",
        url: `${url.pathname}${url.search}`,
        headers: (init?.headers || {}) as Record<string, string>,
        payload: init?.body ? String(init.body) : undefined,
      });
      return new Response(res.body, {
        status: res.statusCode,
        headers: { "Content-Type": "application/json" },
      });
    };

    const initResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    expect(initResp?.result).toMatchObject({
      protocolVersion: "2024-11-05",
      serverInfo: { name: "magiclight-ai-studio" },
    });

    const listResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    const listedTools = ((listResp?.result as { tools: typeof MAGICLIGHT_MCP_TOOLS }).tools) || [];
    expect(listedTools).toHaveLength(22);
    expect(listedTools.map((t) => t.name)).toContain("magiclight_start_autopilot");
    expect(listedTools.map((t) => t.name)).toContain("magiclight_create_project");
    expect(listedTools.map((t) => t.name)).toContain("magiclight_import_script");
    expect(listedTools.map((t) => t.name)).toContain("magiclight_stage_canvas_batches");
    expect(listedTools.map((t) => t.name)).toContain("magiclight_create_rework_ticket");

    // Health call must redact arkApiKey and hit /api/dreamina/status
    const healthResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "magiclight_health", arguments: {} } },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    const healthText = ((healthResp?.result as { content: Array<{ text: string }> }).content[0].text) || "";
    expect(healthText).not.toContain("secret-ark-key-999");
    expect(healthText).toContain('"arkApiKeyConfigured": true');
    expect(healthText).toContain('"credit": 888');

    // List projects & fixed overview route (/api/projects/:code)
    const projResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "magiclight_list_projects", arguments: {} } },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    const projText = ((projResp?.result as { content: Array<{ text: string }> }).content[0].text) || "";
    expect(projText).toContain("PAUT");

    const overviewResp = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "magiclight_get_project_overview", arguments: { projectCode: "PAUT" } },
      },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    const overviewParsed = JSON.parse(
      ((overviewResp?.result as { content: Array<{ text: string }> }).content[0].text) || "{}",
    ) as { projectCode: string; project: { project_code: string }; episodes: unknown[] };
    expect(overviewParsed.projectCode).toBe("PAUT");
    expect(overviewParsed.project.project_code).toBe("PAUT");
    expect(Array.isArray(overviewParsed.episodes)).toBe(true);

    // Full-lifecycle MCP calls: create project -> split script -> tasks -> outputs -> templates -> rework ticket
    const mcpProjectRoot = path.join(tmpRoot, "mcp_nas_root");
    fs.mkdirSync(mcpProjectRoot, { recursive: true });
    const createProjResp = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "magiclight_create_project",
          arguments: { projectCode: "MCPX", projectName: "MCP全流程测试", nasRootPath: mcpProjectRoot },
        },
      },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    expect(((createProjResp?.result as { content: Array<{ text: string }> }).content[0].text) || "").toContain("MCPX");

    const splitScriptResp = await handleMcpJsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "magiclight_import_script",
          arguments: {
            projectCode: "MCPX",
            mode: "split_episodes",
            rawText: "第1集\n场景：客厅\n女主转身推门离开。",
          },
        },
      },
      "http://127.0.0.1:17890",
      injectFetch,
    );
    const splitText = ((splitScriptResp?.result as { content: Array<{ text: string }> }).content[0].text) || "";
    expect(splitText).toContain("MCPX_EP01");

    const [tasksResp, outputsResp, templatesResp, ticketResp] = await Promise.all([
      handleMcpJsonRpcRequest(
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "magiclight_list_tasks", arguments: { projectCode: "MCPX" } } },
        "http://127.0.0.1:17890",
        injectFetch,
      ),
      handleMcpJsonRpcRequest(
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "magiclight_list_outputs", arguments: { projectCode: "MCPX" } } },
        "http://127.0.0.1:17890",
        injectFetch,
      ),
      handleMcpJsonRpcRequest(
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "magiclight_list_templates", arguments: {} } },
        "http://127.0.0.1:17890",
        injectFetch,
      ),
      handleMcpJsonRpcRequest(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "magiclight_create_rework_ticket",
            arguments: { epUid: "MCPX_EP01", comment: "角色转身手指穿帮，需要局部重绘" },
          },
        },
        "http://127.0.0.1:17890",
        injectFetch,
      ),
    ]);
    expect(((tasksResp?.result as { content: Array<{ text: string }> }).content[0].text) || "").toContain("summary");
    expect(((outputsResp?.result as { content: Array<{ text: string }> }).content[0].text) || "").toContain("MCPX");
    expect(((templatesResp?.result as { content: Array<{ text: string }> }).content[0].text) || "").toContain("[");
    expect(((ticketResp?.result as { content: Array<{ text: string }> }).content[0].text) || "").toContain("MCPX_EP01");

    // Verify /api/system/mcp-config & isolated config installers preserve existing settings and stay idempotent
    const mcpHttpRes = await app.inject({ method: "GET", url: "/api/system/mcp-config" });
    expect(mcpHttpRes.statusCode).toBe(200);
    const mcpHttpBody = mcpHttpRes.json() as { toolCount: number; tools: unknown[]; runtime: { exists: boolean } };
    expect(mcpHttpBody.toolCount).toBe(22);
    expect(mcpHttpBody.runtime.exists).toBe(true);

    const cfgTmp = fs.mkdtempSync(path.join(os.tmpdir(), "magiclight-mcp-cfg-"));
    const fakeDistDir = path.join(cfgTmp, "packaged-sidecar");
    fs.mkdirSync(fakeDistDir, { recursive: true });
    fs.writeFileSync(path.join(fakeDistDir, process.platform === "win32" ? "node.exe" : "node"), "stub");
    fs.writeFileSync(path.join(fakeDistDir, "mcp-server.mjs"), "// stub");

    const antigravityCfg = path.join(cfgTmp, "antigravity_mcp.json");
    fs.writeFileSync(
      antigravityCfg,
      JSON.stringify({ mcpServers: { existingServer: { command: "npx", args: ["-y", "demo"] } } }, null, 2),
      "utf-8",
    );
    const codexCfg = path.join(cfgTmp, "codex_config.toml");
    fs.writeFileSync(
      codexCfg,
      'model = "gpt-5.6-sol"\n\n[mcp_servers.other_tool]\ncommand = "echo"\nargs = ["ok"]\n',
      "utf-8",
    );

    const cfgOpts = {
      runtimeDir: fakeDistDir,
      antigravityConfigPath: antigravityCfg,
      codexConfigPath: codexCfg,
      sidecarUrl: "http://127.0.0.1:17890",
    };
    const agRes = installMcpConfig("antigravity", cfgOpts);
    expect(agRes.snapshot.runtime.mode).toBe("packaged");
    expect(agRes.snapshot.antigravity.installed).toBe(true);
    const agJson = JSON.parse(fs.readFileSync(antigravityCfg, "utf-8")) as { mcpServers: Record<string, unknown> };
    expect(agJson.mcpServers.existingServer).toBeTruthy();
    expect(agJson.mcpServers["magiclight-ai"]).toBeTruthy();

    const cxRes1 = installMcpConfig("codex", cfgOpts);
    const cxRes2 = installMcpConfig("codex", cfgOpts);
    expect(cxRes1.snapshot.codex.installed).toBe(true);
    expect(cxRes2.snapshot.codex.installed).toBe(true);
    const codexRaw = fs.readFileSync(codexCfg, "utf-8");
    expect(codexRaw).toContain('model = "gpt-5.6-sol"');
    expect(codexRaw).toContain("[mcp_servers.other_tool]");
    expect(codexRaw.match(/\[mcp_servers\.magiclight_ai\]/g)).toHaveLength(1);
    expect(buildMcpConfigSnapshot(cfgOpts).toolCount).toBe(22);
  });

  it("enforces CORS allowlist, /api/media path guard, arkApiKey redaction, and SQLite Autopilot recovery", async () => {
    // 1. CORS allowlist
    const allowedCors = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: "http://localhost:1420" },
    });
    expect(allowedCors.statusCode).toBe(200);
    expect(allowedCors.headers["access-control-allow-origin"]).toBe("http://localhost:1420");

    const blockedCors = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: "https://evil.example" },
    });
    expect(blockedCors.headers["access-control-allow-origin"]).toBeUndefined();

    // 2. /api/media rejects arbitrary files outside registered projects/assets
    const outsideFile = path.join(tmpRoot, "outside_secret_file.txt");
    fs.writeFileSync(outsideFile, "secret", "utf-8");
    const mediaBlocked = await app.inject({
      method: "GET",
      url: `/api/media?path=${encodeURIComponent(outsideFile)}`,
    });
    expect(mediaBlocked.statusCode).toBe(403);

    // 3. arkApiKey redaction & preservation on partial settings PATCH
    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    const prevEnvKey = process.env.ARK_API_KEY;
    process.env.OPENTAKE_STUDIO_DATA_DIR = path.join(tmpRoot, "studio_data_sec");
    delete process.env.ARK_API_KEY;
    try {
      const saveKeyRes = await app.inject({
        method: "PATCH",
        url: "/api/studio/settings",
        payload: { arkApiKey: "ark-live-secret-123456" },
      });
      expect(saveKeyRes.statusCode).toBe(200);
      const savedJson = saveKeyRes.json() as {
        arkApiKey: string;
        arkApiKeyConfigured: boolean;
        arkApiKeyMasked: string;
      };
      expect(savedJson.arkApiKey).toBe("");
      expect(savedJson.arkApiKeyConfigured).toBe(true);
      expect(savedJson.arkApiKeyMasked).toBe("ark-...3456");

      const getRes = await app.inject({ method: "GET", url: "/api/studio/settings" });
      expect(getRes.statusCode).toBe(200);
      expect((getRes.json() as { arkApiKey: string }).arkApiKey).toBe("");

      const diagRes = await app.inject({ method: "GET", url: "/api/system/diagnostics" });
      expect(diagRes.statusCode).toBe(200);
      expect((diagRes.json() as { settings: { arkApiKey: string; arkApiKeyConfigured: boolean } }).settings.arkApiKey).toBe("");
      expect((diagRes.json() as { settings: { arkApiKeyConfigured: boolean } }).settings.arkApiKeyConfigured).toBe(true);

      // Saving unrelated fields with empty arkApiKey must preserve existing secret on disk
      await app.inject({
        method: "PATCH",
        url: "/api/studio/settings",
        payload: { defaultResolution: "1080P", arkApiKey: "" },
      });
      expect(loadStudioSettings().arkApiKey).toBe("ark-live-secret-123456");

      // Explicit clearArkApiKey resets it
      await app.inject({
        method: "PATCH",
        url: "/api/studio/settings",
        payload: { clearArkApiKey: true },
      });
      expect(loadStudioSettings().arkApiKey).toBe("");
    } finally {
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
      if (prevEnvKey !== undefined) process.env.ARK_API_KEY = prevEnvKey;
    }

    // 4. SQLite persistence recovers interrupted Autopilot runs cleanly after restart
    const persistDbPath = path.join(tmpRoot, "autopilot_persist.db");
    const persistDb1 = initDatabase(persistDbPath);
    const interruptedRun = {
      run_id: "AUTO_PERSIST_1",
      project_code: "PRST",
      source: "existing_episodes",
      stop_at: "canvas_draft",
      status: "RUNNING",
      max_total_credits: 1500,
      spent_credits_est: 0,
      total_items: 1,
      completed_items: 0,
      failed_items: 0,
      cancel_requested: false,
      started_at: "2026-12-25T06:00:00Z",
      finished_at: null,
      params_snapshot: { projectCode: "PRST", source: "existing_episodes", stopAt: "canvas_draft" },
      items: [
        {
          ep_uid: "PRST_CR01",
          episode_id: "CR01",
          title: "持久化恢复测试",
          status: "RUNNING",
          reached_stage: "prompts",
          stage_detail: "正在编译提示词",
          estimated_credits: 0,
          updated_at: "2026-12-25T06:00:10Z",
        },
      ],
    };
    persistDb1
      .prepare(
        "INSERT INTO autopilot_runs (run_id, project_code, status, state_json, params_json, started_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        interruptedRun.run_id,
        interruptedRun.project_code,
        interruptedRun.status,
        JSON.stringify(interruptedRun),
        JSON.stringify(interruptedRun.params_snapshot),
        interruptedRun.started_at,
      );
    persistDb1.close();

    const persistDb2 = initDatabase(persistDbPath);
    const recoveredCount = hydrateAutopilotRunsFromDb(persistDb2);
    expect(recoveredCount).toBe(1);
    const listed = listAutopilotRuns("PRST", persistDb2);
    expect(listed.latest?.run_id).toBe("AUTO_PERSIST_1");
    expect(listed.latest?.status).toBe("PAUSED_AT_CHECKPOINT");
    expect(listed.latest?.items[0].status).toBe("PAUSED_AT_CHECKPOINT");
    expect(listed.latest?.items[0].stage_detail).toContain("服务重启后已暂停");
    persistDb2.close();
  });

  it("connects save-template slot extraction -> remix-from-template (slot_swap & ai_remix) -> Autopilot template_remix", async () => {
    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    process.env.OPENTAKE_STUDIO_DATA_DIR = path.join(tmpRoot, "studio_data_tmpl_remix");
    const tmplDb = initDatabase(path.join(tmpRoot, "tmpl_remix.db"));
    const tmplApp = buildServer(tmplDb);
    try {
      const projDir = path.join(tmpRoot, "TMPL_REMIX_PROJ");
      await tmplApp.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          project_code: "TMPL",
          project_name: "爆款模板二创测试",
          nas_root_path: projDir,
          workspace_mode: "creative",
          default_category: "drama_promo",
        },
      });

      // Register assets (@旧女主 / @新女主 / @新男主)
      const imgBuf = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const charDir = path.join(projDir, "_global_assets", "characters");
      fs.mkdirSync(charDir, { recursive: true });
      const oldGirl = path.join(charDir, "旧女主-白裙.png");
      const newGirl = path.join(charDir, "新女主-红衣.png");
      const newBoy = path.join(charDir, "新男主-西装.png");
      fs.writeFileSync(oldGirl, imgBuf);
      fs.writeFileSync(newGirl, imgBuf);
      fs.writeFileSync(newBoy, imgBuf);
      registerAssetFile(tmplDb, {
        project_code: "TMPL",
        category: "character",
        tag_name: "旧女主-白裙",
        filename: "旧女主-白裙.png",
        sourceFilePath: oldGirl,
      });
      const newGirlAsset = registerAssetFile(tmplDb, {
        project_code: "TMPL",
        category: "character",
        tag_name: "新女主-红衣",
        filename: "新女主-红衣.png",
        sourceFilePath: newGirl,
      });
      registerAssetFile(tmplDb, {
        project_code: "TMPL",
        category: "character",
        tag_name: "新男主-西装",
        filename: "新男主-西装.png",
        sourceFilePath: newBoy,
      });

      // Import script episodes
      const importScriptRes = await tmplApp.inject({
        method: "POST",
        url: "/api/projects/TMPL/script-library/import",
        payload: {
          replaceExisting: true,
          rawText: [
            "第1集 宴会当众退婚\n晚宴大厅，@新女主-红衣 当众撕毁婚约，@新男主-西装 震惊失色。",
            "第2集 雨夜反转认亲\n暴雨夜街角，神秘豪车停在门前，真相揭晓。",
          ].join("\n\n"),
        },
      });
      expect(importScriptRes.statusCode).toBe(200);

      // Seed an anchor episode with explicit role_casting & beats (no pre-declared replaceable_slots)
      const createEpRes = await tmplApp.inject({
        method: "POST",
        url: "/api/projects/TMPL/creatives",
        payload: {
          title: "原爆款样片",
          category_id: "drama_promo",
          source_type: "VIDEO_REMIX",
          blueprint: {
            category_id: "drama_promo",
            source_type: "VIDEO_REMIX",
            title: "原爆款样片",
            hook: "开场3秒当众掌掴反转",
            style_dna: "高反差冷暖光影",
            role_casting: [
              {
                role_name: "女主角",
                role_type: "character",
                role_desc: "核心反转女主",
                gids: ["G1"],
                asset_uid: null,
                asset_tag: "旧女主-白裙",
              },
            ],
            beats: [
              {
                gid: "G1",
                seconds: 25,
                title: "宴会开场冲突",
                visual_desc: "@旧女主-白裙 冷眼看向大厅中央并甩出文件",
                camera_move: "极速推近特写",
                audio_narration: "你以为我真的在乎这份婚约吗？",
                keyframe_prompt: "",
                video_prompt: "",
                bound_asset_tags: ["旧女主-白裙"],
              },
            ],
          },
        },
      });
      expect(createEpRes.statusCode).toBe(200);
      const srcEp = createEpRes.json() as { ep_uid: string };

      // 1. Save as template -> auto-extracts replaceable_slots
      const saveTplRes = await tmplApp.inject({
        method: "POST",
        url: `/api/episodes/${srcEp.ep_uid}/creative/save-template`,
        payload: { name: "豪门撕婚反转模板", description: "开场强冲突" },
      });
      expect(saveTplRes.statusCode).toBe(200);
      const tpl = saveTplRes.json() as { template_uid: string; blueprint_json: string };
      const parsedTplBp = JSON.parse(tpl.blueprint_json) as {
        replaceable_slots?: Array<{ slot: string; default_tag?: string }>;
      };
      expect((parsedTplBp.replaceable_slots || []).some((s) => s.default_tag === "旧女主-白裙")).toBe(true);

      // 2. Project-level slot_swap remix -> valid MANUAL_BRIEF source_type + template_id + swapped tag
      const swapRes = await tmplApp.inject({
        method: "POST",
        url: "/api/projects/TMPL/creative/remix-from-template",
        payload: {
          templateUid: tpl.template_uid,
          mode: "slot_swap",
          slotMapping: { "角色:女主角": "新女主-红衣" },
          title: "极速换角复刻版",
        },
      });
      expect(swapRes.statusCode).toBe(200);
      const swapBody = swapRes.json() as {
        episode: { ep_uid: string; source_type: string; template_id: string };
        blueprint: { beats: Array<{ visual_desc: string; bound_asset_tags: string[] }> };
        groups: Array<{ gid: string }>;
      };
      expect(swapBody.episode.source_type).toBe("MANUAL_BRIEF");
      expect(swapBody.episode.template_id).toBe(tpl.template_uid);
      expect(swapBody.blueprint.beats[0].visual_desc).toContain("@新女主-红衣");
      expect(swapBody.blueprint.beats[0].bound_asset_tags).toContain("@新女主-红衣");
      expect(swapBody.groups).toHaveLength(1);

      // 3. Project-level ai_remix with script episodes (dryRun) -> valid SCRIPT_EXTEND + script content merged
      const aiRemixRes = await tmplApp.inject({
        method: "POST",
        url: "/api/projects/TMPL/creative/remix-from-template",
        payload: {
          templateUid: tpl.template_uid,
          mode: "ai_remix",
          scriptEpisodeNums: [1],
          selectedAssetUids: [newGirlAsset.asset.asset_uid],
          dialogueLanguage: "English",
          dryRun: true,
        },
      });
      expect(aiRemixRes.statusCode).toBe(200);
      const aiBody = aiRemixRes.json() as {
        episode: { source_type: string; template_id: string };
        blueprint: { hook: string; dialogue_language?: string; beats: Array<{ visual_desc: string }> };
      };
      expect(aiBody.episode.source_type).toBe("SCRIPT_EXTEND");
      expect(aiBody.episode.template_id).toBe(tpl.template_uid);
      expect(aiBody.blueprint.dialogue_language).toBe("English");
      expect(aiBody.blueprint.beats[0].visual_desc).toContain("宴会当众退婚");

      // 4. Autopilot batch template_remix dryRun
      const autoRes = await tmplApp.inject({
        method: "POST",
        url: "/api/projects/TMPL/autopilot/start",
        payload: {
          source: "template_remix",
          templateUid: tpl.template_uid,
          rewriteLevel: "slot_swap",
          episodeNums: [1, 2],
          maxCreatives: 2,
          stopAt: "prompts",
          dryRun: true,
          waitForCompletion: true,
        },
      });
      expect(autoRes.statusCode).toBe(200);
      const autoRun = autoRes.json() as { status: string; items: Array<{ ep_uid: string; reached_stage: string }> };
      expect(autoRun.status).toBe("PAUSED_AT_CHECKPOINT");
      expect(autoRun.items).toHaveLength(2);
      expect(autoRun.items.every((it) => it.reached_stage === "prompts")).toBe(true);
    } finally {
      await tmplApp.close();
      tmplDb.close();
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
    }
  });

  it("manages AI Engine Center domains, key redaction, custom CRUD, activation sync, and delete guards", async () => {
    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    process.env.OPENTAKE_STUDIO_DATA_DIR = path.join(tmpRoot, "studio_data_engines");
    const engDb = initDatabase(path.join(tmpRoot, "engines_center.db"));
    const engApp = buildServer(engDb);
    try {
      // 1. Seeded overview returns 5 domains & never exposes raw api_key
      const ovRes = await engApp.inject({ method: "GET", url: "/api/engines/overview" });
      expect(ovRes.statusCode).toBe(200);
      const overview = ovRes.json() as {
        active_by_type: Record<string, { id: string } | null>;
        engines: Array<Record<string, unknown>>;
      };
      expect(overview.active_by_type.llm?.id).toBeTruthy();
      expect(overview.active_by_type.vlm?.id).toBeTruthy();
      expect(overview.active_by_type.asr?.id).toBeTruthy();
      expect(overview.active_by_type.image?.id).toBeTruthy();
      expect(overview.active_by_type.runtime?.id).toBeTruthy();
      expect(overview.engines.every((e) => !("api_key" in e))).toBe(true);

      // 2. Create custom cloud LLM engine -> masks key and blocks raw leak
      const createRes = await engApp.inject({
        method: "POST",
        url: "/api/engines",
        payload: {
          engine_type: "llm",
          name: "测试硅基流动 Qwen",
          protocol: "openai-compatible",
          base_url: "https://api.siliconflow.cn/v1",
          model_name: "Qwen/Qwen2.5-72B-Instruct",
          api_key: "sk-custom-secret-token-8888",
        },
      });
      expect(createRes.statusCode).toBe(200);
      const created = createRes.json() as {
        id: string;
        has_api_key: boolean;
        api_key_masked: string;
        is_builtin: boolean;
      };
      expect(created.has_api_key).toBe(true);
      expect(created.api_key_masked).toBe("sk-c...8888");
      expect(created.is_builtin).toBe(false);
      expect(JSON.stringify(created)).not.toContain("sk-custom-secret-token-8888");

      // 3. Patch engine config -> updates model & mask
      const patchRes = await engApp.inject({
        method: "PATCH",
        url: `/api/engines/${created.id}`,
        payload: { model_name: "Qwen/Qwen2.5-32B-Instruct" },
      });
      expect(patchRes.statusCode).toBe(200);
      expect((patchRes.json() as { model_name: string }).model_name).toBe("Qwen/Qwen2.5-32B-Instruct");

      // 4. Activate custom LLM engine & image engine -> syncs single active + settings
      const actLlmRes = await engApp.inject({
        method: "POST",
        url: `/api/engines/${created.id}/activate`,
      });
      expect(actLlmRes.statusCode).toBe(200);
      expect(loadStudioSettings().defaultLlmProviderId).toBe(created.id);

      // Active custom engine cannot be deleted
      const delActiveRes = await engApp.inject({
        method: "DELETE",
        url: `/api/engines/${created.id}`,
      });
      expect(delActiveRes.statusCode).toBe(400);

      // Built-in engine cannot be deleted
      const delBuiltinRes = await engApp.inject({
        method: "DELETE",
        url: "/api/engines/cli_codex",
      });
      expect(delBuiltinRes.statusCode).toBe(400);

      // Switch back to cli_codex then delete custom engine succeeds
      await engApp.inject({ method: "POST", url: "/api/engines/cli_codex/activate" });
      const delOkRes = await engApp.inject({
        method: "DELETE",
        url: `/api/engines/${created.id}`,
      });
      expect(delOkRes.statusCode).toBe(200);

      // Configure & activate Ark image engine syncs studio-settings imageGenEngine
      await engApp.inject({
        method: "PATCH",
        url: "/api/engines/img_volcengine_ark_seedream",
        payload: { api_key: "ark-secret-123456" },
      });
      const actImgRes = await engApp.inject({
        method: "POST",
        url: "/api/engines/img_volcengine_ark_seedream/activate",
      });
      expect(actImgRes.statusCode).toBe(200);
      expect(loadStudioSettings().imageGenEngine).toBe("ark_seedream");
    } finally {
      await engApp.close();
      engDb.close();
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
    }
  }, 20_000);

  it("queues async tasks by category in Unified Task Center, exposes model action items, supports cancel & clear", async () => {
    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    process.env.OPENTAKE_STUDIO_DATA_DIR = path.join(tmpRoot, "studio_data_tasks");
    const taskDb = initDatabase(path.join(tmpRoot, "tasks_center.db"));
    const taskApp = buildServer(taskDb);
    try {
      const projDir = path.join(tmpRoot, "TASK_CENTER_PROJ");
      await taskApp.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          project_code: "TSK1",
          project_name: "任务中心测试项目",
          nas_root_path: projDir,
          workspace_mode: "creative",
          default_category: "drama_promo",
        },
      });
      const epRes = await taskApp.inject({
        method: "POST",
        url: "/api/projects/TSK1/creatives",
        payload: {
          title: "后台发散测试",
          category_id: "drama_promo",
          source_type: "SCRIPT_EXTEND",
        },
      });
      expect(epRes.statusCode).toBe(200);
      const ep = epRes.json() as { ep_uid: string };

      // 1. Async enqueue returns immediately with task metadata
      const asyncRes = await taskApp.inject({
        method: "POST",
        url: `/api/episodes/${ep.ep_uid}/creative/script-ideate`,
        payload: {
          scriptText: "第1集 当众反转\n主角亮出底牌震撼全场。",
          dryRun: true,
          async: true,
        },
      });
      expect(asyncRes.statusCode).toBe(200);
      const accepted = asyncRes.json() as {
        ok: boolean;
        async: boolean;
        jobId: string;
        task: { category: string; task_id: string };
      };
      expect(accepted.ok).toBe(true);
      expect(accepted.async).toBe(true);
      expect(accepted.task.category).toBe("CREATIVE_PLAN");

      // Wait briefly for background queue execution to finish
      let foundTask: { task_id: string; effective_status: string; category: string } | undefined;
      for (let i = 0; i < 40; i += 1) {
        const listRes = await taskApp.inject({ method: "GET", url: "/api/tasks?projectCode=TSK1" });
        expect(listRes.statusCode).toBe(200);
        const snap = listRes.json() as {
          tasks: Array<{ task_id: string; effective_status: string; category: string }>;
          action_items: Array<{ action_id: string; category: string }>;
        };
        expect(Array.isArray(snap.action_items)).toBe(true);
        foundTask = snap.tasks.find((t) => t.task_id === accepted.jobId);
        if (foundTask && foundTask.effective_status === "SUCCEEDED") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(foundTask?.effective_status).toBe("SUCCEEDED");

      // 2. Queued task can be cancelled cleanly without violating jobs CHECK constraint
      taskDb
        .prepare(
          "INSERT INTO jobs (job_id, type, ep_uid, status, category, title, project_code) VALUES (?, 'COMPILE_PROMPTS', ?, 'QUEUED', 'STORYBOARD_PROMPT', '待取消队列任务', 'TSK1')",
        )
        .run("JOB_CANCEL_ME", ep.ep_uid);
      const cancelRes = await taskApp.inject({ method: "POST", url: "/api/tasks/JOB_CANCEL_ME/cancel" });
      expect(cancelRes.statusCode).toBe(200);

      const afterCancel = (await taskApp.inject({ method: "GET", url: "/api/tasks?projectCode=TSK1&includeActions=0" })).json() as {
        tasks: Array<{ task_id: string; effective_status: string }>;
      };
      expect(afterCancel.tasks.find((t) => t.task_id === "JOB_CANCEL_ME")?.effective_status).toBe("CANCELLED");

      // 3. Startup recovery converts leftover RUNNING job to FAILED
      taskDb
        .prepare(
          "INSERT INTO jobs (job_id, type, ep_uid, status, category, title, project_code) VALUES ('JOB_STALE_RUN', 'VIDEO_ANALYZE', ?, 'RUNNING', 'VIDEO_ANALYSIS', '中断任务', 'TSK1')",
        )
        .run(ep.ep_uid);
      const recovered = recoverInterruptedJobs(taskDb);
      expect(recovered).toBeGreaterThanOrEqual(1);
      const staleRow = taskDb.prepare("SELECT status, stage_detail FROM jobs WHERE job_id = 'JOB_STALE_RUN'").get() as {
        status: string;
        stage_detail: string;
      };
      expect(staleRow.status).toBe("FAILED");
      expect(staleRow.stage_detail).toContain("服务重启");

      // 4. Clear completed removes SUCCEEDED/FAILED jobs cleanly
      const clearRes = await taskApp.inject({ method: "DELETE", url: "/api/tasks/completed?projectCode=TSK1" });
      expect(clearRes.statusCode).toBe(200);
      expect((clearRes.json() as { deleted: number }).deleted).toBeGreaterThanOrEqual(3);
    } finally {
      await taskApp.close();
      taskDb.close();
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
    }
  });

  it("supports hardware-aware local model selection, segment transcript/caption edits, async retranscribe/recaption queueing, and zero-image hybrid analyze", async () => {
    const { pickHardwareRecommendedVisionModel, alignTranscriptToSegments } = await import("../workers/local-asr.js");
    const { discoverLlmProviders, upsertCustomLlmProvider } = await import("../orchestrator/llm-discovery.js");
    const { getFfmpegBinary } = await import("../orchestrator/auto-editor.js");
    const { execFileSync } = await import("node:child_process");
    const http = await import("node:http");

    // 1. Hardware-aware VLM recommendation
    const pick8G = pickHardwareRecommendedVisionModel(["qwen2.5vl:3b", "qwen2.5vl:7b"], {
      detected_at: "",
      platform: "win32",
      cpu_model: "CPU",
      cpu_cores: 8,
      ram_total_mb: 32768,
      ram_free_mb: 16384,
      gpu_name: "RTX 3080",
      vram_total_mb: 10240,
      vram_free_mb: 8000,
      vram_tier: "mid(6-12GB)",
      disk_free_mb: 100000,
      ollama_installed: true,
      ollama_running: true,
      ollama_models: ["qwen2.5vl:3b", "qwen2.5vl:7b"],
      python_available: true,
      faster_whisper_installed: true,
      ffmpeg_available: true,
      recommended_vlm_note: "",
    });
    expect(pick8G.model).toBe("qwen2.5vl:7b");

    const pickLow = pickHardwareRecommendedVisionModel(["qwen2.5vl:7b", "qwen2.5vl:3b"], {
      detected_at: "",
      platform: "win32",
      cpu_model: "CPU",
      cpu_cores: 8,
      ram_total_mb: 16384,
      ram_free_mb: 8192,
      gpu_name: "GTX 1650",
      vram_total_mb: 4096,
      vram_free_mb: 3200,
      vram_tier: "low(<6GB)",
      disk_free_mb: 100000,
      ollama_installed: true,
      ollama_running: true,
      ollama_models: ["qwen2.5vl:7b", "qwen2.5vl:3b"],
      python_available: true,
      faster_whisper_installed: true,
      ffmpeg_available: true,
      recommended_vlm_note: "",
    });
    expect(pickLow.model).toBe("qwen2.5vl:3b");

    // 2. Improved alignment keeps overlapping spoken dialogue across adjacent segments
    const aligned = alignTranscriptToSegments(
      [{ start: 0.5, end: 5.5, text: "Kamu lihat apa?" }],
      [
        { start_sec: 0, end_sec: 2.1 },
        { start_sec: 2.1, end_sec: 6.0 },
      ],
    );
    expect(aligned[1]).toContain("Kamu lihat apa?");
    expect(aligned[0]).toContain("Kamu lihat apa?");

    // 3. Mock OpenAI-compatible text endpoint + isolated studio data dir
    const receivedBodies: Array<Record<string, unknown>> = [];
    const mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          receivedBodies.push(JSON.parse(body) as Record<string, unknown>);
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: "零图纯文本混合反推测试",
                    hook: "开场悬念对白钩子",
                    style_dna: "高情绪室内对峙",
                    replaceable_slots: [{ slot: "主角", role: "女性主角", default_tag: "" }],
                    beats: [
                      {
                        gid: "G1",
                        seconds: 25,
                        title: "室内质问开场",
                        visual_desc: "穿风衣女主质问面前男子，镜头缓推至特写",
                        camera_move: "慢速前推",
                        audio_narration: "Kamu lihat apa?",
                        bound_asset_tags: [],
                        recommended_video_mode: "multimodal_ref",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address() as { port: number };
    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    const vidDataDir = path.join(tmpRoot, "vid_pipeline_data");
    process.env.OPENTAKE_STUDIO_DATA_DIR = vidDataDir;
    const vidDb = initDatabase(path.join(tmpRoot, "vid_pipeline.sqlite"));
    const vidApp = buildServer(vidDb);
    try {
      await upsertCustomLlmProvider({
        id: "mock_hybrid_llm",
        label: "Mock Text Orchestrator",
        kind: "openai_compatible",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: "test-key",
        model: "mock-gpt",
      });

      await vidApp.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          project_code: "V2S1",
          project_name: "两阶段视频反推测试",
          nas_root_path: path.join(tmpRoot, "nas_v2s1"),
          workspace_mode: "creative",
          default_category: "drama_promo",
          total_episodes: 0,
        },
      });
      const epRes = await vidApp.inject({
        method: "POST",
        url: "/api/projects/V2S1/creatives",
        payload: { title: "印尼语视频二创测试", source_type: "VIDEO_REMIX", category_id: "drama_promo" },
      });
      const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

      const sampleMp4 = path.join(tmpRoot, "sample_two_stage.mp4");
      execFileSync(
        getFfmpegBinary(),
        ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=navy:s=320x240:d=3", sampleMp4],
        { windowsHide: true },
      );

      const segRes = await vidApp.inject({
        method: "POST",
        url: `/api/episodes/${epUid}/creative/reference-video`,
        payload: { videoPath: sampleMp4, skipAsr: true },
      });
      expect(segRes.statusCode).toBe(200);
      const segMeta = (segRes.json() as { analysis_meta: { video_path: string; segments: Array<{ index: number }> } })
        .analysis_meta;

      // Patch segment visual caption + transcript manually
      const patchRes = await vidApp.inject({
        method: "PATCH",
        url: `/api/episodes/${epUid}/creative/reference-video/segments`,
        payload: {
          updates: [
            {
              index: segMeta.segments[0].index,
              visual_caption: "穿棕色风衣的女主站在豪宅客厅中央指责男子，镜头缓推。",
              transcript: "Kamu lihat apa?",
            },
          ],
        },
      });
      expect(patchRes.statusCode).toBe(200);
      const patchedMeta = (patchRes.json() as {
        analysis_meta: { asr_status: string; local_vision_status: string; full_transcript: string };
      }).analysis_meta;
      expect(patchedMeta.asr_status).toBe("ok");
      expect(patchedMeta.local_vision_status).toBe("ok");
      expect(patchedMeta.full_transcript).toContain("Kamu lihat apa?");

      // Async queue routes accept retranscribe & recaption cleanly
      const rtRes = await vidApp.inject({
        method: "POST",
        url: `/api/episodes/${epUid}/creative/reference-video/retranscribe?async=1`,
        payload: { sensitivity: "high" },
      });
      expect(rtRes.statusCode).toBe(200);
      const rtJson = rtRes.json() as { async: boolean; task: { task_id: string; type: string; category: string } };
      expect(rtJson.async).toBe(true);
      expect(rtJson.task.type).toBe("VIDEO_RETRANSCRIBE");
      expect(rtJson.task.category).toBe("VIDEO_ANALYSIS");

      const rcRes = await vidApp.inject({
        method: "POST",
        url: `/api/episodes/${epUid}/creative/reference-video/recaption?async=1`,
        payload: { ollamaModel: "__mock_nonexistent_model__" },
      });
      expect(rcRes.statusCode).toBe(200);
      const rcJson = rcRes.json() as { async: boolean; task: { task_id: string; type: string; category: string } };
      expect(rcJson.async).toBe(true);
      expect(rcJson.task.type).toBe("VIDEO_LOCAL_CAPTION");
      expect(rcJson.task.category).toBe("VIDEO_ANALYSIS");

      // Let background tasks settle (retranscribe no_audio + fast-failing recaption) before closing DB
      for (let i = 0; i < 60; i += 1) {
        const snap = (await vidApp.inject({ method: "GET", url: "/api/tasks?projectCode=V2S1&includeActions=0" })).json() as {
          tasks: Array<{ task_id: string; effective_status: string }>;
        };
        const active = snap.tasks.filter((t) => t.effective_status === "RUNNING" || t.effective_status === "QUEUED");
        if (active.length === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Restore manual caption & transcript after retranscribe test so hybrid orchestration test sees both
      await vidApp.inject({
        method: "PATCH",
        url: `/api/episodes/${epUid}/creative/reference-video/segments`,
        payload: {
          updates: [
            {
              index: segMeta.segments[0].index,
              visual_caption: "穿棕色风衣的女主站在豪宅客厅中央指责男子，镜头缓推。",
              transcript: "Kamu lihat apa?",
            },
          ],
        },
      });

      // Hybrid mode should send ZERO images to mock_hybrid_llm and set analyzed_video_path
      const anRes = await vidApp.inject({
        method: "POST",
        url: `/api/episodes/${epUid}/creative/analyze-video`,
        payload: {
          visionEngine: "hybrid_local_ollama",
          ollamaModel: "qwen2.5vl:7b",
          providerId: "mock_hybrid_llm",
          storyboardOnly: true,
        },
      });
      expect(anRes.statusCode).toBe(200);
      const anJson = anRes.json() as {
        usedProviderId: string;
        blueprint: { analyzed_video_path?: string; beats: Array<{ title: string }> };
      };
      expect(anJson.usedProviderId).toContain("qwen2.5vl:7b");
      expect(anJson.blueprint.analyzed_video_path).toBe(segMeta.video_path);
      expect(receivedBodies.length).toBeGreaterThanOrEqual(1);
      const serializedReq = JSON.stringify(receivedBodies[0]);
      expect(serializedReq).toContain("穿棕色风衣的女主站在豪宅客厅中央指责男子");
      expect(serializedReq).toContain("Kamu lihat apa?");
      expect(serializedReq).not.toContain("image_url");
    } finally {
      mockServer.close();
      await vidApp.close();
      vidDb.close();
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
      await discoverLlmProviders({ force: true });
    }
  }, 25_000);

  it("manages Project Video Analysis Library groups, batch queue preprocessing/analyze, episode creation, and templates", async () => {
    const { discoverLlmProviders, upsertCustomLlmProvider } = await import("../orchestrator/llm-discovery.js");
    const { getFfmpegBinary } = await import("../orchestrator/auto-editor.js");
    const { execFileSync } = await import("node:child_process");
    const http = await import("node:http");

    let callCount = 0;
    const receivedPayloads: string[] = [];
    const mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        callCount += 1;
        receivedPayloads.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: `批量视频反推结果 #${callCount}`,
                    hook: `强冲突钩子 #${callCount}`,
                    style_dna: "竖屏快剪高饱和",
                    replaceable_slots: [{ slot: "主角", role: "出镜角色", default_tag: "" }],
                    beats: [
                      {
                        gid: "G1",
                        seconds: 25,
                        title: `片段主题 #${callCount}`,
                        visual_desc: "特写推镜展示核心戏剧冲突",
                        camera_move: "快推进",
                        audio_narration: "Siapa kamu?",
                        bound_asset_tags: [],
                        recommended_video_mode: "multimodal_ref",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address() as { port: number };

    const prevDataDir = process.env.OPENTAKE_STUDIO_DATA_DIR;
    process.env.OPENTAKE_STUDIO_DATA_DIR = path.join(tmpRoot, "vid_lib_data");
    const libDb = initDatabase(path.join(tmpRoot, "vid_lib.sqlite"));
    const libApp = buildServer(libDb);
    try {
      await upsertCustomLlmProvider({
        id: "mock_vid_lib_llm",
        label: "Mock Video Lib Orchestrator",
        kind: "openai_compatible",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKey: "test-key",
        model: "mock-gpt",
      });

      await libApp.inject({
        method: "POST",
        url: "/api/projects",
        payload: {
          project_code: "VLIB1",
          project_name: "视频反推库批量测试",
          nas_root_path: path.join(tmpRoot, "nas_vlib1"),
          workspace_mode: "creative",
          default_category: "drama_promo",
          total_episodes: 0,
        },
      });

      const v1 = path.join(tmpRoot, "vlib_clip1.mp4");
      const v2 = path.join(tmpRoot, "vlib_clip2.mp4");
      execFileSync(getFfmpegBinary(), ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x240:d=2", v1], {
        windowsHide: true,
      });
      execFileSync(getFfmpegBinary(), ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=3", v2], {
        windowsHide: true,
      });

      // 1. Batch import 2 videos + test duplicate prevention
      const impRes = await libApp.inject({
        method: "POST",
        url: "/api/projects/VLIB1/video-analyses/import",
        payload: {
          items: [
            { title: "爆款参考A", videoPath: v1 },
            { title: "爆款参考B", videoPath: v2 },
            { title: "重复参考A", videoPath: v1 },
          ],
          categoryId: "drama_promo",
        },
      });
      expect(impRes.statusCode).toBe(200);
      const impJson = impRes.json() as { imported: Array<{ va_uid: string }>; skippedDuplicates: number };
      expect(impJson.imported).toHaveLength(2);
      expect(impJson.skippedDuplicates).toBe(1);
      const [va1, va2] = impJson.imported.map((i) => i.va_uid);

      // 2. Batch queue preprocess for both
      const qPre = await libApp.inject({
        method: "POST",
        url: "/api/projects/VLIB1/video-analyses/batch-queue",
        payload: { vaUids: [va1, va2], action: "preprocess", skipAsr: true, runLocalVision: false },
      });
      expect(qPre.statusCode).toBe(200);
      expect((qPre.json() as { queuedCount: number }).queuedCount).toBe(2);

      // Wait until both reach PREPROCESSED
      for (let i = 0; i < 60; i += 1) {
        const listRes = (await libApp.inject({ method: "GET", url: "/api/projects/VLIB1/video-analyses" })).json() as {
          items: Array<{ va_uid: string; status: string }>;
        };
        if (listRes.items.every((it) => it.status === "PREPROCESSED")) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // 3. Patch manual captions & transcripts onto both groups before hybrid analyze
      const beforePatch = (await libApp.inject({ method: "GET", url: "/api/projects/VLIB1/video-analyses" })).json() as {
        items: Array<{ va_uid: string; status: string; analysis_meta: { segments: Array<{ index: number }> } }>;
      };
      expect(beforePatch.items.every((it) => it.status === "PREPROCESSED")).toBe(true);
      for (const it of beforePatch.items) {
        const idx0 = it.analysis_meta.segments[0].index;
        await libApp.inject({
          method: "PATCH",
          url: `/api/video-analyses/${it.va_uid}/segments`,
          payload: {
            updates: [{ index: idx0, visual_caption: "本机识别豪宅门前对峙场景", transcript: "Siapa kamu?" }],
          },
        });
      }

      // 4. Batch queue analyze with zero-image hybrid mode
      const qAna = await libApp.inject({
        method: "POST",
        url: "/api/projects/VLIB1/video-analyses/batch-queue",
        payload: {
          vaUids: [va1, va2],
          action: "analyze",
          visionEngine: "hybrid_local_ollama",
          ollamaModel: "qwen2.5vl:7b",
          providerId: "mock_vid_lib_llm",
          skipAsr: true,
          runLocalVision: false,
        },
      });
      expect(qAna.statusCode).toBe(200);

      for (let i = 0; i < 60; i += 1) {
        const listRes = (await libApp.inject({ method: "GET", url: "/api/projects/VLIB1/video-analyses" })).json() as {
          items: Array<{ status: string }>;
        };
        if (listRes.items.every((it) => it.status === "ANALYZED")) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const afterAnalyze = (await libApp.inject({ method: "GET", url: "/api/projects/VLIB1/video-analyses" })).json() as {
        items: Array<{ va_uid: string; status: string; blueprint: { hook: string; beats: unknown[] } }>;
      };
      expect(afterAnalyze.items.every((it) => it.status === "ANALYZED" && it.blueprint.beats.length === 1)).toBe(true);
      expect(receivedPayloads.length).toBe(2);
      expect(receivedPayloads.every((p) => p.includes("本机识别豪宅门前对峙场景") && !p.includes("image_url"))).toBe(true);

      // 5. Batch create independent CRxx episodes + save template + delete 1 group
      const epBatch = await libApp.inject({
        method: "POST",
        url: "/api/projects/VLIB1/video-analyses/batch-create-episodes",
        payload: { vaUids: [va1, va2] },
      });
      expect(epBatch.statusCode).toBe(200);
      expect((epBatch.json() as { createdEpisodes: unknown[] }).createdEpisodes).toHaveLength(2);

      const tplRes = await libApp.inject({
        method: "POST",
        url: `/api/video-analyses/${va1}/save-template`,
        payload: { name: "反推组模板测试" },
      });
      expect(tplRes.statusCode).toBe(200);

      const delRes = await libApp.inject({ method: "DELETE", url: `/api/video-analyses/${va2}` });
      expect(delRes.statusCode).toBe(200);
      const afterDel = (await libApp.inject({ method: "GET", url: "/api/projects/VLIB1/video-analyses" })).json() as {
        items: Array<{ va_uid: string; linked_ep_uids: string[] }>;
      };
      expect(afterDel.items).toHaveLength(1);
      expect(afterDel.items[0].linked_ep_uids).toHaveLength(1);
    } finally {
      mockServer.close();
      await libApp.close();
      libDb.close();
      if (prevDataDir === undefined) delete process.env.OPENTAKE_STUDIO_DATA_DIR;
      else process.env.OPENTAKE_STUDIO_DATA_DIR = prevDataDir;
      await discoverLlmProviders({ force: true });
    }
  }, 30_000);

  it("distills clean anti-grid single-image prompts, classifies creatures safely, and clears BLOCKED status via casting", async () => {
    // 1. Unit checks for sanitizer, opening instant, placeholder cleaner & creature classifier
    expect(cleanPlaceholderRoleName("@[老虎群/白虎与橙虎多图参考]")).toBe("老虎群_白虎与橙虎");
    expect(normalizeRoleType("character", "虎群", "白虎与橙虎群")).toBe("creature");
    expect(normalizeRoleType("character", "豹纹披肩女性", "年长女性旁边的女祭司")).toBe("character");

    const dirtyScript =
      '0-3秒 女主站在古老石阶前。3-7秒 纵身一跃跌落虎群中央。23-26秒 切回三位仪式女性，画面字幕逐字浮现“虎之血脉……”。26-30秒 惊恐大喊“不要！”，切黑，留下“她究竟是谁？”的悬念字幕。';
    const cleaned = sanitizeImagePromptText(dirtyScript);
    expect(cleaned).not.toContain("0-3秒");
    expect(cleaned).not.toContain("26-30秒");
    expect(cleaned).not.toContain("虎之血脉");
    expect(cleaned).not.toContain("她究竟是谁");
    expect(cleaned).not.toContain("悬念字幕");

    const openingOnly = extractOpeningInstant(dirtyScript);
    expect(openingOnly).toContain("女主站在古老石阶前");
    expect(openingOnly).not.toContain("虎之血脉");
    expect(openingOnly).not.toContain("跌落虎群中央");

    // 2. Integration test: create episode, introduce BLOCKED unmatched binding, draft prompts, generate creature asset & clear BLOCKED
    const nasClean = path.join(tmpRoot, "nas_clean_draft_prompt");
    await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "CLN1",
        project_name: "纯净生图与解锁测试",
        nas_root_path: nasClean,
        workspace_mode: "creative",
        default_category: "drama_promo",
        total_episodes: 0,
      },
    });

    const epRes = await app.inject({
      method: "POST",
      url: "/api/projects/CLN1/creatives",
      payload: { title: "血脉觉醒测试", category_id: "drama_promo", source_type: "VIDEO_REMIX" },
    });
    expect(epRes.statusCode).toBe(200);
    const epUid = (epRes.json() as { ep_uid: string }).ep_uid;

    const saved = saveBlueprintAndGroups(
      db,
      epUid,
      {
        category_id: "drama_promo",
        source_type: "VIDEO_REMIX",
        title: "血脉觉醒测试",
        hook: "白虎与橙虎围拢认主",
        style_dna: "奇幻短剧电影实拍风格，暖金自然光与风化石墙",
        beats: [
          {
            gid: "G1",
            seconds: 30,
            title: "虎群认主",
            visual_desc: dirtyScript,
            camera_move: "中景稳推",
            audio_narration: '0-3秒旁白："Hari ini"（今天）',
            keyframe_prompt: "",
            video_prompt: "",
            bound_asset_tags: ["@[老虎群/白虎与橙虎多图参考]"],
            recommended_video_mode: "multimodal_ref",
          },
        ],
      },
      { storyboardOnly: true },
    );

    // Dirty placeholder should be cleanly absorbed into role_casting as creature without immediately blocking
    const absorbedRole = saved.blueprint.role_casting?.find((r) => r.role_name === "老虎群_白虎与橙虎");
    expect(absorbedRole).toMatchObject({ role_type: "creature", asset_uid: null, match_source: "unmatched" });

    // Simulate legacy BLOCKED group caused by missing binding in draw_groups.bindings_json
    const g1Uid = saved.groups[0].group_uid;
    db.prepare("UPDATE draw_groups SET bindings_json = ? WHERE group_uid = ?").run(
      JSON.stringify([{ name: "@[老虎群/白虎与橙虎多图参考]", tag: "@[老虎群/白虎与橙虎多图参考]", missing: true }]),
      g1Uid,
    );
    recomputeEpisodeDirtyState(db, epUid);
    const blockedRow = db.prepare("SELECT status, dirty_reason FROM draw_groups WHERE group_uid = ?").get(g1Uid) as {
      status: string;
      dirty_reason: string | null;
    };
    expect(blockedRow.status).toBe("BLOCKED");

    // 3. Test POST /creative/draft-asset-prompt across all 3 targetTypes
    const draftCreature = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/draft-asset-prompt`,
      payload: {
        targetType: "casting_role",
        roleName: "老虎群_白虎与橙虎",
        roleType: "creature",
        roleDesc: "威严的白虎与橙虎群伏在石崖前",
        dryRun: true,
      },
    });
    expect(draftCreature.statusCode).toBe(200);
    const creatureJson = draftCreature.json() as {
      ok: boolean;
      prompt: string;
      suggestedTagName: string;
      targetCategory: string;
      roleType: string;
    };
    expect(creatureJson.ok).toBe(true);
    expect(creatureJson.roleType).toBe("creature");
    expect(creatureJson.targetCategory).toBe("prop");
    expect(creatureJson.suggestedTagName).toBe("老虎群_白虎与橙虎");
    expect(creatureJson.prompt).toContain("严禁九宫格");
    expect(creatureJson.prompt).not.toContain("23-26秒");
    expect(creatureJson.prompt).not.toContain("虎之血脉");

    const draftStaging = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/draft-asset-prompt`,
      payload: { targetType: "shot_staging", gid: "G1", dryRun: true },
    });
    expect(draftStaging.statusCode).toBe(200);
    const stagingPrompt = (draftStaging.json() as { prompt: string }).prompt;
    expect(stagingPrompt).toContain("女主站在古老石阶前");
    expect(stagingPrompt).not.toContain("26-30秒");
    expect(stagingPrompt).not.toContain("她究竟是谁");
    expect(stagingPrompt).toContain("严禁九宫格");

    // 4. Setting role to text_only clears BLOCKED status immediately
    const textOnlyRes = await app.inject({
      method: "PUT",
      url: `/api/episodes/${epUid}/creative/casting`,
      payload: {
        casting: [
          {
            role_name: "老虎群_白虎与橙虎",
            role_type: "creature",
            role_desc: "白虎与橙虎",
            gids: ["G1"],
            asset_uid: null,
            asset_tag: null,
            match_source: "text_only",
          },
        ],
      },
    });
    expect(textOnlyRes.statusCode).toBe(200);
    const unblockedAfterTextOnly = db
      .prepare("SELECT status, dirty_reason FROM draw_groups WHERE group_uid = ?")
      .get(g1Uid) as { status: string; dirty_reason: string | null };
    expect(unblockedAfterTextOnly.status).toBe("SYNCED");
    expect(unblockedAfterTextOnly.dirty_reason).toBeNull();

    // 5. Generate creature asset safely -> registers as category='prop' without CHECK violation & binds cleanly
    const genRes = await app.inject({
      method: "POST",
      url: `/api/episodes/${epUid}/creative/generate-missing-assets`,
      payload: {
        roleNames: ["老虎群_白虎与橙虎"],
        customPrompts: { 老虎群_白虎与橙虎: creatureJson.prompt },
        dryRun: true,
      },
    });
    expect(genRes.statusCode).toBe(200);
    const genJson = genRes.json() as {
      generatedCount: number;
      casting: Array<{ role_name: string; asset_uid: string; asset_tag: string }>;
    };
    expect(genJson.generatedCount).toBe(1);
    const createdAsset = db
      .prepare("SELECT category, tag_name FROM assets WHERE asset_uid = ?")
      .get(genJson.casting[0].asset_uid) as { category: string; tag_name: string };
    expect(createdAsset.category).toBe("prop");
    expect(createdAsset.tag_name).toBe("@老虎群_白虎与橙虎");
  });

  it("strips burned-in on-screen subtitle directives while keeping spoken English dialogue intact across prompt compile and dreamina compile", () => {
    const cr03DirtyPrompt = `【G1｜30秒｜9:16】
【画面风格与环境】
竖屏短剧投流质感，明亮自然光。
【参考绑定】
神秘男性｜@弗兰克-高定西装｜结尾微笑
【本场空间站位】
@弗兰克-高定西装：站在山林前景。
【人物声音】
@弗兰克-高定西装｜低沉男声
对白语言：English；仅引号内为实际发声台词。
【逐镜画面与声音】
镜头1〔0–26秒〕：
镜头位置：中景；主角回头。
运镜：随@玛丽莎-连衣裙配羊绒披肩回头快速短推，字幕在画面中央短暂停顿出现。
表演：主角大喊：“Sumi!”
镜头2〔26–30秒〕：
镜头位置：近景。
运镜：固定定格。
表演：@弗兰克-高定西装 对镜头说：“They only bite traitors.”右下角逐字出现字幕“谁是叛徒？”，黑豹低吼与悬念冲击音叠加，画面定格。
【结束状态】
@弗兰克-高定西装：面向镜头微笑。
关键道具与承接：水帘持续落水，右下角字幕“谁是叛徒？”完成定格收口。`;

    const directStripped = stripOnscreenSubtitleDirectives(cr03DirtyPrompt);
    expect(directStripped).not.toContain("谁是叛徒？");
    expect(directStripped).not.toContain("右下角字幕");

    const guarded = ensureCleanFeedVisualGuard(cr03DirtyPrompt);
    expect(guarded).not.toContain("谁是叛徒？");
    expect(guarded).not.toContain("右下角逐字出现字幕");
    expect(guarded).not.toContain("短暂停顿出现");
    expect(guarded).not.toContain("在画面中央");
    expect(guarded).toContain("全程纯净无字实拍画面，严禁画面中出现任何屏幕字幕");
    expect(guarded).toContain("随@玛丽莎-连衣裙配羊绒披肩回头快速短推。");
    expect(guarded).toContain("：“They only bite traitors.”，黑豹低吼与悬念冲击音叠加，画面定格。");
    expect(guarded).toContain("：“Sumi!”");
    expect(guarded).toContain("关键道具与承接：水帘持续落水。");

    // Verify compilePromptWithNodeRefs (Dreamina CLI submission pipeline) also applies the clean-feed guard automatically
    const compiled = compilePromptWithNodeRefs(cr03DirtyPrompt, new Map([["@弗兰克-高定西装", "node_frank_1"]]));
    expect(compiled).toContain("{{node:node_frank_1}}");
    expect(compiled).not.toContain("谁是叛徒？");
    expect(compiled).toContain("“They only bite traitors.”");
    expect(compiled).toContain("严禁画面中出现任何屏幕字幕");
  });

  it("provides ultra_light/balanced minimal-video proxy profiles and seeds native video VLM engines", () => {
    expect(getVideoProxyProfile("ultra_light")).toEqual({
      preset: "ultra_light",
      shortEdge: 360,
      fps: 1,
      crf: 32,
      audioBitrate: "24k",
    });
    expect(getVideoProxyProfile("balanced")).toEqual({
      preset: "balanced",
      shortEdge: 480,
      fps: 2,
      crf: 28,
      audioBitrate: "32k",
    });

    seedDefaultAiEngines(db);
    const rows = db
      .prepare(
        "SELECT id, protocol, engine_type FROM ai_engines WHERE id IN ('vlm_antigravity_video', 'vlm_gemini_api_video', 'vlm_openrouter_video')",
      )
      .all() as Array<{ id: string; protocol: string; engine_type: string }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("vlm_antigravity_video")?.protocol).toBe("antigravity-video");
    expect(byId.get("vlm_gemini_api_video")?.protocol).toBe("gemini");
    expect(byId.get("vlm_openrouter_video")?.engine_type).toBe("vlm");
  });

  it("supports multi-proposal ideation (manual & video library), 4D variant matrix dryRun, DB variant columns, and delivery export", async () => {
    expect(buildTakeVideoFileName("CR03", "G1", 2, "露西白裙 EN")).toBe("CR03_G1_露西白裙_EN_卡2.mp4");
    expect(buildTakeVideoFileName("CR03", "G1", 1)).toBe("CR03_G1_卡1.mp4");

    const harmonized = harmonizeSwappedAssetPrompt(
      "镜头1：@玛丽莎-红裙 穿着红裙走入大厅；玛丽莎回头。",
      "@玛丽莎-红裙",
      "@露西-白礼服",
      "露西",
    );
    expect(harmonized).toContain("@露西-白礼服");
    expect(harmonized).toContain("白礼服");
    expect(harmonized).not.toContain("@玛丽莎-红裙");
    expect(harmonized).toContain("【换装一致性】@露西-白礼服");

    const styled = applyStyleAndHookOverrides(
      "【画面风格与环境】写实电影光影。\n【逐镜画面与声音】女主转身。",
      { styleOverride: "暗黑冷调悬疑", hookOverride: "开场雨夜雷鸣闪回" },
    );
    expect(styled).toContain("【变体画风微调】暗黑冷调悬疑");
    expect(styled).toContain("【变体前3秒Hook强开场】开场雨夜雷鸣闪回");

    const takeCols = (db.prepare("PRAGMA table_info(video_takes)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(takeCols).toEqual(expect.arrayContaining(["variant_key", "variant_label", "variant_meta_json"]));

    const ff = findFfmpeg();
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: {
        project_code: "VFLOW",
        project_name: "多方案与变体交付测试",
        nas_root_path: tmpRoot,
        workspace_mode: "creative",
        default_category: "drama_promo",
      },
    });
    expect(projRes.statusCode).toBe(200);

    const crRes = await app.inject({
      method: "POST",
      url: "/api/projects/VFLOW/creatives",
      payload: { title: "多方案测试单", source_type: "MANUAL_BRIEF" },
    });
    expect(crRes.statusCode).toBe(200);
    const epUid = (crRes.json() as { ep_uid: string }).ep_uid;

    // Manual brief multi-proposal ideation (dryRun)
    const manualRes = await ideateFromManualBrief(db, {
      epUid,
      briefText: "女主雨夜持契约书推门质问总裁，30秒内完成身份反转。",
      count: 3,
      dialogueLanguage: "English",
      dryRun: true,
    });
    expect(manualRes.addedProposals.length).toBe(3);
    expect(manualRes.proposals[0].source_mode).toBe("manual");

    // Video library multi-proposal ideation (dryRun)
    const sampleVid = path.join(tmpRoot, "ref_multi_var.mp4");
    execFileSync(ff, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=360x640:d=2",
      "-r",
      "12",
      sampleVid,
    ]);
    const imp = await importProjectVideos(db, "VFLOW", { items: [{ videoPath: sampleVid, title: "爆款原片" }] });
    const vaUid = imp.imported[0].va_uid;
    db.prepare("UPDATE project_video_analyses SET analysis_meta_json = ?, status = 'PREPROCESSED' WHERE va_uid = ?").run(
      JSON.stringify({
        video_path: sampleVid,
        duration_sec: 30,
        resolution: "360x640",
        contact_sheet_path: "",
        segments: [
          {
            index: 1,
            start_sec: 0,
            end_sec: 30,
            duration_sec: 30,
            start_frame_path: "",
            mid_frame_path: "",
            visual_caption: "绿幕参考快切",
          },
        ],
        analyzed_at: new Date().toISOString(),
      }),
      vaUid,
    );
    const vidIdeate = await ideateVideoAnalysisProposals(db, vaUid, {
      count: 4,
      angles: ["light_swap", "hook_variant", "twist_upgrade", "deep_reimagine"],
      dryRun: true,
    });
    expect(vidIdeate.addedProposals.length).toBe(4);
    expect(vidIdeate.addedProposals[0].source_mode).toBe("video");

    // Insert draw_group + dryRun 4D matrix fission (2 variants x 2 takes = 4 nodes)
    const grpUid = "G_VFLOW_1";
    db.prepare(
      `INSERT INTO draw_groups (group_uid, ep_uid, gid, order_index, seconds, aspect, model, resolution, video_mode, bindings_json, shots_json, prompt_text)
       VALUES (?, ?, 'G1', 1, 30, '9:16', 'dreamina_happywan', '480P', 'multimodal_ref', '[]', '[]', '【画面风格与环境】写实光线。\n对白语言：中文；\n【逐镜画面与声音】女主开口：“是谁？”')`,
    ).run(grpUid, epUid);

    const matrix4d = await pushCreativeMatrixToDreamina(db, epUid, {
      dryRun: true,
      mode: "stage_only",
      variants: [
        { name: "英文悬疑版", replacements: [], targetLanguage: "English", styleOverride: "冷调", takesCount: 2 },
        { name: "印尼爽感版", replacements: [], targetLanguage: "Bahasa Indonesia", hookOverride: "雷雨暴击开场", takesCount: 2 },
      ],
    });
    expect(matrix4d.ok).toBe(true);
    expect(matrix4d.totalNodes).toBe(4);
    expect(matrix4d.results[0].promptText).toContain("English");
    expect(matrix4d.results[0].promptText).toContain("【变体画风微调】冷调");
    expect(matrix4d.results[2].promptText).toContain("Bahasa Indonesia");
    expect(matrix4d.results[2].promptText).toContain("【变体前3秒Hook强开场】雷雨暴击开场");

    // Batch project draw dryRun
    const projBatch = await batchPushProjectEpisodesToDreamina(db, {
      projectCode: "VFLOW",
      epUids: [epUid],
      mode: "stage_only",
      takesCount: 2,
      targetLanguages: ["English"],
      dryRun: true,
    });
    expect(projBatch.ok).toBe(true);
    expect(projBatch.totalNodes).toBe(2);

    // Completed take with variant_label -> delivery export
    const epRow = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as { episode_id: string };
    const epTakesDir = path.join(tmpRoot, "VFLOW_多方案与变体交付测试", "episodes", epRow.episode_id, "05_takes");
    fs.mkdirSync(epTakesDir, { recursive: true });
    const fakeMp4 = path.join(epTakesDir, buildTakeVideoFileName(epRow.episode_id, "G1", 1, "英文悬疑版"));
    fs.writeFileSync(fakeMp4, "fake_mp4_bytes");
    db.prepare(
      `INSERT INTO video_takes (take_uid, group_uid, take_num, rel_file_path, timeline_role, status, variant_key, variant_label)
       VALUES (?, ?, 1, ?, 'MAIN_V1', 'COMPLETED', '英文悬疑版', '英文悬疑版')`,
    ).run(`${grpUid}_take1`, grpUid, `05_takes/${path.basename(fakeMp4)}`);

    const exported = exportDeliveryTakes(db, { projectCode: "VFLOW", epUids: [epUid] });
    expect(exported.ok).toBe(true);
    expect(exported.exportedCount).toBe(1);
    expect(exported.files[0].variantLabel).toBe("英文悬疑版");
    expect(exported.files[0].fileName).toContain("英文悬疑版");
    expect(fs.existsSync(exported.files[0].absPath)).toBe(true);
  });

  it("reports version 1.1.3 on /api/health, allows http://tauri.localhost CORS, and resolves OPENTAKE_FFMPEG / OPENTAKE_FFPROBE env overrides", async () => {
    const server = buildServer(db);
    try {
      const res = await server.inject({
        method: "GET",
        url: "/api/health",
        headers: { origin: "http://tauri.localhost" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("http://tauri.localhost");
      const body = res.json() as { ok: boolean; version: string };
      expect(body.ok).toBe(true);
      expect(body.version).toBe("1.1.3");
    } finally {
      await server.close();
    }

    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "opentake-bin-override-"));
    const fakeFfmpeg = path.join(fakeBinDir, "ffmpeg.exe");
    const fakeFfprobe = path.join(fakeBinDir, "ffprobe.exe");
    fs.writeFileSync(fakeFfmpeg, "stub");
    fs.writeFileSync(fakeFfprobe, "stub");
    const prevFfmpeg = process.env.OPENTAKE_FFMPEG;
    const prevFfprobe = process.env.OPENTAKE_FFPROBE;
    try {
      process.env.OPENTAKE_FFMPEG = fakeFfmpeg;
      process.env.OPENTAKE_FFPROBE = fakeFfprobe;
      expect(resolveFfmpegBinary()).toBe(fakeFfmpeg);
      expect(resolveFfprobeBinary()).toBe(fakeFfprobe);
    } finally {
      if (prevFfmpeg === undefined) delete process.env.OPENTAKE_FFMPEG;
      else process.env.OPENTAKE_FFMPEG = prevFfmpeg;
      if (prevFfprobe === undefined) delete process.env.OPENTAKE_FFPROBE;
      else process.env.OPENTAKE_FFPROBE = prevFfprobe;
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    }
  });

  it("prepares Windows .cmd shims via cmd.exe /d /s /c without shell:true while passing native executables directly", () => {
    const winExe = prepareCliCommand("C:\\Program Files\\ffmpeg\\ffmpeg.exe", ["-version"], "win32");
    expect(winExe.command).toBe("C:\\Program Files\\ffmpeg\\ffmpeg.exe");
    expect(winExe.args).toEqual(["-version"]);
    expect(winExe.windowsVerbatimArguments).toBeUndefined();

    const winCmd = prepareCliCommand("codex.cmd", ["exec", "--sandbox", "read-only", "hello world"], "win32");
    expect(winCmd.command.toLowerCase()).toContain("cmd.exe");
    expect(winCmd.windowsVerbatimArguments).toBe(true);
    expect(winCmd.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(winCmd.args[3]).toContain("codex.cmd");
    expect(winCmd.args[3]).toContain('"hello world"');

    const posix = prepareCliCommand("codex", ["--version"], "linux");
    expect(posix).toEqual({ command: "codex", args: ["--version"] });
  });
});
