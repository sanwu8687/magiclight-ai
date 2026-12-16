import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { generateEpisodeSrt, getFfmpegBinary } from "./auto-editor.js";
import { runWithConcurrency } from "./concurrency.js";
import type { StudioDb } from "./db.js";
import { formatEpisodeCnPrefix, resolveEpisodeFile } from "./episode-files.js";
import { getEpisodeDir } from "./fingerprint.js";
import { sseHub } from "./sse.js";
import { buildEpisodeTimeline, exportEpisodeTimeline } from "./timeline-bridge.js";
import type { DrawGroupRow, EpisodeRow, ProjectRow, VideoTakeRow } from "./types.js";

const execFileAsync = promisify(execFile);

export type DeliveryQcSeverity = "PASS" | "WARN" | "BLOCK";

export interface DeliveryQcItem {
  id: string;
  category: "tickets" | "media" | "stale" | "duration" | "subtitle" | "timeline";
  severity: DeliveryQcSeverity;
  title: string;
  detail: string;
  actionHint?: "open_rework" | "smart_build" | "generate_srt";
}

export interface DeliveryQcReport {
  epUid: string;
  episodeId: string;
  status: DeliveryQcSeverity;
  checkedAt: string;
  totalDurationSec: number;
  clipCount: number;
  totalGroups: number;
  openTicketsCount: number;
  srtExists: boolean;
  srtCues: number;
  bundleExists: boolean;
  items: DeliveryQcItem[];
}

export interface DeliveryPackageResult {
  ok: boolean;
  epUid: string;
  episodeId: string;
  outputDir: string;
  mp4Path: string | null;
  srtPath: string | null;
  fcpxmlPath: string | null;
  xmemlPath: string | null;
  bundlePath: string;
  reportPath: string;
  totalDurationSec: number;
  qc: DeliveryQcReport;
}

interface PlayableClipSpec {
  gid: string;
  takeUid: string;
  absPath: string;
  trimIn: number;
  trimOut: number;
  effDur: number;
  isStale: boolean;
}

function parseAspectDimensions(aspect: string): { width: number; height: number } {
  if (aspect === "16:9") return { width: 1280, height: 720 };
  if (aspect === "1:1") return { width: 720, height: 720 };
  if (aspect === "3:4") return { width: 720, height: 960 };
  if (aspect === "4:3") return { width: 960, height: 720 };
  return { width: 720, height: 1280 };
}

function collectPlayableClips(db: StudioDb, epDir: string, epUid: string): {
  groups: DrawGroupRow[];
  clips: PlayableClipSpec[];
  missingGids: string[];
} {
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  const clips: PlayableClipSpec[] = [];
  const missingGids: string[] = [];

  for (const g of groups) {
    const takes = db
      .prepare(
        "SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' AND rel_file_path IS NOT NULL ORDER BY is_recommended DESC, CASE WHEN timeline_role = 'MAIN_V1' THEN 0 ELSE 1 END, take_num ASC",
      )
      .all(g.group_uid) as VideoTakeRow[];

    const validTakes = takes.filter((t) => fs.existsSync(path.join(epDir, t.rel_file_path!)));
    if (validTakes.length === 0) {
      missingGids.push(g.gid);
      continue;
    }

    const mainTake = validTakes[0];
    const dur = Math.max(0.1, mainTake.actual_duration_sec || g.seconds);
    const trimIn = Math.max(0, mainTake.trim_in_sec || 0);
    const trimOut = mainTake.trim_out_sec && mainTake.trim_out_sec > 0 ? Math.min(dur, mainTake.trim_out_sec) : dur;
    const effDur = trimOut - trimIn;

    clips.push({
      gid: g.gid,
      takeUid: mainTake.take_uid,
      absPath: path.join(epDir, mainTake.rel_file_path!),
      trimIn,
      trimOut,
      effDur,
      isStale: mainTake.is_stale === 1,
    });
  }

  return { groups, clips, missingGids };
}

