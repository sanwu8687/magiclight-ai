import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createCreativeItem } from "./asset-manager.js";
import { getRepoRoot, resolveBundledConfigPath, type StudioDb } from "./db.js";
import { computeStringMd5, getProjectDir } from "./fingerprint.js";
import { sseHub } from "./sse.js";
import type {
  CreativeBlueprint,
  CreativeCategoryConfig,
  EpisodeRow,
  ProjectRow,
  ProjectScriptEpisodeRow,
  ScriptComboRecommendation,
} from "./types.js";
import { invokeSelectedLlm } from "../workers/skill-runner.js";

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseOrArabicNum(raw: string, fallback: number): number {
  const clean = raw.trim();
  if (/^\d+$/.test(clean)) return Number(clean);
  if (!clean) return fallback;

  let total = 0;
  let cur = 0;
  let sawDigit = false;
  for (const ch of clean) {
    if (ch in CN_DIGITS) {
      cur = CN_DIGITS[ch];
      sawDigit = true;
    } else if (ch === "十") {
      total += (sawDigit ? cur : 1) * 10;
      cur = 0;
      sawDigit = false;
    } else if (ch === "百") {
      total += (sawDigit ? cur : 1) * 100;
      cur = 0;
      sawDigit = false;
    }
  }
  total += cur;
  return total > 0 ? total : fallback;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Dependency-free .docx ZIP parser extracting plain text from word/document.xml
 * Supports both STORE (0) and DEFLATE (8) compression using central directory offsets.
 */
export function extractTextFromDocxBuffer(buf: Buffer): string {
  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 .docx 文件（未找到 ZIP 中央目录）");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  let cursor = centralDirOffset;
  let docXmlRaw = "";
  for (let i = 0; i < totalEntries && cursor + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const fileName = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString("utf-8")
      .replace(/\\/g, "/");

    if (fileName.toLowerCase() === "word/document.xml") {
      if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error(".docx 文件损坏：word/document.xml 本地头无效");
      }
      const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const compressed = buf.subarray(dataStart, dataStart + compressedSize);
      const xmlBuf =
        method === 0
          ? compressed
          : method === 8
            ? zlib.inflateRawSync(compressed)
            : (() => {
                throw new Error(`不支持的 ZIP 压缩方式: ${method}`);
              })();
      docXmlRaw = xmlBuf.toString("utf-8");
      break;
    }
    cursor += 46 + fileNameLen + extraLen + commentLen;
  }

  if (!docXmlRaw) {
    throw new Error(".docx 中未找到 word/document.xml 正文");
  }

  const withLineBreaks = docXmlRaw
    .replace(/<w:tab(?:\s[^>]*)?\/>/g, "\t")
    .replace(/<w:br(?:\s[^>]*)?\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n");
  const stripped = withLineBreaks.replace(/<[^>]+>/g, "");
  return decodeXmlEntities(stripped)
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ParsedScriptEpisodeDraft {
  episode_num: number;
  episode_label: string;
  title: string;
  content: string;
  word_count: number;
  scene_count: number;
  characters: string[];
  hook_score: number;
  tags: string[];
  summary: string;
}

const STOP_SPEAKERS = new Set([
  "人物",
  "角色",
  "时间",
  "地点",
  "场景",
  "画面",
  "旁白",
  "画外音",
  "字幕",
  "音效",
  "配乐",
  "注",
  "提示",
  "说明",
  "OS",
  "os",
  "V.O",
  "VO",
]);

function analyzeEpisodeMetadata(
  episodeNum: number,
  label: string,
  title: string,
  content: string,
): ParsedScriptEpisodeDraft {
  const lines = content
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Count scenes
  let sceneCount = 0;
  for (const l of lines) {
    if (
      /^\d{1,3}\s*[-—–\.]\s*\d{1,2}(?:\s|$)/.test(l) ||
      /^第\s*\d+\s*场/.test(l) ||
      /^(?:场景|内景|外景)\s*[：:]?/.test(l) ||
      /\s+(?:日|夜)\s+(?:内|外)/.test(l)
    ) {
      sceneCount += 1;
    }
  }
  sceneCount = Math.max(1, sceneCount);

  // Extract character names
  const charSet = new Set<string>();
  for (const l of lines) {
    const castMatch = l.match(/^(?:人物|角色|出场人物|出场角色)\s*[：:]\s*(.+)$/);
    if (castMatch) {
      for (const part of castMatch[1].split(/[、，,；;\/]+/)) {
        const clean = part.replace(/（.*?）|\(.*?\)/g, "").trim();
        if (clean.length >= 1 && clean.length <= 10 && !STOP_SPEAKERS.has(clean)) {
          charSet.add(clean);
        }
      }
      continue;
    }
    const spkMatch = l.match(/^([A-Za-z0-9\u4e00-\u9fa5·]{2,8})\s*[：:]/);
    if (spkMatch) {
      const name = spkMatch[1].trim();
      if (!STOP_SPEAKERS.has(name) && !/^\d+$/.test(name)) {
        charSet.add(name);
      }
    }
  }
  const characters = [...charSet].slice(0, 8);

  // Score hook tension (0..100)
  const conflictRegex =
    /(反转|打脸|震惊|背叛|秘密|真相|跪下|离婚|绝症|重生|复仇|绑架|逼迫|危机|威胁|崩溃|尖叫|耳光|竟然|万万没想|失踪|救命|枪|刀|杀|死|坠落|爆炸|抓奸|破产|逆袭|摊牌|质问|揭穿|当场|冷笑|怒|哭|砸)/g;
  const conflictMatches = content.match(conflictRegex) || [];
  const exclamCount = (content.match(/[！!？?]/g) || []).length;
  const rawScore =
    35 +
    Math.min(35, new Set(conflictMatches).size * 6 + conflictMatches.length * 1.5) +
    Math.min(18, exclamCount * 1.5) +
    Math.min(12, sceneCount * 3);
  const hookScore = Math.max(10, Math.min(99, Math.round(rawScore)));

  const tags: string[] = [];
  if (conflictMatches.length >= 3) tags.push("强冲突");
  if (/(反转|真相|揭穿|摊牌|竟然|打脸|逆袭)/.test(content)) tags.push("反转打脸");
  if (exclamCount >= 4 || /(崩溃|尖叫|痛哭|冷笑|大怒)/.test(content)) tags.push("情绪爆发");
  if (sceneCount >= 3) tags.push("多场景快切");
  if (lines.filter((l) => /[:：]/.test(l)).length >= 8) tags.push("高频对话");
  if (/(救命|失踪|秘密|门外|突然|难道|究竟)/.test(content)) tags.push("悬念钩子");
  if (tags.length === 0) tags.push("常规剧情");

  const summaryLines = lines
    .filter((l) => !/^(?:人物|角色|出场人物)\s*[：:]/.test(l))
    .slice(0, 5)
    .join(" / ");
  const summary = summaryLines.slice(0, 120);

  return {
    episode_num: episodeNum,
    episode_label: label,
    title: title || label,
    content,
    word_count: content.length,
    scene_count: sceneCount,
    characters,
    hook_score: hookScore,
    tags: tags.slice(0, 4),
    summary,
  };
}

export function parseFullScriptIntoEpisodes(rawText: string): {
  parseMode: "explicit_header" | "scene_prefix" | "paragraph_fallback";
  episodes: ParsedScriptEpisodeDraft[];
} {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { parseMode: "paragraph_fallback", episodes: [] };
  }

  // Priority 1: Explicit headers (第1集 / 第十二集 / EP01 / Episode 1)
  const explicitRegex =
    /^(?:#{1,3}\s*)?(?:第\s*([0-9一二三四五六七八九十百零两]+)\s*[集话回]|(?:EPISODE|EP\.?)\s*0*(\d+)\b)(.*)$/gim;
  const explicitMatches: Array<{ index: number; num: number; header: string }> = [];
  let fallbackIdx = 0;
  for (const m of normalized.matchAll(explicitRegex)) {
    fallbackIdx += 1;
    const rawNum = (m[1] || m[2] || "").trim();
    const epNum = parseChineseOrArabicNum(rawNum, fallbackIdx);
    explicitMatches.push({
      index: m.index ?? 0,
      num: epNum,
      header: m[0].replace(/^#+\s*/, "").trim(),
    });
  }

  if (explicitMatches.length >= 2) {
    const episodes: ParsedScriptEpisodeDraft[] = [];
    for (let i = 0; i < explicitMatches.length; i += 1) {
      const cur = explicitMatches[i];
      const nextIdx = i + 1 < explicitMatches.length ? explicitMatches[i + 1].index : normalized.length;
      const body = normalized.slice(cur.index, nextIdx).trim();
      const label = `第${String(cur.num).padStart(2, "0")}集`;
      episodes.push(analyzeEpisodeMetadata(cur.num, label, cur.header, body));
    }
    return { parseMode: "explicit_header", episodes };
  }

  // Priority 2: Scene-prefix grouping (e.g. 1-1 夜 外 ..., 2-1 夜 外 皇家天空酒店门口)
  const scenePrefixRegex = /^[ \t]*(\d{1,3})\s*[-—–\.]\s*(\d{1,2})(?=\s|$|[：:\u4e00-\u9fa5])(.*)$/gm;
  const firstOffsetByEp = new Map<number, { index: number; firstLine: string }>();
  for (const m of normalized.matchAll(scenePrefixRegex)) {
    const epNum = Number(m[1]);
    if (!Number.isFinite(epNum) || epNum <= 0) continue;
    if (!firstOffsetByEp.has(epNum)) {
      firstOffsetByEp.set(epNum, {
        index: m.index ?? 0,
        firstLine: m[0].trim(),
      });
    }
  }

  if (firstOffsetByEp.size >= 2) {
    const anchors = [...firstOffsetByEp.entries()]
      .sort((a, b) => a[1].index - b[1].index)
      .map(([epNum, info]) => ({ epNum, ...info }));
    const episodes: ParsedScriptEpisodeDraft[] = [];
    for (let i = 0; i < anchors.length; i += 1) {
      const cur = anchors[i];
      const start = i === 0 && cur.index > 0 ? 0 : cur.index;
      const end = i + 1 < anchors.length ? anchors[i + 1].index : normalized.length;
      const body = normalized.slice(start, end).trim();
      const label = `第${String(cur.epNum).padStart(2, "0")}集`;
      episodes.push(
        analyzeEpisodeMetadata(cur.epNum, label, `${label} · ${cur.firstLine.slice(0, 26)}`, body),
      );
    }
    return { parseMode: "scene_prefix", episodes };
  }

  // Priority 3: Single short script or paragraph-chunk fallback
  if (normalized.length <= 5000) {
    const firstLine = normalized.split("\n")[0]?.trim().slice(0, 32) || "第01集";
    return {
      parseMode: "paragraph_fallback",
      episodes: [analyzeEpisodeMetadata(1, "第01集", firstLine, normalized)],
    };
  }

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: string[] = [];
  let bufText = "";
  for (const para of paragraphs) {
    if (bufText.length + para.length > 2600 && bufText.trim().length > 600) {
      chunks.push(bufText.trim());
      bufText = para;
    } else {
      bufText = bufText ? `${bufText}\n\n${para}` : para;
    }
  }
  if (bufText.trim()) chunks.push(bufText.trim());

  const episodes = chunks.map((chunk, idx) => {
    const epNum = idx + 1;
    const label = `第${String(epNum).padStart(2, "0")}段`;
    const firstLine = chunk.split("\n")[0]?.trim().slice(0, 26) || label;
    return analyzeEpisodeMetadata(epNum, label, `${label} · ${firstLine}`, chunk);
  });
  return { parseMode: "paragraph_fallback", episodes };
}

export function listProjectScriptEpisodes(db: StudioDb, projectCode: string): ProjectScriptEpisodeRow[] {
  return db
    .prepare("SELECT * FROM project_script_episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as ProjectScriptEpisodeRow[];
}

export function deleteProjectScriptLibrary(db: StudioDb, projectCode: string): { ok: boolean; deleted: number } {
  const res = db.prepare("DELETE FROM project_script_episodes WHERE project_code = ?").run(projectCode);
  sseHub.broadcast("script-library:updated", { project_code: projectCode, total: 0 });
  return { ok: true, deleted: res.changes };
}

export function importProjectScriptLibrary(
  db: StudioDb,
  projectCode: string,
  input: {
    rawText?: string;
    docxBase64?: string;
    filename?: string;
    replaceExisting?: boolean;
  },
): {
  parseMode: string;
  totalEpisodes: number;
  totalWords: number;
  episodes: ProjectScriptEpisodeRow[];
} {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  let text = (input.rawText || "").trim();
  if (!text && input.docxBase64) {
    const cleanB64 = input.docxBase64.replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(cleanB64, "base64");
    text = extractTextFromDocxBuffer(buf);
  }
  if (!text) {
    throw new Error("请提供有效的剧本正文或上传 .txt / .md / .docx 剧本文件");
  }

  const parsed = parseFullScriptIntoEpisodes(text);
  if (parsed.episodes.length === 0) {
    throw new Error("未能从剧本文本中识别出有效剧情内容");
  }

  const projectDir = getProjectDir(proj);
  const scriptsDir = path.join(projectDir, "00_scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, "full_script.txt"), text, "utf-8");

  const replace = input.replaceExisting !== false;
  const tx = db.transaction(() => {
    if (replace) {
      db.prepare("DELETE FROM project_script_episodes WHERE project_code = ?").run(projectCode);
    }
    const upsertStmt = db.prepare(
      `INSERT INTO project_script_episodes (
         script_ep_uid, project_code, episode_num, episode_label, title,
         content, word_count, scene_count, characters_json, hook_score, tags_json, summary, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(script_ep_uid) DO UPDATE SET
         episode_num = excluded.episode_num,
         episode_label = excluded.episode_label,
         title = excluded.title,
         content = excluded.content,
         word_count = excluded.word_count,
         scene_count = excluded.scene_count,
         characters_json = excluded.characters_json,
         hook_score = excluded.hook_score,
         tags_json = excluded.tags_json,
         summary = excluded.summary,
         updated_at = CURRENT_TIMESTAMP`,
    );
    for (const ep of parsed.episodes) {
      const uid = `${projectCode}_SEP_${String(ep.episode_num).padStart(3, "0")}`;
      upsertStmt.run(
        uid,
        projectCode,
        ep.episode_num,
        ep.episode_label,
        ep.title,
        ep.content,
        ep.word_count,
        ep.scene_count,
        JSON.stringify(ep.characters),
        ep.hook_score,
        JSON.stringify(ep.tags),
        ep.summary,
      );
    }
  });
  tx();

  const saved = listProjectScriptEpisodes(db, projectCode);
  const totalWords = saved.reduce((sum, r) => sum + (r.word_count || 0), 0);
  sseHub.broadcast("script-library:updated", { project_code: projectCode, total: saved.length });
  return {
    parseMode: parsed.parseMode,
    totalEpisodes: saved.length,
    totalWords,
    episodes: saved,
  };
}

export function buildSelectedEpisodesPromptText(
  db: StudioDb,
  projectCode: string,
  episodeNums: number[],
  maxTotalChars = 12000,
): string {
  const uniqueNums = [...new Set(episodeNums.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))];
  if (uniqueNums.length === 0) return "";
  const placeholders = uniqueNums.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT * FROM project_script_episodes WHERE project_code = ? AND episode_num IN (${placeholders}) ORDER BY episode_num ASC`,
    )
    .all(projectCode, ...uniqueNums) as ProjectScriptEpisodeRow[];
  if (rows.length === 0) return "";

  const reservePerEp = 90;
  const perBudget = Math.max(800, Math.floor((maxTotalChars - rows.length * reservePerEp) / rows.length));

  const sections = rows.map((row) => {
    let chars: string[] = [];
    try {
      chars = JSON.parse(row.characters_json || "[]") as string[];
    } catch {
      chars = [];
    }
    let body = row.content.trim();
    if (body.length > perBudget) {
      const headLen = Math.floor(perBudget * 0.6);
      const tailLen = Math.max(200, perBudget - headLen - 30);
      body = `${body.slice(0, headLen)}\n...(略去中段细节)...\n${body.slice(-tailLen)}`;
    }
    const charNote = chars.length > 0 ? ` | 人物: ${chars.join("、")}` : "";
    return `=== ${row.episode_label} (${row.title}) [约${row.word_count}字${charNote}] ===\n${body}`;
  });

  return sections.join("\n\n");
}

function loadCategoryMeta(categoryId?: string): { id: string; name: string; addon: string } {
  try {
    const cfgPath = resolveBundledConfigPath("creative_categories.json");
    if (fs.existsSync(cfgPath)) {
      const list = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as CreativeCategoryConfig[];
      const hit = (categoryId && list.find((c) => c.id === categoryId)) || list[0];
      if (hit) return { id: hit.id, name: hit.name, addon: hit.planner_system_addon || "" };
    }
  } catch {
    // ignore
  }
  return { id: categoryId || "drama_promo", name: "短剧宣发 / 投流爆款", addon: "" };
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  }
  throw new Error("未找到有效 JSON 对象");
}

function buildHeuristicCombos(rows: ProjectScriptEpisodeRow[]): ScriptComboRecommendation[] {
  const sortedByScore = [...rows].sort((a, b) => b.hook_score - a.hook_score || a.episode_num - b.episode_num);
  const top1 = sortedByScore[0];
  const ep1 = rows[0];
  const out: ScriptComboRecommendation[] = [];

  if (top1) {
    out.push({
      id: "C1",
      title: `${top1.episode_label}高能单点爆破`,
      episode_nums: [top1.episode_num],
      strategy_type: "single_climax",
      strategy_label: "高能单集提纯",
      reason: `全剧冲突评分最高（${top1.hook_score}分），场景与情绪集中在单集内闭环，最适合做成 25-45s 高转化前贴。`,
      suggested_hook: top1.summary.slice(0, 60) || "前3秒高能冲突直切入",
      target_seconds: 30,
    });
  }

  if (ep1 && top1 && ep1.episode_num !== top1.episode_num) {
    const nums = [ep1.episode_num, top1.episode_num].sort((a, b) => a - b);
    out.push({
      id: "C2",
      title: `开篇建置+高潮跨集卡点 (${nums.map((n) => `EP${n}`).join("+")})`,
      episode_nums: nums,
      strategy_type: "arc_hook_payoff",
      strategy_label: "跨集铺垫反转",
      reason: "用开篇迅速立住人物关系反差，紧接高分冲突集制造情绪爽点落地，投流留存更稳。",
      suggested_hook: `${ep1.episode_label}设局伏笔 → 瞬间切入${top1.episode_label}爆点摊牌`,
      target_seconds: 35,
    });
  }

  if (rows.length >= 2) {
    let bestPairStart = rows[0].episode_num;
    let bestPairNext = rows[1].episode_num;
    let bestPairScore = -1;
    for (let i = 0; i < rows.length - 1; i += 1) {
      const pairScore = rows[i].hook_score + rows[i + 1].hook_score;
      if (pairScore > bestPairScore) {
        bestPairScore = pairScore;
        bestPairStart = rows[i].episode_num;
        bestPairNext = rows[i + 1].episode_num;
      }
    }
    const pairNums = [bestPairStart, bestPairNext];
    out.push({
      id: `C${out.length + 1}`,
      title: `第${bestPairStart}-${bestPairNext}集连贯悬念断章`,
      episode_nums: pairNums,
      strategy_type: "suspense_cliffhanger",
      strategy_label: "强悬念钩子卡点",
      reason: "连续两集剧情连贯且冲突密集，可在危机即将揭晓的一瞬断帧，引导观众追看后续。",
      suggested_hook: `第${bestPairStart}集冲突升级至临界点，第${bestPairNext}集真相将露未露时悬念收尾`,
      target_seconds: 40,
    });
  }

  return out;
}

export async function recommendScriptEpisodeCombos(
  db: StudioDb,
  params: {
    projectCode: string;
    categoryId?: string;
    focusNote?: string;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  totalEpisodes: number;
  combos: ScriptComboRecommendation[];
}> {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(params.projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${params.projectCode}`);

  const allRows = listProjectScriptEpisodes(db, params.projectCode);
  if (allRows.length === 0) {
    throw new Error("当前项目剧本库为空，请先导入并智能拆解全集剧本");
  }

  // Stage 1 (Automated): keep compact map (<=40 -> all; >40 -> EP1..EP5 + top 30 by hook_score)
  let sampledRows = allRows;
  if (allRows.length > 40) {
    const pickedSet = new Set<number>();
    for (const r of allRows.slice(0, 5)) pickedSet.add(r.episode_num);
    const byHook = [...allRows.slice(5)].sort((a, b) => b.hook_score - a.hook_score);
    for (const r of byHook.slice(0, 30)) pickedSet.add(r.episode_num);
    sampledRows = allRows.filter((r) => pickedSet.has(r.episode_num));
  }

  const epMapLines = sampledRows.map((r) => {
    let chars: string[] = [];
    let tags: string[] = [];
    try {
      chars = JSON.parse(r.characters_json || "[]") as string[];
    } catch {
      chars = [];
    }
    try {
      tags = JSON.parse(r.tags_json || "[]") as string[];
    } catch {
      tags = [];
    }
    return `- 集号 ${r.episode_num} (${r.episode_label}, 冲突分:${r.hook_score}, ${r.scene_count}场, ${r.word_count}字, 标签:${tags.join("/")}, 人物:${chars.slice(0, 4).join("、")}): ${r.summary}`;
  });

  const validEpSet = new Set(allRows.map((r) => r.episode_num));
  const category = loadCategoryMeta(params.categoryId || proj.default_category);

  // Stage 2 (LLM strategic selection & combination)
  try {
    const systemPrompt = [
      "你是资深 AI 短视频内容策划与短剧投流主编。",
      category.addon,
      "用户导入了全集剧本并完成了自动化按集拆解。直接把全本塞给生成模型会稀释重点、引发人物与场景混淆。",
      "请根据以下【分集自动画像索引】，为用户推荐 3~4 组最适合做高转化/高完播创意短视频的「单集精炼」或「跨集组合」选集方案：",
      "- 单集名场面提纯（single_climax）：选 1 集冲突最炸裂的高能片段放大视觉细节",
      "- 跨集铺垫反转（arc_hook_payoff）：选 2~3 集（如立人设+大反转），构建清晰起承转合",
      "- 人物反差二创（character_contrast）：挑同一核心角色表现反差较大的 1~2 集做对比创意",
      "- 强悬念前贴钩子（suspense_cliffhanger）：在危机爆发前夜断章制造强好奇心",
      "每个推荐组合的目标成片总时长 target_seconds 请控制在 25~45 秒之间（默认推荐 35 秒），方便后续拆分成 2~3 个 10~15 秒的即梦 Seedance 镜头卡。",
      "strict JSON output only:",
      `{
  "combos": [
    {
      "id": "C1",
      "title": "组合创意标题（16字内）",
      "episode_nums": [1, 3],
      "strategy_type": "arc_hook_payoff",
      "strategy_label": "跨集铺垫反转",
      "reason": "为何选这几集以及如何剪辑组合（40字内）",
      "suggested_hook": "前3秒如何切入抓人",
      "target_seconds": 35
    }
  ]
}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const userPrompt = [
      `【创作大类】${category.name}`,
      `【全剧共 ${allRows.length} 集；本次提供索引 ${sampledRows.length} 集】`,
      params.focusNote?.trim() ? `【用户重点偏好】${params.focusNote.trim()}` : "",
      `【分集自动画像索引】\n${epMapLines.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const resp = await invokeSelectedLlm(params.providerId, systemPrompt, [{ role: "user", content: userPrompt }], getRepoRoot());
    const parsed = parseJsonObjectSafe(resp.text);
    const rawCombos = Array.isArray(parsed.combos) ? (parsed.combos as Array<Record<string, unknown>>) : [];

    const validCombos: ScriptComboRecommendation[] = [];
    for (let i = 0; i < rawCombos.length; i += 1) {
      const rc = rawCombos[i];
      const epNums = Array.isArray(rc.episode_nums)
        ? [...new Set(rc.episode_nums.map(Number).filter((n) => validEpSet.has(n)))].sort((a, b) => a - b)
        : [];
      if (epNums.length === 0) continue;
      const st = String(rc.strategy_type || "arc_hook_payoff");
      const strategyType: ScriptComboRecommendation["strategy_type"] =
        st === "single_climax" || st === "arc_hook_payoff" || st === "character_contrast" || st === "suspense_cliffhanger"
          ? st
          : epNums.length === 1
            ? "single_climax"
            : "arc_hook_payoff";
      validCombos.push({
        id: String(rc.id || `C${validCombos.length + 1}`),
        title: String(rc.title || `第${epNums.join("+")}集创意组合`),
        episode_nums: epNums,
        strategy_type: strategyType,
        strategy_label: String(rc.strategy_label || "AI 优选组合"),
        reason: String(rc.reason || ""),
        suggested_hook: String(rc.suggested_hook || ""),
        target_seconds: Math.max(25, Math.min(45, Number(rc.target_seconds) || 35)),
      });
    }

    if (validCombos.length > 0) {
      return {
        usedProviderId: resp.usedProviderId,
        totalEpisodes: allRows.length,
        combos: validCombos,
      };
    }
  } catch {
    // Fall back to deterministic heuristic recommendations below
  }

  return {
    usedProviderId: "heuristic-fallback",
    totalEpisodes: allRows.length,
    combos: buildHeuristicCombos(allRows),
  };
}

export function batchCreateCreativesFromCombos(
  db: StudioDb,
  projectCode: string,
  params: {
    categoryId?: string;
    combos: Array<{
      title: string;
      episode_nums: number[];
      strategy_label?: string;
      suggested_hook?: string;
      target_seconds?: number;
    }>;
  },
): EpisodeRow[] {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  if (!Array.isArray(params.combos) || params.combos.length === 0) {
    throw new Error("请至少传入一个选集组合");
  }

  const created: EpisodeRow[] = [];
  for (const combo of params.combos) {
    const epNums = [...new Set((combo.episode_nums || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
    const combinedText = buildSelectedEpisodesPromptText(db, projectCode, epNums, 12000);
    const bp: CreativeBlueprint = {
      category_id: params.categoryId || proj.default_category || "drama_promo",
      source_type: "SCRIPT_EXTEND",
      title: combo.title || `第${epNums.join("+")}集创意单`,
      hook: combo.suggested_hook || "",
      style_dna: "",
      target_total_seconds: combo.target_seconds || 35,
      brief_text: combo.suggested_hook || "",
      script_source_text: combinedText,
      selected_episode_nums: epNums,
      combo_strategy: combo.strategy_label || "AI 选集组合",
      beats: [],
    };

    const ep = createCreativeItem(db, projectCode, {
      title: bp.title,
      category_id: bp.category_id,
      source_type: "SCRIPT_EXTEND",
      brief_text: combo.suggested_hook || "",
      blueprint: bp,
    });

    if (combinedText) {
      db.prepare(
        "UPDATE episodes SET script_md5 = ?, script_word_count = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
      ).run(computeStringMd5(combinedText), combinedText.length, ep.ep_uid);
    }
    const fresh = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as EpisodeRow;
    created.push(fresh);
  }

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return created;
}
