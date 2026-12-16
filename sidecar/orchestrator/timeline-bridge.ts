import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { writeEpisodeManifest } from "./asset-manager.js";
import { getRepoRoot, type StudioDb } from "./db.js";
import { buildTimelineExportPath, resolveEpisodeFile } from "./episode-files.js";
import {
  computeFileMd5,
  getEpisodeDir,
  getProjectDir,
  writeEpisodeStateSnapshot,
} from "./fingerprint.js";
import { sseHub } from "./sse.js";
import type { DrawGroupRow, EpisodeRow, GroupBinding, ParsedShot, ProjectRow, VideoTakeRow } from "./types.js";

const execFileAsync = promisify(execFile);

function getStudioCliBinary(): { cmd: string; prefixArgs: string[] } {
  const repo = getRepoRoot();
  const exe = process.platform === "win32" ? "opentake-studio-cli.exe" : "opentake-studio-cli";
  const debugBin = path.join(repo, "target", "debug", exe);
  const releaseBin = path.join(repo, "target", "release", exe);
  if (fs.existsSync(releaseBin)) return { cmd: releaseBin, prefixArgs: [] };
  if (fs.existsSync(debugBin)) return { cmd: debugBin, prefixArgs: [] };
  return { cmd: "cargo", prefixArgs: ["run", "-p", "opentake-studio-cli", "--"] };
}

function getFfmpegBinary(): string {
  const repo = getRepoRoot();
  const bundled = path.join(repo, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
  return fs.existsSync(bundled) ? bundled : "ffmpeg";
}

function parseAspectToDimensions(aspect: string): { width: number; height: number } {
  if (aspect === "16:9") return { width: 1920, height: 1080 };
  if (aspect === "1:1") return { width: 1080, height: 1080 };
  if (aspect === "3:4") return { width: 1080, height: 1440 };
  if (aspect === "4:3") return { width: 1440, height: 1080 };
  return { width: 1080, height: 1920 };
}

export async function buildEpisodeTimeline(
  db: StudioDb,
  epUid: string,
): Promise<{ bundlePath: string; totalFrames: number; totalSec: number; clips: number }> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];

  if (groups.length === 0) {
    throw new Error("本集尚无抽卡单元，无法装轨");
  }

  const specGroups: Array<{
    gid: string;
    label: string;
    main_take: Record<string, unknown>;
    standby_takes: Array<Record<string, unknown>>;
  }> = [];

  const dims = parseAspectToDimensions(proj.aspect_ratio);
  let totalSec = 0;

  for (const g of groups) {
    const takes = db
      .prepare(
        "SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' AND rel_file_path IS NOT NULL ORDER BY is_recommended DESC, CASE WHEN timeline_role = 'MAIN_V1' THEN 0 ELSE 1 END, take_num ASC",
      )
      .all(g.group_uid) as VideoTakeRow[];

    const validTakes = takes.filter((t) => fs.existsSync(path.join(epDir, t.rel_file_path!)));
    if (validTakes.length === 0) continue;

    const mainTake = validTakes[0];
    const standbyTakes = validTakes.slice(1);

    let shots: ParsedShot[] = [];
    try {
      shots = JSON.parse(g.shots_json) as ParsedShot[];
    } catch {
      shots = [];
    }
    const firstLine = shots.flatMap((s) => s.lines).find(Boolean) || "";
    const shotRange = shots.length > 0 ? `镜1-${shots.length}` : `${Math.round(g.seconds)}s`;
    const label = [g.gid, shotRange, firstLine.slice(0, 18)].filter(Boolean).join("｜");

    const mapTake = (t: VideoTakeRow) => {
      const dur = t.actual_duration_sec || g.seconds;
      const effIn = t.trim_in_sec || 0;
      const effOut = t.trim_out_sec && t.trim_out_sec > effIn ? t.trim_out_sec : dur;
      return {
        id: t.take_uid,
        path: path.join(epDir, t.rel_file_path!).replace(/\\/g, "/"),
        duration_sec: dur,
        trim_in_sec: effIn,
        trim_out_sec: t.trim_out_sec ?? null,
        width: dims.width,
        height: dims.height,
        has_audio: true,
        _eff: Math.max(0.1, effOut - effIn),
      };
    };

    const mappedMain = mapTake(mainTake);
    totalSec += mappedMain._eff;

    specGroups.push({
      gid: g.gid,
      label,
      main_take: mappedMain,
      standby_takes: standbyTakes.map(mapTake),
    });
  }

  if (specGroups.length === 0) {
    throw new Error("本集尚无已落盘的视频 Take，请先完成至少一组抽卡");
  }

  const timelineDir = path.join(epDir, "06_timeline");
  fs.mkdirSync(timelineDir, { recursive: true });
  const specPath = path.join(timelineDir, "timeline_spec.json");
  const bundlePath = resolveEpisodeFile(epDir, ep.episode_id, "timeline_bundle");

  fs.writeFileSync(
    specPath,
    JSON.stringify({ fps: proj.fps, width: dims.width, height: dims.height, groups: specGroups }, null, 2),
    "utf-8",
  );

  const cli = getStudioCliBinary();
  const { stdout } = await execFileAsync(
    cli.cmd,
    [...cli.prefixArgs, "build-timeline", "--input", specPath, "--output", bundlePath],
    {
      cwd: getRepoRoot(),
      timeout: 60_000,
      env: { ...process.env, LIBCLANG_PATH: process.env.LIBCLANG_PATH || "C:\\Program Files\\LLVM\\bin" },
    },
  );
  const res = JSON.parse(stdout) as { ok: boolean; bundle: string; total_frames: number; clips: number };

  db.prepare(
    "UPDATE episodes SET current_gate = 'STAGE_4_ROUGH_BUILT', rough_cut_duration_sec = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
  ).run(Number(totalSec.toFixed(2)), epUid);
  writeEpisodeStateSnapshot(db, epUid);
  sseHub.broadcast("timeline:built", { ep_uid: epUid, bundlePath, totalSec });

  return {
    bundlePath,
    totalFrames: res.total_frames,
    totalSec: Number(totalSec.toFixed(2)),
    clips: res.clips,
  };
}

