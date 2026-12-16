import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getRepoRoot, type StudioDb } from "./db.js";
import { resolveEpisodeFile } from "./episode-files.js";
import { getEpisodeDir, getProjectDir } from "./fingerprint.js";
import { sseHub } from "./sse.js";
import { loadStudioSettings } from "./studio-settings.js";
import { buildEpisodeTimeline, createTailPatch } from "./timeline-bridge.js";
import type { DrawGroupRow, EpisodeRow, GroupBinding, ProjectRow, ReviewTicketRow, VideoTakeRow } from "./types.js";
import { invokeSelectedLlm, updateGroupPromptAndRecheck } from "../workers/skill-runner.js";

const execFileAsync = promisify(execFile);

function getFfmpegBinary(): string {
  const repo = getRepoRoot();
  const bundled = path.join(repo, "src-tauri", "binaries", "ffmpeg-x86_64-pc-windows-msvc.exe");
  if (fs.existsSync(bundled)) return bundled;
  return loadStudioSettings().ffmpegPath || "ffmpeg";
}

function resolveGroupAndTake(
  db: StudioDb,
  epDir: string,
  epUid: string,
  opts: { groupUid?: string; takeUid?: string; mediaPath?: string },
): { group: DrawGroupRow | undefined; take: VideoTakeRow | undefined } {
  let take: VideoTakeRow | undefined;
  let group: DrawGroupRow | undefined;

  if (opts.takeUid) {
    take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(opts.takeUid) as VideoTakeRow | undefined;
  } else if (opts.mediaPath) {
    const norm = path.resolve(opts.mediaPath).toLowerCase();
    const epTakes = db
      .prepare(
        "SELECT vt.* FROM video_takes vt JOIN draw_groups dg ON vt.group_uid = dg.group_uid WHERE dg.ep_uid = ?",
      )
      .all(epUid) as VideoTakeRow[];
    take = epTakes.find(
      (t) => t.rel_file_path && path.resolve(path.join(epDir, t.rel_file_path)).toLowerCase() === norm,
    );
  }

  const targetGroupUid = opts.groupUid || take?.group_uid;
  if (targetGroupUid) {
    group = db.prepare("SELECT * FROM draw_groups WHERE group_uid = ?").get(targetGroupUid) as DrawGroupRow | undefined;
    if (!take) {
      take = db
        .prepare(
          "SELECT * FROM video_takes WHERE group_uid = ? AND status = 'COMPLETED' ORDER BY timeline_role = 'MAIN_V1' DESC, take_num ASC LIMIT 1",
        )
        .get(targetGroupUid) as VideoTakeRow | undefined;
    }
  }

  return { group, take };
}

