import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runWithConcurrency } from "./concurrency.js";
import { getRepoRoot, type StudioDb } from "./db.js";
import { formatEpisodeCnPrefix, resolveEpisodeFile } from "./episode-files.js";
import { getEpisodeDir, getProjectDir } from "./fingerprint.js";
import { createStructuredReworkTicket } from "./rework-service.js";
import { sseHub } from "./sse.js";
import { loadStudioSettings } from "./studio-settings.js";
import { buildEpisodeTimeline } from "./timeline-bridge.js";
import type { DrawGroupRow, EpisodeRow, ParsedShot, ProjectRow, VideoTakeRow } from "./types.js";
import { invokeSelectedLlm } from "../workers/skill-runner.js";
import { isLocalCodexCliAvailable, runCodexDirectorTurn } from "../workers/codex-director.js";

const execFileAsync = promisify(execFile);

export type AiEditGoal = "tighten_pacing" | "emotion_beats" | "dialogue_sync" | "custom";

export interface AiEditAction {
  id: string;
  type: "trim" | "switch_take" | "flag_rework";
  group_uid: string;
  gid: string;
  take_uid?: string;
  trim_in_sec?: number;
  trim_out_sec?: number;
  reason: string;
  defect_tags?: string[];
  timecode_sec?: number;
}

export interface AiEditPlanResult {
  epUid: string;
  goal: AiEditGoal;
  usedProviderId: string;
  summary: string;
  actions: AiEditAction[];
}