export function runEpisodeDeliveryQc(db: StudioDb, epUid: string): DeliveryQcReport {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const prefix = formatEpisodeCnPrefix(ep.episode_id);

  const openTicketRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM review_tickets WHERE ep_uid = ? AND status = 'OPEN'")
    .get(epUid) as { cnt: number };
  const openTicketsCount = openTicketRow?.cnt ?? 0;

  const { groups, clips, missingGids } = collectPlayableClips(db, epDir, epUid);
  const totalDurationSec = Number(clips.reduce((acc, c) => acc + Math.max(0, c.effDur), 0).toFixed(2));
  const staleClips = clips.filter((c) => c.isStale);
  const badDurationClips = clips.filter((c) => !Number.isFinite(c.effDur) || c.effDur < 0.5 || c.trimOut <= c.trimIn);

  const srtPath = path.join(epDir, "06_timeline", `${prefix}_字幕.srt`);
  const srtExists = fs.existsSync(srtPath);
  const srtCues = srtExists
    ? (fs.readFileSync(srtPath, "utf-8").match(/-->/g) || []).length
    : 0;

  const bundlePath = resolveEpisodeFile(epDir, ep.episode_id, "timeline_bundle");
  const bundleExists = fs.existsSync(bundlePath);

  const items: DeliveryQcItem[] = [];

  items.push({
    id: "qc_tickets",
    category: "tickets",
    severity: openTicketsCount > 0 ? "WARN" : "PASS",
    title: "未闭环返修工单检查",
    detail:
      openTicketsCount > 0
        ? `仍有 ${openTicketsCount} 条 OPEN 状态返修/补抽工单未完成热替换，建议先处理后导出`
        : "所有审片返修工单均已闭环或无待办工单",
    ...(openTicketsCount > 0 ? { actionHint: "open_rework" as const } : {}),
  });

  if (clips.length === 0) {
    items.push({
      id: "qc_media",
      category: "media",
      severity: "BLOCK",
      title: "主轨视频素材就绪度",
      detail: `本集共 ${groups.length} 个单元，目前 0 个可播放视频文件，无法生成粗剪成片`,
    });
  } else if (missingGids.length > 0) {
    items.push({
      id: "qc_media",
      category: "media",
      severity: "WARN",
      title: "主轨视频素材就绪度",
      detail: `已有 ${clips.length}/${groups.length} 组视频就绪，尚缺 ${missingGids.slice(0, 6).join(", ")}${missingGids.length > 6 ? "..." : ""}`,
    });
  } else {
    items.push({
      id: "qc_media",
      category: "media",
      severity: "PASS",
      title: "主轨视频素材就绪度",
      detail: `全部 ${clips.length}/${groups.length} 组主轨视频均已真实落盘`,
    });
  }

  items.push({
    id: "qc_stale",
    category: "stale",
    severity: staleClips.length > 0 ? "WARN" : "PASS",
    title: "提示词/资产过期切片检查",
    detail:
      staleClips.length > 0
        ? `发现 ${staleClips.map((c) => c.gid).join(", ")} 的当前主轨视频已标记为过期（提示词或资产已改），建议重抽后热替换`
        : "所有主轨视频均与当前提示词和绑定资产一致",
    ...(staleClips.length > 0 ? { actionHint: "open_rework" as const } : {}),
  });

  items.push({
    id: "qc_duration",
    category: "duration",
    severity: badDurationClips.length > 0 ? "BLOCK" : "PASS",
    title: "裁切区间与片段时长有效性",
    detail:
      badDurationClips.length > 0
        ? `存在裁切无效或过短 (<0.5s) 的异常片段：${badDurationClips.map((c) => c.gid).join(", ")}`
        : `全集共 ${clips.length} 段有效片段，累计时长 ${totalDurationSec}s`,
  });

  items.push({
    id: "qc_subtitle",
    category: "subtitle",
    severity: srtExists ? "PASS" : "WARN",
    title: "双语/原剧台词 SRT 字幕检查",
    detail: srtExists
      ? `已存在 ${path.basename(srtPath)}（含 ${srtCues} 条时间轴字幕）`
      : `尚未生成 ${prefix}_字幕.srt（打包时将自动同步生成）`,
    ...(!srtExists ? { actionHint: "generate_srt" as const } : {}),
  });

  items.push({
    id: "qc_timeline",
    category: "timeline",
    severity: bundleExists ? "PASS" : "WARN",
    title: "粗剪时间线工程包检查",
    detail: bundleExists
      ? `已存在 ${path.basename(bundlePath)}（打包前将自动更新至最新状态）`
      : "尚未装轨生成 .opentake 工程（点击智能装轨或直接一键打包将自动生成）",
    ...(!bundleExists ? { actionHint: "smart_build" as const } : {}),
  });

  const status: DeliveryQcSeverity = items.some((i) => i.severity === "BLOCK")
    ? "BLOCK"
    : items.some((i) => i.severity === "WARN")
      ? "WARN"
      : "PASS";

  return {
    epUid,
    episodeId: ep.episode_id,
    status,
    checkedAt: new Date().toISOString(),
    totalDurationSec,
    clipCount: clips.length,
    totalGroups: groups.length,
    openTicketsCount,
    srtExists,
    srtCues,
    bundleExists,
    items,
  };
}

