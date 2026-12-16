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
import { getRepoRoot, initDatabase, type StudioDb } from "../orchestrator/db.js";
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
import { computeDrawHash, recomputeEpisodeDirtyState } from "../orchestrator/fingerprint.js";
import { applyMissingAssetFixToDraft } from "../orchestrator/issue-batch.js";
import { discoverLlmProviders, selectLlmProvider } from "../orchestrator/llm-discovery.js";
import { readProjectTextFile, scanProjectOutputs } from "../orchestrator/project-outputs.js";
import {
  applyTicketPromptAndLock,
  createStructuredReworkTicket,
  hotSwapTakeIntoTimeline,
} from "../orchestrator/rework-service.js";
import { buildServer } from "../orchestrator/server.js";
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
  auditProjectCanvases,
  buildStagingImagePrompt,
  compilePromptWithNodeRefs,
  evaluateStagingImageNeed,
  getCanvasBatchMeta,
  injectStagingRefIntoVideoPrompt,
  isCanvasUnavailableError,
  isTransientDreaminaError,
  isTransientUploadOrCanvasError,
  listProjectCanvasBatches,
} from "../workers/dreamina-worker.js";
import { ingestDraftMarkdown, recheckAndIngestDraft, retimeGroupAndRecheck } from "../workers/skill-runner.js";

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
});