export function getFfmpegBinary(): string {
  const repo = getRepoRoot();
  const bundled = path.join(repo, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
  if (fs.existsSync(bundled)) return bundled;
  return loadStudioSettings().ffmpegPath || "ffmpeg";
}

function formatSrtTime(totalSec: number): string {
  const clamped = Math.max(0, totalSec);
  const hours = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000) % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(mins).padStart(2, "0")}:` +
    `${String(secs).padStart(2, "0")},` +
    `${String(ms).padStart(3, "0")}`
  );
}

export async function detectTrimPointsWithFfmpeg(
  videoPath: string,
  nominalSec: number,
): Promise<{ trimInSec: number; trimOutSec: number | null; durationSec: number }> {
  let durationSec = nominalSec;
  if (!fs.existsSync(videoPath)) {
    return { trimInSec: 0, trimOutSec: null, durationSec };
  }

  try {
    const { stderr } = await execFileAsync(
      getFfmpegBinary(),
      [
        "-i",
        videoPath,
        "-af",
        "silencedetect=noise=-35dB:d=0.25",
        "-vf",
        "scale=160:-2,blackdetect=d=0.12:pix_th=0.10",
        "-f",
        "null",
        "-",
      ],
      { timeout: 25_000, windowsHide: true },
    );

    const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
      durationSec = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
    }

    let trimInSec = 0;
    let trimOutSec: number | null = null;

    // Leading black frames or leading silence up to 1.2s max
    for (const m of stderr.matchAll(/black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)/g)) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start <= 0.15 && end > trimInSec && end <= 1.2) {
        trimInSec = Math.max(trimInSec, Number((end + 0.04).toFixed(2)));
      } else if (start >= Math.max(2.0, durationSec - 1.5) && durationSec - start <= 1.5) {
        trimOutSec = Math.min(trimOutSec ?? durationSec, Number(Math.max(trimInSec + 1.5, start).toFixed(2)));
      }
    }

    for (const m of stderr.matchAll(/silence_start:\s*(\d+(?:\.\d+)?)/g)) {
      const sStart = Number(m[1]);
      if (sStart >= Math.max(2.0, durationSec - 1.4) && durationSec - sStart <= 1.4) {
        const candidateOut = Number(Math.max(trimInSec + 1.5, sStart + 0.1).toFixed(2));
        if (candidateOut < durationSec - 0.15 && candidateOut >= durationSec * 0.6) {
          trimOutSec = trimOutSec ? Math.min(trimOutSec, candidateOut) : candidateOut;
        }
      }
    }

    if (trimInSec > durationSec * 0.35) trimInSec = 0;
    if (trimOutSec !== null && trimOutSec <= trimInSec + 0.8) {
      trimOutSec = null;
    }

    return { trimInSec, trimOutSec, durationSec };
  } catch {
    return { trimInSec: 0, trimOutSec: null, durationSec };
  }
}

export function generateEpisodeSrt(
  db: StudioDb,
  epUid: string,
): { srtPath: string; cueCount: number } {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  const cues: Array<{ idx: number; start: number; end: number; text: string }> = [];
  let cursor = 0;
  let cueIdx = 1;

  for (const g of groups) {
    const mainTake = db
      .prepare(
        "SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' AND rel_file_path IS NOT NULL ORDER BY is_recommended DESC, CASE WHEN timeline_role = 'MAIN_V1' THEN 0 ELSE 1 END, take_num ASC LIMIT 1",
      )
      .get(g.group_uid) as VideoTakeRow | undefined;
    if (!mainTake) continue;

    const rawDur = mainTake.actual_duration_sec || g.seconds;
    const effIn = mainTake.trim_in_sec || 0;
    const effOut = mainTake.trim_out_sec && mainTake.trim_out_sec > effIn ? mainTake.trim_out_sec : rawDur;
    const effDur = Math.max(0.2, effOut - effIn);

    let shots: ParsedShot[] = [];
    try {
      shots = JSON.parse(g.shots_json) as ParsedShot[];
    } catch {
      shots = [];
    }

    const totalShotSpan = Math.max(0.1, g.seconds);
    const scale = effDur / totalShotSpan;

    for (const s of shots) {
      const dialogueLines = (s.lines || []).map((l) => l.trim()).filter(Boolean);
      if (dialogueLines.length === 0) continue;
      const relStart = Math.max(0, (s.start - effIn) * scale);
      const relEnd = Math.min(effDur, Math.max(relStart + 0.5, (s.end - effIn) * scale));
      if (relEnd <= relStart) continue;
      cues.push({
        idx: cueIdx++,
        start: cursor + relStart,
        end: cursor + relEnd,
        text: dialogueLines.join("\n"),
      });
    }

    cursor += effDur;
  }

  const timelineDir = path.join(epDir, "06_timeline");
  fs.mkdirSync(timelineDir, { recursive: true });
  const srtPath = path.join(timelineDir, `${formatEpisodeCnPrefix(ep.episode_id)}_字幕.srt`);
  const srtContent = cues
    .map((c) => `${c.idx}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`)
    .join("\n");
  fs.writeFileSync(srtPath, srtContent, "utf-8");

  return { srtPath, cueCount: cues.length };
}

export async function smartAutoRoughCut(
  db: StudioDb,
  epUid: string,
  opts: {
    autoTrim?: boolean;
    autoSelectBestTake?: boolean;
    generateSrt?: boolean;
    forceRetrim?: boolean;
  } = {},
): Promise<{
  bundlePath: string;
  totalFrames: number;
  totalSec: number;
  clips: number;
  trimmedCount: number;
  selectedTakesCount: number;
  srtPath: string | null;
  srtCues: number;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  let selectedTakesCount = 0;
  let trimmedCount = 0;

  const trimCandidates: Array<{ g: DrawGroupRow; mainTake: VideoTakeRow; absPath: string }> = [];

  db.transaction(() => {
    for (const g of groups) {
      const completed = db
        .prepare("SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' AND rel_file_path IS NOT NULL ORDER BY take_num ASC")
        .all(g.group_uid) as VideoTakeRow[];
      const diskValid = completed.filter((t) => t.rel_file_path && fs.existsSync(path.join(epDir, t.rel_file_path)));
      if (diskValid.length === 0) continue;

      let mainTake = diskValid.find((t) => t.timeline_role === "MAIN_V1");
      if (opts.autoSelectBestTake !== false && (!mainTake || diskValid.length > 1 && !diskValid.some((t) => t.is_recommended === 1))) {
        // Pick closest duration to planned group.seconds & non-stale
        const sorted = [...diskValid].sort((a, b) => {
          if (a.is_stale !== b.is_stale) return a.is_stale - b.is_stale;
          const da = Math.abs((a.actual_duration_sec || g.seconds) - g.seconds);
          const dbDiff = Math.abs((b.actual_duration_sec || g.seconds) - g.seconds);
          return da - dbDiff;
        });
        const best = sorted[0];
        if (!mainTake || best.take_uid !== mainTake.take_uid) {
          db.prepare(
            "UPDATE video_takes SET timeline_role = 'STANDBY_TRACK', is_recommended = 0 WHERE group_uid = ?",
          ).run(g.group_uid);
          db.prepare(
            "UPDATE video_takes SET timeline_role = 'MAIN_V1', is_recommended = 1 WHERE take_uid = ?",
          ).run(best.take_uid);
          mainTake = best;
          selectedTakesCount += 1;
        }
      }

      if (!mainTake) mainTake = diskValid[0];

      if (opts.autoTrim !== false && (opts.forceRetrim || (!mainTake.trim_in_sec && mainTake.trim_out_sec == null))) {
        trimCandidates.push({
          g,
          mainTake,
          absPath: path.join(epDir, mainTake.rel_file_path!),
        });
      }
    }
  })();

  if (trimCandidates.length > 0) {
    const workerConcurrency = Math.min(4, Math.max(2, os.cpus().length || 2));
    const detectedList = await runWithConcurrency(trimCandidates, workerConcurrency, async (item) => ({
      item,
      detected: await detectTrimPointsWithFfmpeg(item.absPath, item.g.seconds),
    }));

    db.transaction(() => {
      const stmtUpdate = db.prepare(
        "UPDATE video_takes SET actual_duration_sec = COALESCE(actual_duration_sec, ?), trim_in_sec = ?, trim_out_sec = ? WHERE take_uid = ?",
      );
      for (const { item, detected } of detectedList) {
        if (detected.trimInSec > 0 || detected.trimOutSec !== null || detected.durationSec !== item.mainTake.actual_duration_sec) {
          stmtUpdate.run(detected.durationSec, detected.trimInSec, detected.trimOutSec, item.mainTake.take_uid);
          if (detected.trimInSec > 0 || detected.trimOutSec !== null) {
            trimmedCount += 1;
          }
        }
      }
    })();
  }

  let srtPath: string | null = null;
  let srtCues = 0;
  if (opts.generateSrt !== false) {
    const srtRes = generateEpisodeSrt(db, epUid);
    srtPath = srtRes.srtPath;
    srtCues = srtRes.cueCount;
  }

  const built = await buildEpisodeTimeline(db, epUid);
  return {
    ...built,
    trimmedCount,
    selectedTakesCount,
    srtPath,
    srtCues,
  };
}

export interface GroupSnapshot {
  group_uid: string;
  gid: string;
  nominal_seconds: number;
  prompt_summary: string;
  dialogue_lines: string[];
  takes: Array<{
    take_uid: string;
    take_num: number;
    role: string;
    duration_sec: number;
    trim_in_sec: number;
    trim_out_sec: number | null;
  }>;
}

export function buildGroupSnapshots(db: StudioDb, epUid: string): GroupSnapshot[] {
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  return groups.map((g) => {
    const takes = db
      .prepare("SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' ORDER BY take_num ASC")
      .all(g.group_uid) as VideoTakeRow[];
    let shots: ParsedShot[] = [];
    try {
      shots = JSON.parse(g.shots_json) as ParsedShot[];
    } catch {
      shots = [];
    }
    return {
      group_uid: g.group_uid,
      gid: g.gid,
      nominal_seconds: g.seconds,
      prompt_summary: g.prompt_text.slice(0, 220),
      dialogue_lines: shots.flatMap((s) => s.lines),
      takes: takes.map((t) => ({
        take_uid: t.take_uid,
        take_num: t.take_num,
        role: t.timeline_role,
        duration_sec: t.actual_duration_sec || g.seconds,
        trim_in_sec: t.trim_in_sec || 0,
        trim_out_sec: t.trim_out_sec,
      })),
    };
  });
}

export function validateAiEditActions(
  rawActions: unknown[],
  groupSnapshots: GroupSnapshot[],
): AiEditAction[] {
  const groupMap = new Map(groupSnapshots.map((g) => [g.group_uid, g]));
  const validated: AiEditAction[] = [];

  for (let i = 0; i < rawActions.length; i += 1) {
    const raw = (rawActions[i] || {}) as Record<string, unknown>;
    const type = raw.type;
    if (type !== "trim" && type !== "switch_take" && type !== "flag_rework") continue;
    const gInfo = groupMap.get(String(raw.group_uid || ""));
    if (!gInfo) continue;

    if (type === "trim") {
      const targetTake =
        gInfo.takes.find((t) => t.take_uid === String(raw.take_uid || "")) ||
        gInfo.takes.find((t) => t.role === "MAIN_V1") ||
        gInfo.takes[0];
      if (!targetTake) continue;
      const maxDur = Math.max(2, targetTake.duration_sec);
      const tIn = Math.max(0, Math.min(maxDur - 1.5, Number(raw.trim_in_sec ?? 0) || 0));
      const rawOut = raw.trim_out_sec != null ? Number(raw.trim_out_sec) : maxDur;
      const tOut = Math.max(tIn + 1.5, Math.min(maxDur, Number.isFinite(rawOut) ? rawOut : maxDur));
      validated.push({
        id: String(raw.id || `act_${i + 1}`),
        type,
        group_uid: gInfo.group_uid,
        gid: gInfo.gid,
        take_uid: targetTake.take_uid,
        trim_in_sec: Number(tIn.toFixed(2)),
        trim_out_sec: Number(tOut.toFixed(2)),
        reason: String(raw.reason || "优化入出点节奏"),
      });
    } else if (type === "switch_take") {
      const targetTake = gInfo.takes.find((t) => t.take_uid === String(raw.take_uid || ""));
      if (!targetTake) continue;
      validated.push({
        id: String(raw.id || `act_${i + 1}`),
        type,
        group_uid: gInfo.group_uid,
        gid: gInfo.gid,
        take_uid: targetTake.take_uid,
        reason: String(raw.reason || `切换 Take ${targetTake.take_num} 为主轨`),
      });
    } else {
      validated.push({
        id: String(raw.id || `act_${i + 1}`),
        type: "flag_rework",
        group_uid: gInfo.group_uid,
        gid: gInfo.gid,
        reason: String(raw.reason || "AI 导演建议该单元打回返修"),
        defect_tags: Array.isArray(raw.defect_tags) ? raw.defect_tags.map(String) : ["节奏/剧情不匹配"],
        timecode_sec: typeof raw.timecode_sec === "number" ? raw.timecode_sec : undefined,
      });
    }
  }

  return validated;
}

export function extractFirstJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  }
  return JSON.parse(cleaned) as Record<string, unknown>;
}

const GOAL_GUIDANCE: Record<AiEditGoal, string> = {
  tighten_pacing: "目标：紧凑化短剧节奏。优先裁剪片段首尾静止帧、无效气口和拖沓空镜，让前3秒冲突立起，单镜切换更利落。",
  emotion_beats: "目标：情绪卡点与多卡优选。对照剧本冲突峰值，评估是否存在更适合切为主轨的备选 Take，对情绪衔接断开的单元标注裁剪或返修。",
  dialogue_sync: "目标：台词与画面时长对齐核对。核对每个单元内的台词长度与实际成片时长是否匹配，提出 trim 裁切或打回重抽建议。",
  custom: "目标：严格遵循导演/剪辑师自定义剪辑需求，产出可精确执行的剪辑与返修指令。",
};

export async function generateAiEditPlan(
  db: StudioDb,
  epUid: string,
  opts: { goal: AiEditGoal; customInstruction?: string; providerId?: string },
): Promise<AiEditPlanResult> {
  // Prefer full local Codex CLI capabilities (vision frames + workspace inspection + JSON schema)
  if ((!opts.providerId || opts.providerId === "codex") && (await isLocalCodexCliAvailable())) {
    const turn = await runCodexDirectorTurn(db, epUid, {
      goal: opts.goal,
      message: opts.customInstruction,
    });
    return {
      epUid,
      goal: opts.goal,
      usedProviderId: turn.usedProviderId,
      summary: turn.summary,
      actions: turn.actions,
    };
  }

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const projectDir = getProjectDir(proj);

  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  const sbPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
  const scriptExcerpt = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8").slice(0, 2600) : "";
  const sbExcerpt = fs.existsSync(sbPath) ? fs.readFileSync(sbPath, "utf-8").slice(0, 2600) : "";

  const groupSnapshots = buildGroupSnapshots(db, epUid);

  const systemPrompt = [
    "你是魔光 AI 短剧导演兼高级剪辑指导，正在分析一整集的剧本、分镜与抽卡时间线素材，制定自动化粗剪方案。",
    "你必须输出纯 JSON（不要额外散文），JSON 格式为：",
    `{
  "summary": "简明扼要的整集剪辑节奏诊断（80字内）",
  "actions": [
    {
      "id": "act_1",
      "type": "trim" | "switch_take" | "flag_rework",
      "group_uid": "必须精确使用输入中的 group_uid",
      "gid": "G1",
      "take_uid": "对应 take_uid（trim 和 switch_take 必填）",
      "trim_in_sec": 0.4,
      "trim_out_sec": 12.2,
      "defect_tags": ["人物崩坏/穿模"],
      "reason": "剪辑理由（中文，35字内）"
    }
  ]
}`,
    "规则：",
    "1. 只对真正需要优化的单元提出 action（一般 2~8 条），不要为凑数修改所有卡片。",
    "2. trim 动作的 trim_in_sec >= 0 且 trim_out_sec <= 该 take 的 duration_sec，且保留至少 1.5 秒有效时长。",
    "3. switch_take 只能切向该 group 下确实存在的备用 take_uid。",
    "4. 只有剧本/台词/动作明显缺失或冲突极高时才用 flag_rework。",
  ].join("\n");

  const userPrompt = [
    `剧目：${proj.project_name} · 分集：${ep.episode_id}`,
    GOAL_GUIDANCE[opts.goal] || GOAL_GUIDANCE.tighten_pacing,
    opts.customInstruction ? `剪辑师附加指示：${opts.customInstruction}` : "",
    `\n【当前时间线各生成单元与视频 Take】\n${JSON.stringify(groupSnapshots, null, 2)}`,
    scriptExcerpt ? `\n【本集剧本参考】\n${scriptExcerpt}` : "",
    sbExcerpt ? `\n【本集分镜设计参考】\n${sbExcerpt}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const resp = await invokeSelectedLlm(
    opts.providerId,
    systemPrompt,
    [{ role: "user", content: userPrompt }],
    projectDir,
  );

  const parsed = extractFirstJsonObject(resp.text);
  const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
  const validated = validateAiEditActions(rawActions, groupSnapshots);

  return {
    epUid,
    goal: opts.goal,
    usedProviderId: resp.usedProviderId,
    summary: String(parsed.summary || `AI 已完成全集分析，生成 ${validated.length} 条可应用剪辑建议`),
    actions: validated,
  };
}