async function detectAudioStream(ffmpegBin: string, videoPath: string): Promise<boolean> {
  try {
    await execFileAsync(ffmpegBin, ["-i", videoPath], { timeout: 10_000, windowsHide: true });
    return false;
  } catch (err) {
    const stderr = String((err as { stderr?: unknown })?.stderr || "");
    return /Stream #\d+:\d+.*Audio:/i.test(stderr);
  }
}

export async function renderRoughCutMp4WithFfmpeg(
  epDir: string,
  clips: Array<{ absPath: string; trimIn: number; trimOut: number }>,
  outMp4Path: string,
  opts: { fps?: number; width?: number; height?: number } = {},
): Promise<void> {
  if (clips.length === 0) {
    throw new Error("没有可用于合成粗剪 MP4 的视频切片");
  }

  const ffmpegBin = getFfmpegBinary();
  const fps = opts.fps || 25;
  const width = opts.width || 720;
  const height = opts.height || 1280;

  const timelineDir = path.join(epDir, "06_timeline");
  fs.mkdirSync(timelineDir, { recursive: true });
  const tmpDir = path.join(timelineDir, `.delivery_tmp_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p`;

  try {
    const workerConcurrency = Math.min(4, Math.max(2, os.cpus().length || 2));
    const segPaths = await runWithConcurrency(clips, workerConcurrency, async (c, i) => {
      const segPath = path.join(tmpDir, `seg_${String(i).padStart(3, "0")}.mp4`);
      const effDur = Math.max(0.2, c.trimOut - c.trimIn);
      const hasAudio = await detectAudioStream(ffmpegBin, c.absPath);

      const args = hasAudio
        ? [
            "-y",
            "-loglevel",
            "error",
            "-ss",
            c.trimIn.toFixed(3),
            "-t",
            effDur.toFixed(3),
            "-i",
            c.absPath,
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "22",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "2",
            segPath,
          ]
        : [
            "-y",
            "-loglevel",
            "error",
            "-ss",
            c.trimIn.toFixed(3),
            "-t",
            effDur.toFixed(3),
            "-i",
            c.absPath,
            "-f",
            "lavfi",
            "-t",
            effDur.toFixed(3),
            "-i",
            "anullsrc=channel_layout=stereo:sample_rate=44100",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "22",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-shortest",
            segPath,
          ];

      await execFileAsync(ffmpegBin, args, { timeout: 120_000, windowsHide: true });
      return segPath;
    });

    if (segPaths.length === 1) {
      fs.copyFileSync(segPaths[0], outMp4Path);
    } else {
      const listPath = path.join(tmpDir, "concat_list.txt");
      const listBody = segPaths
        .map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
        .join("\n");
      fs.writeFileSync(listPath, listBody, "utf-8");

      await execFileAsync(
        ffmpegBin,
        [
          "-y",
          "-loglevel",
          "error",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          listPath,
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          outMp4Path,
        ],
        { timeout: 120_000, windowsHide: true },
      );
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export async function packageEpisodeDelivery(
  db: StudioDb,
  epUid: string,
  opts: {
    includeMp4?: boolean;
    includeSrt?: boolean;
    includeFcpxml?: boolean;
    includeXmeml?: boolean;
    force?: boolean;
  } = {},
): Promise<DeliveryPackageResult> {
  const preQc = runEpisodeDeliveryQc(db, epUid);
  if (preQc.clipCount === 0) {
    throw new Error("本集暂无已完成且落盘的视频素材，无法打包交付");
  }
  if (preQc.status === "BLOCK" && !opts.force) {
    const blocking = preQc.items.filter((i) => i.severity === "BLOCK").map((i) => i.detail);
    throw new Error(`交付质检未通过（存在阻塞项）：${blocking.join("；")}`);
  }

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow;
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const prefix = formatEpisodeCnPrefix(ep.episode_id);
  const timelineDir = path.join(epDir, "06_timeline");
  fs.mkdirSync(timelineDir, { recursive: true });

  const built = await buildEpisodeTimeline(db, epUid);

  const srtTask =
    opts.includeSrt !== false ? Promise.resolve(generateEpisodeSrt(db, epUid).srtPath) : Promise.resolve(null);
  const fcpxmlTask =
    opts.includeFcpxml !== false
      ? exportEpisodeTimeline(db, epUid, "fcpxml").then((exp) => exp.outputPath)
      : Promise.resolve(null);
  const xmemlTask =
    opts.includeXmeml !== false
      ? exportEpisodeTimeline(db, epUid, "xmeml").then((exp) => exp.outputPath)
      : Promise.resolve(null);
  const mp4Task =
    opts.includeMp4 !== false
      ? (async () => {
          const { clips } = collectPlayableClips(db, epDir, epUid);
          const dims = parseAspectDimensions(proj.aspect_ratio);
          const targetMp4 = path.join(timelineDir, `${prefix}_粗剪成片.mp4`);
          await renderRoughCutMp4WithFfmpeg(epDir, clips, targetMp4, {
            fps: proj.fps || 25,
            width: dims.width,
            height: dims.height,
          });
          return targetMp4;
        })()
      : Promise.resolve(null);

  const [srtPath, fcpxmlPath, xmemlPath, mp4Path] = await Promise.all([
    srtTask,
    fcpxmlTask,
    xmemlTask,
    mp4Task,
  ]);

  const finalQc = runEpisodeDeliveryQc(db, epUid);
  const reportPath = path.join(timelineDir, `${prefix}_交付质检报告.json`);
  const reportPayload = {
    packagedAt: new Date().toISOString(),
    epUid,
    episodeId: ep.episode_id,
    projectCode: proj.project_code,
    projectName: proj.project_name,
    outputs: {
      bundlePath: built.bundlePath,
      mp4Path,
      srtPath,
      fcpxmlPath,
      xmemlPath,
    },
    qc: finalQc,
  };
  fs.writeFileSync(reportPath, JSON.stringify(reportPayload, null, 2), "utf-8");

  const result: DeliveryPackageResult = {
    ok: true,
    epUid,
    episodeId: ep.episode_id,
    outputDir: timelineDir,
    mp4Path,
    srtPath,
    fcpxmlPath,
    xmemlPath,
    bundlePath: built.bundlePath,
    reportPath,
    totalDurationSec: built.totalSec,
    qc: finalQc,
  };

  sseHub.broadcast("delivery:packaged", {
    ep_uid: epUid,
    outputDir: timelineDir,
    mp4Path,
    srtPath,
  });

  return result;
}