export async function exportEpisodeTimeline(
  db: StudioDb,
  epUid: string,
  format: "fcpxml" | "xmeml",
): Promise<{ outputPath: string; format: string; bytes: number }> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const bundlePath = resolveEpisodeFile(epDir, ep.episode_id, "timeline_bundle");
  if (!fs.existsSync(bundlePath)) {
    await buildEpisodeTimeline(db, epUid);
  }

  const outputPath = buildTimelineExportPath(epDir, ep.episode_id, format);
  const cli = getStudioCliBinary();
  const { stdout } = await execFileAsync(
    cli.cmd,
    [...cli.prefixArgs, "export", "--bundle", bundlePath, "--format", format, "--output", outputPath],
    {
      cwd: getRepoRoot(),
      timeout: 60_000,
      env: { ...process.env, LIBCLANG_PATH: process.env.LIBCLANG_PATH || "C:\\Program Files\\LLVM\\bin" },
    },
  );
  const res = JSON.parse(stdout) as { ok: boolean; output: string; format: string; bytes: number };
  return { outputPath: res.output, format: res.format, bytes: res.bytes };
}

export async function createTailPatch(
  db: StudioDb,
  params: {
    epUid: string;
    groupUid?: string;
    takeUid?: string;
    mediaPath?: string;
    splitTimeSec: number;
    note?: string;
  },
): Promise<{
  patchGroup: DrawGroupRow;
  anchorAssetUid: string;
  anchorPath: string;
  ticketId: string;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const projectDir = getProjectDir(proj);
  const epDir = getEpisodeDir(proj, ep.episode_id);

  let take: VideoTakeRow | undefined;
  if (params.takeUid) {
    take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(params.takeUid) as VideoTakeRow | undefined;
  } else if (params.mediaPath) {
    const normInput = path.resolve(params.mediaPath).toLowerCase();
    const epTakes = db
      .prepare(
        "SELECT vt.* FROM video_takes vt JOIN draw_groups dg ON vt.group_uid = dg.group_uid WHERE dg.ep_uid = ?",
      )
      .all(params.epUid) as VideoTakeRow[];
    take = epTakes.find(
      (t) => t.rel_file_path && path.resolve(path.join(epDir, t.rel_file_path)).toLowerCase() === normInput,
    );
  } else if (params.groupUid) {
    take = db
      .prepare(
        "SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' ORDER BY timeline_role = 'MAIN_V1' DESC, take_num ASC LIMIT 1",
      )
      .get(params.groupUid) as VideoTakeRow | undefined;
  }

  if (!take || !take.rel_file_path) {
    throw new Error("未找到对应的抽卡视频 Take，无法执行保头补尾");
  }

  const group = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(take.group_uid) as DrawGroupRow;
  const srcVideoAbs = path.join(epDir, take.rel_file_path);
  if (!fs.existsSync(srcVideoAbs)) {
    throw new Error(`源视频文件不存在: ${srcVideoAbs}`);
  }

  const splitT = Math.max(0.1, params.splitTimeSec);
  const seekT = Math.max(0, splitT - 0.04).toFixed(3);
  const patchGid = `${group.gid}p1`;
  const anchorStem = `${group.gid}_tail_anchor`;
  const anchorAbs = path.join(epDir, "02_assets", "patches", `${anchorStem}.png`);
  fs.mkdirSync(path.dirname(anchorAbs), { recursive: true });

  await execFileAsync(
    getFfmpegBinary(),
    ["-y", "-ss", seekT, "-i", srcVideoAbs, "-frames:v", "1", "-q:v", "2", anchorAbs],
    { timeout: 30_000 },
  );

  // Lock trim_out_sec on the original take
  db.prepare("UPDATE video_takes SET trim_out_sec = ? WHERE take_uid = ?").run(splitT, take.take_uid);

  const anchorMd5 = computeFileMd5(anchorAbs);
  const anchorRel = path.relative(projectDir, anchorAbs).replace(/\\/g, "/");
  const anchorUid = `${proj.project_code}_${ep.episode_id}_${anchorStem}`;
  db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, rel_path, file_md5, status)
     VALUES (?, ?, ?, 'patch_anchor', ?, ?, ?, ?, 'READY')
     ON CONFLICT(asset_uid) DO UPDATE SET rel_path=excluded.rel_path, file_md5=excluded.file_md5, status='READY', updated_at=CURRENT_TIMESTAMP`,
  ).run(anchorUid, proj.project_code, ep.episode_id, `@${anchorStem}`, anchorStem, anchorRel, anchorMd5);

  writeEpisodeManifest(db, ep.ep_uid);

  let parentBindings: GroupBinding[] = [];
  try {
    parentBindings = JSON.parse(group.bindings_json) as GroupBinding[];
  } catch {
    parentBindings = [];
  }
  const patchBindings: GroupBinding[] = [
    {
      name: "衔接尾帧",
      tag: `@${anchorStem}`,
      duty: "严格以此尾帧画面为开场延续动作与站位",
      file: anchorRel,
      asset_uid: anchorUid,
      file_md5: anchorMd5,
    },
    ...parentBindings,
  ];

  const remainingSec = Math.max(5, Math.min(15, Math.ceil(group.seconds - splitT)));
  const patchGroupUid = `${ep.ep_uid}_${patchGid}`;
  const draftPrompt = [
    `【${patchGid}｜${remainingSec}秒｜${group.aspect}】`,
    "【画面风格与环境】",
    `严格承接 @${anchorStem} 的光影、景别与空间方位。`,
    "【参考绑定】",
    `衔接尾帧｜@${anchorStem}｜第0秒开场画面与人物姿态基准`,
    ...parentBindings.map((b) => `${b.name}｜${b.tag}｜${b.duty}`),
    "【逐镜画面与声音】",
    `镜头1〔0–${remainingSec}秒〕：`,
    `镜头位置：承接 @${anchorStem} 首帧站位与景别。`,
    "运镜：平稳跟拍。",
    `表演：从 @${anchorStem} 的动作瞬间继续演完后续剧情。${params.note ? `（补充要求：${params.note}）` : ""}`,
  ].join("\n");

  db.prepare(
    `INSERT INTO draw_groups (
       group_uid, ep_uid, gid, order_index, parent_group_uid, seconds, aspect, model, resolution,
       bindings_json, shots_json, prompt_text, target_takes, status, dirty_reason, human_locked
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1, 'DIRTY', ?, 0)
     ON CONFLICT(group_uid) DO UPDATE SET
       seconds=excluded.seconds, bindings_json=excluded.bindings_json, prompt_text=excluded.prompt_text,
       status='DIRTY', dirty_reason=excluded.dirty_reason, updated_at=CURRENT_TIMESTAMP`,
  ).run(
    patchGroupUid,
    ep.ep_uid,
    patchGid,
    group.order_index + 0.1,
    group.group_uid,
    remainingSec,
    group.aspect,
    group.model,
    group.resolution,
    JSON.stringify(patchBindings),
    draftPrompt,
    `保头补尾：截断于 ${splitT.toFixed(2)}s，待确认提示词后抽 15s 补丁卡`,
  );

  const ticketId = `TK_${Date.now()}`;
  db.prepare(
    `INSERT INTO review_tickets (ticket_id, ep_uid, group_uid, timecode, reason_category, comment, status)
     VALUES (?, ?, ?, ?, 'TAIL_PATCH_15S', ?, 'OPEN')`,
  ).run(
    ticketId,
    ep.ep_uid,
    patchGroupUid,
    `${splitT.toFixed(2)}s`,
    params.note || `在 ${splitT.toFixed(2)}s 截断保头，已截取尾帧并生成补丁卡 ${patchGid}`,
  );

  writeEpisodeStateSnapshot(db, ep.ep_uid);
  const patchGroup = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(patchGroupUid) as DrawGroupRow;
  sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, patch_group: patchGroupUid });

  return {
    patchGroup,
    anchorAssetUid: anchorUid,
    anchorPath: anchorAbs,
    ticketId,
  };
}