export async function applyAiEditPlan(
  db: StudioDb,
  epUid: string,
  actions: AiEditAction[],
): Promise<{
  ok: boolean;
  appliedTrim: number;
  appliedSwitch: number;
  flaggedRework: number;
  bundlePath: string;
  totalSec: number;
  clips: number;
  srtPath: string;
}> {
  let appliedTrim = 0;
  let appliedSwitch = 0;
  let flaggedRework = 0;

  for (const act of actions) {
    if (act.type === "switch_take" && act.take_uid) {
      db.prepare(
        "UPDATE video_takes SET timeline_role = 'STANDBY_TRACK', is_recommended = 0 WHERE group_uid = ? AND take_uid != ? AND timeline_role = 'MAIN_V1'",
      ).run(act.group_uid, act.take_uid);
      db.prepare(
        "UPDATE video_takes SET timeline_role = 'MAIN_V1', is_recommended = 1 WHERE take_uid = ?",
      ).run(act.take_uid);
      appliedSwitch += 1;
    } else if (act.type === "trim" && act.take_uid) {
      const tIn = Math.max(0, act.trim_in_sec ?? 0);
      const tOut = act.trim_out_sec ?? null;
      db.prepare(
        "UPDATE video_takes SET trim_in_sec = ?, trim_out_sec = ? WHERE take_uid = ?",
      ).run(tIn, tOut, act.take_uid);
      appliedTrim += 1;
    } else if (act.type === "flag_rework") {
      await createStructuredReworkTicket(db, {
        epUid,
        groupUid: act.group_uid,
        mode: "redraw",
        timecodeSec: act.timecode_sec,
        defectTags: act.defect_tags,
        reasonCategory: "EDIT_PACING",
        comment: `[AI剪辑导演建议] ${act.reason}`,
      });
      flaggedRework += 1;
    }
  }

  const srtRes = generateEpisodeSrt(db, epUid);
  const built = await buildEpisodeTimeline(db, epUid);
  sseHub.broadcast("timeline:built", { ep_uid: epUid, bundlePath: built.bundlePath, totalSec: built.totalSec });

  return {
    ok: true,
    appliedTrim,
    appliedSwitch,
    flaggedRework,
    bundlePath: built.bundlePath,
    totalSec: built.totalSec,
    clips: built.clips,
    srtPath: srtRes.srtPath,
  };
}