async function captureTicketSnapshot(
  epDir: string,
  take: VideoTakeRow | undefined,
  mediaPath: string | undefined,
  timecodeSec: number | undefined,
  ticketId: string,
): Promise<string | null> {
  const srcVideoAbs = mediaPath && fs.existsSync(mediaPath)
    ? mediaPath
    : take?.rel_file_path
      ? path.join(epDir, take.rel_file_path)
      : null;
  if (!srcVideoAbs || !fs.existsSync(srcVideoAbs)) {
    return null;
  }

  const outPath = path.join(epDir, "02_assets", "patches", `ticket_${ticketId}.png`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const seekSec = Math.max(0, timecodeSec ?? 0.5).toFixed(3);
  try {
    await execFileAsync(
      getFfmpegBinary(),
      ["-y", "-ss", seekSec, "-i", srcVideoAbs, "-frames:v", "1", "-q:v", "2", outPath],
      { timeout: 15_000, windowsHide: true },
    );
    return fs.existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

export interface CreateStructuredTicketInput {
  epUid: string;
  groupUid?: string;
  takeUid?: string;
  mediaPath?: string;
  mode?: "redraw" | "tail_patch";
  timecodeSec?: number;
  defectTags?: string[];
  reasonCategory?: "DRAW_DEFECT" | "TAIL_PATCH_15S" | "PROMPT_ISSUE" | "ASSET_MISSING" | "EDIT_PACING";
  comment: string;
}

export async function createStructuredReworkTicket(
  db: StudioDb,
  input: CreateStructuredTicketInput,
): Promise<ReviewTicketRow & { patchGroup?: DrawGroupRow; anchorPath?: string }> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(input.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到分集 ${input.epUid}`);
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const { group, take } = resolveGroupAndTake(db, epDir, ep.ep_uid, {
    groupUid: input.groupUid,
    takeUid: input.takeUid,
    mediaPath: input.mediaPath,
  });

  const tags = Array.isArray(input.defectTags)
    ? input.defectTags.map((t) => String(t).trim()).filter(Boolean)
    : [];

  if (input.mode === "tail_patch") {
    const splitT = Math.max(0.2, input.timecodeSec ?? 4.0);
    const patchRes = await createTailPatch(db, {
      epUid: input.epUid,
      groupUid: group?.group_uid,
      takeUid: take?.take_uid,
      mediaPath: input.mediaPath,
      splitTimeSec: splitT,
      note: input.comment,
    });
    const patchRow = db
      .prepare("SELECT * FROM review_tickets WHERE ticket_id = ?")
      .get(patchRes.ticketId) as ReviewTicketRow;
    db.prepare(
      `UPDATE review_tickets
       SET defect_tags = ?, snapshot_path = ?, original_prompt = ?, source_take_uid = ?, updated_at = CURRENT_TIMESTAMP
       WHERE ticket_id = ?`,
    ).run(
      JSON.stringify(tags.length ? tags : ["尾段崩坏（保头补尾）"]),
      patchRes.anchorPath,
      patchRes.patchGroup.prompt_text,
      take?.take_uid || null,
      patchRow.ticket_id,
    );
    const enriched = db
      .prepare("SELECT * FROM review_tickets WHERE ticket_id = ?")
      .get(patchRow.ticket_id) as ReviewTicketRow;
    sseHub.broadcast("ticket:created", { ticket_id: enriched.ticket_id, ep_uid: ep.ep_uid });
    return { ...enriched, patchGroup: patchRes.patchGroup, anchorPath: patchRes.anchorPath };
  }

  const ticketId = `TK_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
  const snapshotPath = await captureTicketSnapshot(
    epDir,
    take,
    input.mediaPath,
    input.timecodeSec,
    ticketId,
  );
  const tcText = typeof input.timecodeSec === "number" ? `${input.timecodeSec.toFixed(2)}s` : null;
  const reasonCat = input.reasonCategory || "DRAW_DEFECT";

  db.prepare(
    `INSERT INTO review_tickets (
       ticket_id, ep_uid, group_uid, timecode, reason_category, comment, status,
       defect_tags, snapshot_path, original_prompt, source_take_uid, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
  ).run(
    ticketId,
    ep.ep_uid,
    group?.group_uid || null,
    tcText,
    reasonCat,
    input.comment.trim() || "剪辑审片打回返修",
    JSON.stringify(tags),
    snapshotPath,
    group?.prompt_text || null,
    take?.take_uid || null,
  );

  if (group) {
    db.prepare(
      "UPDATE draw_groups SET status = 'DIRTY', dirty_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    ).run(`剪辑返修: ${input.comment.trim() || tags.join(" / ") || "待重抽"}`, group.group_uid);
    sseHub.broadcast("group:status", { group_uid: group.group_uid, ep_uid: ep.ep_uid, status: "DIRTY" });
  }

  const created = db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(ticketId) as ReviewTicketRow;
  sseHub.broadcast("ticket:created", { ticket_id: ticketId, ep_uid: ep.ep_uid });
  return created;
}

function stripOuterTextFence(raw: string): string {
  const m = raw.trim().match(/^```(?:text|markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return (m ? m[1] : raw).trim();
}

export async function aiRewriteTicketPrompt(
  db: StudioDb,
  ticketId: string,
  opts?: { providerId?: string; extraInstruction?: string },
): Promise<{
  ticket: ReviewTicketRow;
  originalPrompt: string;
  suggestedPrompt: string;
  usedProviderId: string;
}> {
  const ticket = db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(ticketId) as
    | ReviewTicketRow
    | undefined;
  if (!ticket) throw new Error(`未找到返修工单 ${ticketId}`);
  if (!ticket.group_uid) throw new Error("该工单未关联具体的抽卡生成单元，无法自动改词");

  const group = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(ticket.group_uid) as DrawGroupRow | undefined;
  if (!group) throw new Error(`未找到生成单元 ${ticket.group_uid}`);

  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ticket.ep_uid) as EpisodeRow;
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow;
  const epDir = getEpisodeDir(proj, ep.episode_id);
  const projectDir = getProjectDir(proj);

  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  const sbPath = resolveEpisodeFile(epDir, ep.episode_id, "storyboard");
  const scriptExcerpt = fs.existsSync(scriptPath) ? fs.readFileSync(scriptPath, "utf-8").slice(0, 2000) : "";
  const sbExcerpt = fs.existsSync(sbPath) ? fs.readFileSync(sbPath, "utf-8").slice(0, 2000) : "";

  let bindings: GroupBinding[] = [];
  try {
    bindings = JSON.parse(group.bindings_json) as GroupBinding[];
  } catch {
    bindings = [];
  }

  let defectTags: string[] = [];
  try {
    defectTags = JSON.parse(ticket.defect_tags || "[]") as string[];
  } catch {
    defectTags = [];
  }

  const basePrompt = ticket.original_prompt || group.prompt_text;
  const systemPrompt = [
    "你是顶级短剧 AI 分镜与 Seedance 提示词返修专家。",
    "你的任务是根据剪辑师打回的问题标签与返修意见，精准修订单个生成单元的 Seedance 提示词。",
    "硬性约束：",
    "1. 必须保留原有的首行头标签【G...|...秒|...】格式与【画面风格与环境】【参考绑定】【逐镜画面与声音】区块结构。",
    "2. 严格保留已绑定的 @资产 标签（仅可使用下述白名单中的 @标签），禁止臆造新 @资产名。",
    "3. 针对用户提出的问题点（如人物崩坏、动作不连贯、景别不对、尾段穿帮、台词错位）给出具体、可执行、防崩坏的运镜与表演动作描写。",
    "4. 只输出修改后的该单元完整提示词正文，不要输出任何额外解释或前后说明。",
  ].join("\n");

  const userPrompt = [
    `项目：${proj.project_name}（${proj.aspect_ratio} / ${group.seconds}秒）· 分集：${ep.episode_id} · 单元：${group.gid}`,
    `允许使用的 @资产白名单：\n${bindings.map((b) => `- ${b.tag}（${b.name}：${b.duty}）`).join("\n") || "无"}`,
    `剪辑问题标签：${defectTags.join("、") || ticket.reason_category}`,
    `故障时间点：${ticket.timecode || "未指定"}`,
    `剪辑师返修意见：${ticket.comment}`,
    opts?.extraInstruction ? `额外指令：${opts.extraInstruction}` : "",
    `\n【当前原提示词】\n${basePrompt}`,
    scriptExcerpt ? `\n【本集剧本参考节选】\n${scriptExcerpt}` : "",
    sbExcerpt ? `\n【本集分镜参考节选】\n${sbExcerpt}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const resp = await invokeSelectedLlm(
    opts?.providerId,
    systemPrompt,
    [{ role: "user", content: userPrompt }],
    projectDir,
  );
  const suggestedPrompt = stripOuterTextFence(resp.text);
  if (!suggestedPrompt) {
    throw new Error("大模型未返回有效的改词内容");
  }

  db.prepare(
    "UPDATE review_tickets SET suggested_prompt = ?, original_prompt = COALESCE(original_prompt, ?), updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?",
  ).run(suggestedPrompt, basePrompt, ticketId);

  const updatedTicket = db
    .prepare("SELECT * FROM review_tickets WHERE ticket_id = ?")
    .get(ticketId) as ReviewTicketRow;
  sseHub.broadcast("ticket:updated", { ticket_id: ticketId, ep_uid: ticket.ep_uid });

  return {
    ticket: updatedTicket,
    originalPrompt: basePrompt,
    suggestedPrompt,
    usedProviderId: resp.usedProviderId,
  };
}

export async function applyTicketPromptAndLock(
  db: StudioDb,
  ticketId: string,
  promptText: string,
): Promise<{
  ok: boolean;
  ticket: ReviewTicketRow;
  group: DrawGroupRow;
}> {
  const ticket = db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(ticketId) as
    | ReviewTicketRow
    | undefined;
  if (!ticket) throw new Error(`未找到返修工单 ${ticketId}`);
  if (!ticket.group_uid) throw new Error("该工单未关联生成单元");

  const updatedGroup = await updateGroupPromptAndRecheck(db, ticket.group_uid, promptText);
  if (updatedGroup.status !== "BLOCKED") {
    db.prepare(
      "UPDATE draw_groups SET human_locked = 1, status = 'LOCKED', updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
    ).run(ticket.group_uid);
  }
  db.prepare(
    "UPDATE review_tickets SET suggested_prompt = ?, updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?",
  ).run(updatedGroup.prompt_text, ticketId);

  const refreshedTicket = db
    .prepare("SELECT * FROM review_tickets WHERE ticket_id = ?")
    .get(ticketId) as ReviewTicketRow;
  const refreshedGroup = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(ticket.group_uid) as DrawGroupRow;
  sseHub.broadcast("ticket:updated", { ticket_id: ticketId, ep_uid: ticket.ep_uid });
  return { ok: true, ticket: refreshedTicket, group: refreshedGroup };
}

export async function hotSwapTakeIntoTimeline(
  db: StudioDb,
  ticketId: string,
  newTakeUid: string,
): Promise<{
  ok: boolean;
  ticket: ReviewTicketRow;
  bundlePath: string;
  totalSec: number;
  clips: number;
}> {
  const ticket = db.prepare("SELECT * FROM review_tickets WHERE ticket_id = ?").get(ticketId) as
    | ReviewTicketRow
    | undefined;
  if (!ticket) throw new Error(`未找到返修工单 ${ticketId}`);

  const take = db.prepare("SELECT * FROM video_takes WHERE take_uid = ?").get(newTakeUid) as
    | VideoTakeRow
    | undefined;
  if (!take || take.status !== "COMPLETED" || !take.rel_file_path) {
    throw new Error("请选择已抽卡完成且已落盘的新视频 Take 进行热替换");
  }

  db.prepare(
    "UPDATE video_takes SET timeline_role = 'STANDBY_TRACK', is_recommended = 0 WHERE group_uid = ? AND take_uid != ? AND timeline_role = 'MAIN_V1'",
  ).run(take.group_uid, take.take_uid);

  db.prepare(
    "UPDATE video_takes SET timeline_role = 'MAIN_V1', is_recommended = 1, is_stale = 0 WHERE take_uid = ?",
  ).run(take.take_uid);

  db.prepare(
    "UPDATE draw_groups SET status = 'SYNCED', dirty_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
  ).run(take.group_uid);

  db.prepare(
    "UPDATE review_tickets SET replacement_take_uid = ?, status = 'RESOLVED', updated_at = CURRENT_TIMESTAMP WHERE ticket_id = ?",
  ).run(take.take_uid, ticketId);

  const rebuilt = await buildEpisodeTimeline(db, ticket.ep_uid);
  const updatedTicket = db
    .prepare("SELECT * FROM review_tickets WHERE ticket_id = ?")
    .get(ticketId) as ReviewTicketRow;
  sseHub.broadcast("ticket:updated", { ticket_id: ticketId, ep_uid: ticket.ep_uid });

  return {
    ok: true,
    ticket: updatedTicket,
    bundlePath: rebuilt.bundlePath,
    totalSec: rebuilt.totalSec,
    clips: rebuilt.clips,
  };
}
