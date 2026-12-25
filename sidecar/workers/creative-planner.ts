import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCreativeItem, ensureEpisodeDirs, registerAssetFile, writeEpisodeManifest } from "../orchestrator/asset-manager.js";
import { remixAssetWithDreamina } from "./asset-remixer.js";
import { extractPromptSection } from "./dreamina-worker.js";
import { getRepoRoot, resolveBundledConfigPath, type StudioDb } from "../orchestrator/db.js";
import { parseDraftMarkdown } from "../orchestrator/draft-parser.js";
import { resolveEpisodeFile } from "../orchestrator/episode-files.js";
import {
  computeStringMd5,
  getEpisodeDir,
  getProjectDir,
  invalidateEpisodeDirtyCache,
  recomputeEpisodeDirtyState,
  writeEpisodeStateSnapshot,
} from "../orchestrator/fingerprint.js";
import { buildSelectedEpisodesPromptText } from "../orchestrator/script-library.js";
import { sseHub } from "../orchestrator/sse.js";
import { updateTrackedJobProgress } from "../orchestrator/task-center.js";
import type {
  AssetRow,
  CreativeBeat,
  CreativeBlueprint,
  CreativeCategoryConfig,
  CreativeSourceType,
  CreativeTemplateRow,
  DrawGroupRow,
  EpisodeRow,
  GroupBinding,
  ParsedShot,
  ProjectRow,
  RoleCastingEntry,
  ScriptCreativeProposal,
  VideoGenMode,
} from "../orchestrator/types.js";
import {
  buildAssetMappingTable,
  buildVoiceTable,
  invokeSelectedLlm,
  loadStoryboardSkillTexts,
  runSubmitCheck,
  stripOuterFences,
  type SubmitCheckResult,
} from "./skill-runner.js";

const FALLBACK_CATEGORIES: CreativeCategoryConfig[] = [
  {
    id: "drama_promo",
    name: "短剧宣发 / 投流爆款",
    short_name: "短剧宣发",
    badge_color: "#F97316",
    description: "强前 3 秒 Hook、极端冲突与情绪反转。",
    default_shot_seconds: 25,
    allowed_shot_seconds: [25, 30, 15],
    prefer_keyframe_first: false,
    strict_drama_checks: false,
    default_video_mode: "multimodal_ref",
    recommended_asset_categories: ["character", "scene", "prop", "style_ref"],
    hook_guidance: "前 3 秒必须出现强冲突动作或视觉奇观特写。",
    planner_system_addon: "重点突出强爽点冲突与高情绪张力。",
  },
];

export function loadCreativeCategories(): CreativeCategoryConfig[] {
  const cfgPath = resolveBundledConfigPath("creative_categories.json");
  if (!fs.existsSync(cfgPath)) return FALLBACK_CATEGORIES;
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as CreativeCategoryConfig[];
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : FALLBACK_CATEGORIES;
  } catch {
    return FALLBACK_CATEGORIES;
  }
}

export function getCreativeCategory(categoryId: string | null | undefined): CreativeCategoryConfig {
  const list = loadCreativeCategories();
  return list.find((c) => c.id === categoryId) || list[0];
}

export function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as Record<string, unknown>;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    }
    throw new Error("大模型未返回合法的 CreativeBlueprint JSON");
  }
}

function formatBeatPromptText(beat: CreativeBeat): string {
  const lines = [beat.video_prompt.trim()];
  if (beat.camera_move && !beat.video_prompt.includes(beat.camera_move)) {
    lines.push(`运镜调度：${beat.camera_move.trim()}`);
  }
  if (beat.audio_narration && beat.audio_narration.trim() && !beat.video_prompt.includes(beat.audio_narration.trim())) {
    lines.push(`声音/旁白：${beat.audio_narration.trim()}`);
  }
  return lines.filter(Boolean).join("\n");
}

function ensureAtPrefix(tag: string): string {
  const s = tag.trim();
  return s.startsWith("@") ? s : `@${s}`;
}

function getAssetBasePrefix(tagName: string): string {
  return ensureAtPrefix(tagName).split(/[-_—·\s]/)[0].toLowerCase();
}

function inferRoleTypeFromCategory(category: AssetRow["category"]): RoleCastingEntry["role_type"] {
  if (category === "scene") return "scene";
  if (category === "product") return "product";
  if (category === "prop") return "prop";
  return "character";
}

export function roleTypeToAssetCategory(rt: RoleCastingEntry["role_type"]): AssetRow["category"] {
  if (rt === "scene") return "scene";
  if (rt === "product") return "product";
  if (rt === "prop" || rt === "creature") return "prop";
  return "character";
}

const CREATURE_NAME_RE =
  /(?:老虎|白虎|橙虎|虎群|狼群|狮|猛虎|野狼|猎豹|黑豹|棕熊|猎犬|忠犬|老狗|猎狗|骏马|战马|巨龙|飞龙|神兽|猛兽|凶兽|兽群|飞鹰|巨鹰|猫头鹰|动物|生物|马|狼|虎|狮|熊|狗|猫|蛇|龙|鹰|鹿|象)/;
const HUMAN_ROLE_RE =
  /(?:男主|女主|主角|女性|男性|夫人|太太|奶奶|爷爷|父亲|母亲|爸爸|妈妈|少年|少女|青年|老人|老头|老太|长者|年长|大爷|大妈|兄长|哥哥|姐姐|妹妹|弟弟|总裁|保镖|守卫|侍卫|医生|警察|护士|司机|老板|阿姨|叔叔|先生|小姐|少爷|千金|女佣|管家|仪式者|祭司|人物|角色|男|女)/;

export function cleanPlaceholderRoleName(raw: string): string {
  const cleaned = (raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[\[\]【】()（）]/g, "")
    .replace(/(?:多图参考|角色参考图|场景参考图|参考图|设定图|立绘参考|多图|参考)$/g, "")
    .replace(/[\\/\s]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .trim();
  if (!cleaned || cleaned === "无参考" || cleaned === "无" || cleaned === "未知") return "";
  return cleaned;
}

export function normalizeRoleType(
  raw: unknown,
  roleName?: string,
  roleDesc?: string,
): RoleCastingEntry["role_type"] {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const combinedName = (roleName || "").trim();
  const combinedText = `${combinedName} ${roleDesc || ""}`.trim();

  if (val === "creature" || val === "animal" || val === "生物" || val === "动物") {
    return "creature";
  }
  if (val === "scene" || val === "product" || val === "prop") {
    return val;
  }
  if (
    combinedName &&
    CREATURE_NAME_RE.test(combinedName) &&
    !HUMAN_ROLE_RE.test(combinedName)
  ) {
    return "creature";
  }
  if (
    !val &&
    combinedText &&
    CREATURE_NAME_RE.test(combinedText) &&
    !HUMAN_ROLE_RE.test(combinedName || combinedText)
  ) {
    return "creature";
  }
  return "character";
}

export const SINGLE_FRAME_CONSTRAINTS =
  "单一完整电影实拍画幅（严禁九宫格、严禁四宫格、严禁多格漫画分镜、严禁拼图分栏），画面纯净写实，绝对禁止出现任何文字、时间码、字幕、对话气泡或水印。";

export function sanitizeImagePromptText(raw: string): string {
  if (!raw || !raw.trim()) return "";
  let s = raw
    .replace(/@\[[^\]]*\]/g, " ")
    .replace(/@[A-Za-z0-9_\u4e00-\u9fa5-]+/g, " ")
    .replace(/\{\{node:[^}]+\}\}/g, " ")
    .replace(/[（(]\s*\d+(?:\.\d+)?\s*[-~～—–]\s*\d+(?:\.\d+)?\s*(?:秒|s|S)?\s*[）)]/g, " ")
    .replace(/\d+(?:\.\d+)?\s*[-~～—–]\s*\d+(?:\.\d+)?\s*(?:秒|s|S)[：:，,\s]*/g, " ")
    .replace(/(?:第?\s*\d+\s*[-~～]?\s*\d*\s*镜(?:头)?|镜头\s*\d+)[：:，,\s]*/g, " ")
    .replace(/["“「][^"”」\n]{1,80}["”」]/g, " ")
    .replace(/(?:画面字幕|悬念字幕|字幕逐字|逐字浮现|浮现字幕|配文|标题字样|文字浮现)[^，,。；\n]*/g, " ")
    .replace(/(?:留下|浮现|显示|打出|配有)[^，,。；\n]*(?:字幕|字样|文字)[^，,。；\n]*/g, " ");

  const clauses = s
    .split(/[。；;\n]+/)
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) =>
      c
        .split(/[，,]+/)
        .map((sub) =>
          sub
            .replace(/^(?:切回|切至|切换至|画面切到|镜头切到|随后切至|然后|接着)\s*/g, "")
            .trim(),
        )
        .filter((sub) => {
          if (!sub) return false;
          if (/(?:字幕|旁白|画外音|台词|配音|对白|切黑|黑屏|转场|交替剪辑|快切|声效|音效|大喊|惊恐喊|低声说|平静说|说道|逐字浮现)/.test(sub)) {
            return false;
          }
          return true;
        })
        .join("，"),
    )
    .filter(Boolean);

  return clauses.join("；").replace(/\s+/g, " ").trim();
}

export function extractOpeningInstant(visualDesc: string): string {
  const raw = (visualDesc || "").trim();
  if (!raw) return "";
  const timeMatches = [...raw.matchAll(/\d+(?:\.\d+)?\s*[-~～—–]\s*\d+(?:\.\d+)?\s*(?:秒|s|S)/g)];
  let slice = raw;
  if (timeMatches.length >= 2 && typeof timeMatches[1].index === "number") {
    slice = raw.slice(0, timeMatches[1].index);
  } else {
    const sentences = raw.split(/[。；;\n]+/).map((x) => x.trim()).filter(Boolean);
    if (sentences.length > 2) {
      slice = sentences.slice(0, 2).join("。");
    }
  }
  const cleaned = sanitizeImagePromptText(slice);
  return cleaned || sanitizeImagePromptText(raw).slice(0, 140);
}

function textContainsKey(haystackLower: string, keyLower: string): boolean {
  if (!keyLower || keyLower.length < 2) return false;
  if (/^[a-z0-9_-]+$/i.test(keyLower)) {
    const escaped = keyLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(haystackLower);
  }
  return haystackLower.includes(keyLower);
}

function extractAssetMatchKeys(asset: AssetRow): { primaryName: string; keys: string[] } {
  const bare = asset.tag_name.replace(/^@/, "").trim();
  const prefix = bare.split(/[-_—·\s]/)[0]?.trim() || bare;
  const alias = asset.script_alias?.trim() || "";
  const primaryName =
    alias && alias !== bare
      ? alias
      : prefix.length >= 2
        ? prefix
        : alias || bare;
  const rawKeys = [alias, bare, prefix].filter((k) => k && k.trim().length >= 2);
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const k of rawKeys) {
    const trimmed = k.trim();
    const low = trimmed.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      keys.push(trimmed);
    }
  }
  return { primaryName, keys };
}

function assetMatchesRoleName(asset: AssetRow, roleName: string): boolean {
  const rn = roleName.trim().toLowerCase();
  if (!rn || rn.length < 2) return false;
  const { primaryName, keys } = extractAssetMatchKeys(asset);
  if (primaryName.toLowerCase() === rn) return true;
  return keys.some((k) => {
    const kl = k.toLowerCase();
    return kl === rn || textContainsKey(rn, kl) || textContainsKey(kl, rn);
  });
}

export function detectExactNameCasting(beats: CreativeBeat[], readyAssets: AssetRow[]): RoleCastingEntry[] {
  const candidateAssets = readyAssets.filter(
    (a) => a.status === "READY" && a.category !== "video_frame" && a.category !== "audio_bgm",
  );
  if (candidateAssets.length === 0 || beats.length === 0) return [];

  const groupsByRole = new Map<
    string,
    { canonicalName: string; assets: AssetRow[]; keys: Map<string, string> }
  >();
  for (const asset of candidateAssets) {
    const { primaryName, keys } = extractAssetMatchKeys(asset);
    if (!primaryName || primaryName.length < 2) continue;
    const mapKey = primaryName.toLowerCase();
    let bucket = groupsByRole.get(mapKey);
    if (!bucket) {
      bucket = { canonicalName: primaryName, assets: [], keys: new Map() };
      groupsByRole.set(mapKey, bucket);
    }
    bucket.assets.push(asset);
    for (const k of keys) {
      bucket.keys.set(k.toLowerCase(), k);
    }
  }

  const casting: RoleCastingEntry[] = [];
  for (const bucket of groupsByRole.values()) {
    const keyList = [...bucket.keys.keys()];
    const matchedBeats: Array<{ gid: string; textLower: string }> = [];
    for (const beat of beats) {
      const textLower = `${beat.title || ""}\n${beat.visual_desc || ""}\n${beat.audio_narration || ""}`.toLowerCase();
      if (keyList.some((kl) => textContainsKey(textLower, kl))) {
        matchedBeats.push({ gid: beat.gid, textLower });
      }
    }
    if (matchedBeats.length === 0) continue;

    const combinedText = matchedBeats.map((mb) => mb.textLower).join("\n");
    let bestAsset = bucket.assets[0];
    let bestScore = -1;
    for (const asset of bucket.assets) {
      const bareLower = asset.tag_name.replace(/^@/, "").toLowerCase();
      let score = 0;
      if (textContainsKey(combinedText, bareLower)) score += 10;
      const tokens = bareLower.split(/[-_—·\s]+/).slice(1);
      for (const tok of tokens) {
        if (tok.length >= 2 && textContainsKey(combinedText, tok)) score += 3;
      }
      if (asset.episode_id !== null) score += 1;
      if (score > bestScore) {
        bestScore = score;
        bestAsset = asset;
      }
    }

    casting.push({
      role_name: bucket.canonicalName,
      role_type: inferRoleTypeFromCategory(bestAsset.category),
      gids: matchedBeats.map((mb) => mb.gid),
      asset_uid: bestAsset.asset_uid,
      asset_tag: ensureAtPrefix(bestAsset.tag_name),
      match_source: "exact_name",
      match_reason: "资产库同名精准匹配",
      confidence: 100,
    });
  }

  return casting;
}

const ROLE_STOP_WORDS = new Set([
  "镜头",
  "镜头位置",
  "运镜",
  "表演",
  "人物",
  "主要人物",
  "角色",
  "场景",
  "场景参照",
  "画面",
  "台词",
  "旁白",
  "音效",
  "动作",
  "参考",
  "注意",
  "时间",
  "对白语言",
  "关键道具与通路",
  "旁白解说",
  "画外音",
  "字幕",
]);

function extractFallbackRoleCandidates(
  shots: Array<{ gid: string; text: string }>,
  scriptSourceText?: string,
  existingCasting?: RoleCastingEntry[],
): Array<{ role_name: string; role_type: RoleCastingEntry["role_type"]; gids: string[] }> {
  const roles = new Map<string, { role_name: string; role_type: RoleCastingEntry["role_type"]; gids: Set<string> }>();
  const addRole = (rawName: string, roleType: RoleCastingEntry["role_type"], gid?: string) => {
    const cleaned = rawName
      .split(/[（(/｜|]/)[0]
      .replace(/^[@#\s]+|[\s.,，。！!？?：:]+$/g, "")
      .trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 10 || ROLE_STOP_WORDS.has(cleaned)) return;
    if (/^(G\d+|镜头\d+|\d+)/i.test(cleaned)) return;
    let entry = roles.get(cleaned);
    if (!entry) {
      entry = { role_name: cleaned, role_type: roleType, gids: new Set() };
      roles.set(cleaned, entry);
    }
    if (gid) entry.gids.add(gid);
  };

  for (const rc of existingCasting || []) {
    addRole(rc.role_name, rc.role_type);
    for (const g of rc.gids || []) addRole(rc.role_name, rc.role_type, g);
  }

  for (const s of shots) {
    for (const m of s.text.matchAll(/(?:人物|角色|出场角色)[：:]\s*([^\n]+)/g)) {
      for (const part of m[1].split(/[、,，/]+/)) {
        addRole(part, "character", s.gid);
      }
    }
    for (const m of s.text.matchAll(/(?:^|\n)\s*([A-Za-z\u4e00-\u9fa5]{2,8})\s*[：:]/g)) {
      addRole(m[1], "character", s.gid);
    }
  }

  if (roles.size === 0 && scriptSourceText) {
    for (const m of scriptSourceText.matchAll(/(?:人物|角色)[：:]\s*([^\n]+)/g)) {
      for (const part of m[1].split(/[、,，/]+/)) {
        addRole(part, "character");
      }
    }
  }

  // Assign appearing gids for any role extracted without specific gids
  const allGids = shots.map((s) => s.gid);
  for (const entry of roles.values()) {
    const keyLower = entry.role_name.toLowerCase();
    for (const s of shots) {
      if (textContainsKey(s.text.toLowerCase(), keyLower)) {
        entry.gids.add(s.gid);
      }
    }
    if (entry.gids.size === 0) {
      for (const g of allGids) entry.gids.add(g);
    }
  }

  return [...roles.values()].map((r) => ({
    role_name: r.role_name,
    role_type: r.role_type,
    gids: [...r.gids],
  }));
}

export function saveBlueprintAndGroups(
  db: StudioDb,
  epUid: string,
  blueprint: CreativeBlueprint,
  opts?: { storyboardOnly?: boolean },
): { blueprint: CreativeBlueprint; groups: DrawGroupRow[] } {
  const isStoryboardOnly = Boolean(opts?.storyboardOnly);
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const category = getCreativeCategory(blueprint.category_id || ep.category_id);
  const availableAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const assetByTag = new Map<string, AssetRow>();
  for (const a of availableAssets) {
    if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
      assetByTag.set(a.tag_name, a);
    }
  }

  const unresolvedPlaceholderGids = new Map<string, Set<string>>();

  const normalizedBeats: CreativeBeat[] = (blueprint.beats || []).map((b, idx) => {
    const rawSec = Number(b.seconds) || category.default_shot_seconds || 10;
    const clampedSec = Math.max(4, Math.min(30, Math.round(rawSec)));
    const gid = `G${idx + 1}`;
    const mode: VideoGenMode =
      b.recommended_video_mode === "first_frame" ||
      b.recommended_video_mode === "first_last_frame" ||
      b.recommended_video_mode === "multimodal_ref"
        ? b.recommended_video_mode
        : category.default_video_mode;

    const cleanTags: string[] = [];
    for (const rawTag of Array.isArray(b.bound_asset_tags) ? b.bound_asset_tags : []) {
      const trimmed = String(rawTag || "").trim();
      if (!trimmed) continue;
      const bare = trimmed.replace(/^@+/, "").trim();
      if (!bare || bare === "无参考" || bare === "无") continue;
      const atTag = ensureAtPrefix(bare);
      const matched = assetByTag.get(atTag) || assetByTag.get(bare);
      if (matched) {
        const normMatched = ensureAtPrefix(matched.tag_name);
        if (!cleanTags.includes(normMatched)) cleanTags.push(normMatched);
        continue;
      }
      const isDirtyPlaceholder = /[\[\]\/]/.test(trimmed) || /(?:多图参考|参考图)/.test(trimmed);
      if (isDirtyPlaceholder) {
        const cleanName = cleanPlaceholderRoleName(trimmed);
        if (cleanName) {
          let gidSet = unresolvedPlaceholderGids.get(cleanName);
          if (!gidSet) {
            gidSet = new Set();
            unresolvedPlaceholderGids.set(cleanName, gidSet);
          }
          gidSet.add(gid);
        }
        continue;
      }
      if (isStoryboardOnly) {
        let gidSet = unresolvedPlaceholderGids.get(bare);
        if (!gidSet) {
          gidSet = new Set();
          unresolvedPlaceholderGids.set(bare, gidSet);
        }
        gidSet.add(gid);
      }
      if (!cleanTags.includes(atTag)) cleanTags.push(atTag);
    }

    return {
      gid,
      seconds: clampedSec,
      title: (b.title || `镜头 ${idx + 1}`).trim(),
      visual_desc: (b.visual_desc || "").trim(),
      camera_move: (b.camera_move || "稳定推进").trim(),
      audio_narration: (b.audio_narration || "").trim(),
      keyframe_prompt: isStoryboardOnly
        ? (b.keyframe_prompt || "").trim()
        : (b.keyframe_prompt || b.visual_desc || "").trim(),
      video_prompt: isStoryboardOnly ? "" : (b.video_prompt || b.visual_desc || "").trim(),
      bound_asset_tags: cleanTags.slice(0, 5),
      recommended_video_mode: mode,
    };
  });

  const autoExactCasting =
    isStoryboardOnly &&
    availableAssets.length > 0 &&
    (!blueprint.role_casting || blueprint.role_casting.length === 0)
      ? detectExactNameCasting(normalizedBeats, availableAssets)
      : [];
  let effectiveCasting: RoleCastingEntry[] | undefined =
    blueprint.role_casting && blueprint.role_casting.length > 0
      ? blueprint.role_casting
      : autoExactCasting.length > 0
        ? [...autoExactCasting]
        : undefined;

  if (isStoryboardOnly && unresolvedPlaceholderGids.size > 0) {
    const mergedCasting = effectiveCasting ? [...effectiveCasting] : [];
    const existingNames = new Set(mergedCasting.map((rc) => rc.role_name.toLowerCase()));
    const existingTags = new Set(mergedCasting.map((rc) => (rc.asset_tag || "").toLowerCase()).filter(Boolean));
    for (const [roleName, gidSet] of unresolvedPlaceholderGids.entries()) {
      if (existingNames.has(roleName.toLowerCase()) || existingTags.has(`@${roleName.toLowerCase()}`)) continue;
      existingNames.add(roleName.toLowerCase());
      mergedCasting.push({
        role_name: roleName,
        role_type: normalizeRoleType(undefined, roleName),
        gids: [...gidSet],
        asset_uid: null,
        asset_tag: null,
        match_source: "unmatched",
        match_reason: "分镜占位待定，请选择已有图、AI提词生图或标记为纯文字",
      });
    }
    effectiveCasting = mergedCasting;
  }

  const beatRoleNameByGidTag = new Map<string, Map<string, string>>();
  for (const rc of autoExactCasting) {
    if (!rc.asset_tag) continue;
    for (const gid of rc.gids) {
      let tagMap = beatRoleNameByGidTag.get(gid);
      if (!tagMap) {
        tagMap = new Map<string, string>();
        beatRoleNameByGidTag.set(gid, tagMap);
      }
      tagMap.set(ensureAtPrefix(rc.asset_tag), rc.role_name);
    }
  }

  for (const beat of normalizedBeats) {
    const extraMap = beatRoleNameByGidTag.get(beat.gid);
    if (!extraMap) continue;
    const merged = [...beat.bound_asset_tags];
    for (const tag of extraMap.keys()) {
      if (!merged.includes(tag) && merged.length < 5) {
        merged.push(tag);
      }
    }
    beat.bound_asset_tags = merged;
  }

  const normalizedBlueprint: CreativeBlueprint = {
    ...blueprint,
    category_id: category.id,
    title: (blueprint.title || ep.title || ep.episode_id).trim(),
    stage: isStoryboardOnly ? "STORYBOARD_DRAFT" : "PROMPTS_READY",
    prompts_compiled_at: isStoryboardOnly
      ? undefined
      : blueprint.prompts_compiled_at || new Date().toISOString(),
    beats: normalizedBeats,
    role_casting: effectiveCasting,
  };

  const runTx = db.transaction(() => {
    db.prepare(
      `UPDATE review_tickets SET group_uid = NULL
       WHERE group_uid IN (SELECT group_uid FROM draw_groups WHERE ep_uid = ?)`,
    ).run(epUid);
    db.prepare("DELETE FROM draw_groups WHERE ep_uid = ?").run(epUid);

    const insertGroup = db.prepare(
      `INSERT INTO draw_groups (
         group_uid, ep_uid, gid, order_index, seconds, aspect, model, resolution,
         video_mode, bindings_json, shots_json, prompt_text, target_takes, h_group,
         status, human_locked
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    normalizedBeats.forEach((beat, idx) => {
      const groupUid = `${epUid}_${beat.gid}`;
      const roleMap = beatRoleNameByGidTag.get(beat.gid);
      const bindings: GroupBinding[] = beat.bound_asset_tags
        .map((tag) => {
          const bare = tag.replace(/^@+/, "");
          const matched = assetByTag.get(tag) || assetByTag.get(bare);
          if (isStoryboardOnly && !matched) {
            return null;
          }
          const roleName = roleMap?.get(ensureAtPrefix(tag));
          return {
            name: roleName || matched?.script_alias || bare,
            tag: matched ? ensureAtPrefix(matched.tag_name) : tag,
            duty: matched?.category || "参考",
            file: matched?.rel_path ? path.basename(matched.rel_path) : undefined,
            asset_uid: matched?.asset_uid,
            file_md5: matched?.file_md5,
            missing: !matched,
          } as GroupBinding;
        })
        .filter((x): x is GroupBinding => x !== null);
      const shots: ParsedShot[] = [
        {
          num: 1,
          start: 0,
          end: beat.seconds,
          position: beat.title,
          camera: beat.camera_move,
          performance: beat.visual_desc || beat.video_prompt,
          lines: beat.audio_narration ? [beat.audio_narration] : [],
        },
      ];
      const promptText = isStoryboardOnly ? "" : formatBeatPromptText(beat);
      const hGroup = computeStringMd5(`${promptText}||${beat.seconds}||${beat.recommended_video_mode}`);
      insertGroup.run(
        groupUid,
        epUid,
        beat.gid,
        idx + 1,
        beat.seconds,
        proj.aspect_ratio || "9:16",
        proj.default_model || "dreamina_happywan",
        proj.resolution || "480P",
        beat.recommended_video_mode,
        JSON.stringify(bindings),
        JSON.stringify(shots),
        promptText,
        proj.default_takes_per_group || 1,
        hGroup,
        isStoryboardOnly ? "SYNCED" : "LOCKED",
        isStoryboardOnly ? 0 : 1,
      );
    });

    db.prepare(
      `UPDATE episodes SET
         title = COALESCE(?, title),
         category_id = ?,
         source_type = ?,
         blueprint_json = ?,
         current_gate = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid = ?`,
    ).run(
      normalizedBlueprint.title,
      normalizedBlueprint.category_id,
      normalizedBlueprint.source_type,
      JSON.stringify(normalizedBlueprint),
      isStoryboardOnly ? "STAGE_1_ASSETS_LOCKED" : "STAGE_2_PROMPTS_LOCKED",
      epUid,
    );
  });

  runTx();
  invalidateEpisodeDirtyCache(epUid);
  writeEpisodeStateSnapshot(db, epUid);
  sseHub.broadcast("prompts:updated", { ep_uid: epUid, project_code: proj.project_code });
  sseHub.broadcast("episodes:updated", { ep_uid: epUid, project_code: proj.project_code });

  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as DrawGroupRow[];
  return { blueprint: normalizedBlueprint, groups };
}

export interface CompileManualBriefParams {
  epUid: string;
  briefText: string;
  categoryId?: string;
  targetTotalSeconds?: number;
  defaultBeatSeconds?: number;
  selectedAssetUids?: string[];
  storyboardOnly?: boolean;
  dialogueLanguage?: string;
  providerId?: string;
  extraInstruction?: string;
  jobId?: string;
}

export async function compileManualCreativeBrief(
  db: StudioDb,
  params: CompileManualBriefParams,
): Promise<{
  usedProviderId: string;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const briefText = (params.briefText || "").trim();
  if (!briefText) throw new Error("请先输入手动创意方案描述");

  const category = getCreativeCategory(params.categoryId || ep.category_id || proj.default_category);
  const beatSeconds = Math.max(
    15,
    Math.min(30, Math.round(Number(params.defaultBeatSeconds) || category.default_shot_seconds || 25)),
  );
  const targetTotalSec = Math.max(25, Math.min(90, Math.round(Number(params.targetTotalSeconds) || 30)));
  const targetGroupCount = Math.max(1, Math.round(targetTotalSec / beatSeconds));

  const projectDir = getProjectDir(proj);
  const epDir = ensureEpisodeDirs(projectDir, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  fs.writeFileSync(scriptPath, briefText, "utf-8");
  db.prepare(
    "UPDATE episodes SET script_md5 = ?, script_word_count = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
  ).run(computeStringMd5(briefText), briefText.length, ep.ep_uid);

  const allReadyAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const selectedSet = new Set((params.selectedAssetUids || []).filter(Boolean));
  const usableAssets =
    selectedSet.size > 0
      ? allReadyAssets.filter((a) => selectedSet.has(a.asset_uid))
      : allReadyAssets;

  const assetListText =
    usableAssets.length > 0
      ? usableAssets
          .map(
            (a) =>
              `- ${a.tag_name} | 类别:${a.category} | 层级:${a.asset_layer} | 别名:${a.script_alias || a.tag_name.replace(/^@/, "")}`,
          )
          .join("\n")
      : "（当前未指定参考资产，如需引用可留空或按纯文生/先文生首帧处理）";

  const isStoryboardOnly = Boolean(params.storyboardOnly);

  const briefLang = resolveDialogueLanguage(params.dialogueLanguage);
  const systemPrompt = [
    "你是资深 AI 创意视频导演与分镜策划师。",
    category.planner_system_addon,
    `开篇钩子要求：${category.hook_guidance}`,
    `当前画幅：${proj.aspect_ratio}；单组视频支持时长档位：${category.allowed_shot_seconds.join("/")} 秒（当前要求单组时长：${beatSeconds} 秒）；成片目标总时长约 ${targetTotalSec} 秒。`,
    "重要制作规范：",
    `1. **严格满足单组视频最小 25 秒（25~30 秒）要求**：Seedance 2.5 单次可稳出 25~30 秒多子镜连贯成片。请根据目标总时长 ${targetTotalSec} 秒规划约 ${targetGroupCount} 个视频生成组（beats[]），**每个生成组（G1/G2...）的 seconds 必须设置在 ${beatSeconds >= 25 ? "25~30" : String(beatSeconds)} 秒（严格不少于 ${beatSeconds >= 25 ? 25 : beatSeconds} 秒且不超过 30 秒）**；25~30 秒短片输出 1 个完整组，50~60 秒输出 2 个组，严禁拆成 5s/10s/15s 的碎片段！`,
    isStoryboardOnly
      ? "2. 【当前仅出分镜阶段】先专注把每镜的 `visual_desc`（画面内容、角色造型与动作）、`camera_move`（景别与运镜）、`audio_narration`（口播/台词/音效）及出镜资产 `bound_asset_tags` 设计扎实；用户审校矫正分镜后再专门生成最终即梦提示词（`keyframe_prompt` 与 `video_prompt` 可留空字符串）。"
      : "2. 为每个节拍同时设计 `keyframe_prompt`（静态首帧定妆图提示词，方便 Seedream 先出 2K 静态首帧锁定人物/商品/构图）和 `video_prompt`（视频动态动作+运镜描述）。",
    "3. 仅在必要时引用下方可用资产的 `@tag_name`，不要编造不存在的 `@tag_name`。",
    `4. **全中文导演分镜原则**：无论选择什么对白语言，\`title\`、\`hook\`、\`style_dna\` 以及每个 \`beats[]\` 的 \`title\`、\`visual_desc\`、\`camera_move\` **必须 100% 使用简体中文撰写**，严禁把剧情简介或画面动作描述输出成纯英文或外文。`,
    briefLang.isSilent
      ? "5. **无对白约束**：`audio_narration` 仅写中文环境音效、动作声或 BGM 节奏提示，禁止出现任何人物开口台词。"
      : briefLang.isForeign
        ? `5. **外语对白双语对照规范（${briefLang.language}）**：\`audio_narration\` 中音效提示保持中文；所有人物开口台词或旁白必须写成双语对照格式 \`角色名：“地道 ${briefLang.language} 台词”〔译：对应中文含义〕\`（例：\`梅拉蒂：“Stop pushing her!”〔译：别推她！〕\`），方便导演审校台词与口型节奏。`
        : "5. **对白规范**：`audio_narration` 中的台词与音效均使用自然流畅的简体中文。",
    "6. 严格只输出一个合法 JSON 对象，不要附加解释文字，格式如下：",
    `{
  "title": "中文创意标题",
  "hook": "前3秒核心钩子设计说明（中文）",
  "style_dna": "整体视觉画风、光影与色调关键词（中文）",
  "beats": [
    {
      "gid": "G1",
      "seconds": ${beatSeconds},
      "title": "节拍简短标题（中文）",
      "visual_desc": "该镜头核心画面内容、角色动作与情绪节奏描述（中文）",
      "camera_move": "运镜方式（中文，如：快速推进/特写环绕/固定镜头）",
      "audio_narration": "${briefLang.isForeign ? `人物：“地道 ${briefLang.language} 台词”〔译：对应中文〕（或中文音效说明）` : "旁白、台词或卡点音效提示（中文，无则留空字符串）"}",
      ${
        isStoryboardOnly
          ? `"bound_asset_tags": ["@某资产"],\n      "recommended_video_mode": "${category.default_video_mode}"`
          : `"keyframe_prompt": "用于生成本镜首帧静态图的详细提示词（包含构图、主体姿态、光影质感，可带 @tag_name）",\n      "video_prompt": "用于图生视频的连续动作、物理动态与运镜提示词",\n      "bound_asset_tags": ["@某资产"],\n      "recommended_video_mode": "${category.default_video_mode}"`
      }
    }
  ]
}`,
  ].join("\n\n");

  const userPrompt = [
    `【创作大类】${category.name}`,
    briefLang.isSilent
      ? "【目标对白/配音语言】无对白（纯视觉与环境音效/BGM叙事，禁止编排人物开口对话台词；分镜描述全中文）"
      : briefLang.isForeign
        ? `【目标对白/配音语言】${briefLang.language}（全片标题/Hook/画风/画面动作/运镜必须用简体中文；audio_narration 内的人物台词请严格写成「角色：“${briefLang.language}台词”〔译：中文翻译〕」双语对照格式）`
        : "【目标对白/配音语言】中文",
    `【用户手动创意方案】\n${briefText}`,
    `【可用项目资产库】\n${assetListText}`,
    params.extraInstruction ? `【补充要求】\n${params.extraInstruction}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const resp = await invokeSelectedLlm(
    params.providerId,
    systemPrompt,
    [{ role: "user", content: userPrompt }],
    getRepoRoot(),
    (delta, totalChars) => {
      sseHub.broadcast("llm:stream", {
        ep_uid: params.epUid,
        job_id: params.jobId,
        stage: `正在编译【${category.short_name}】创意节拍`,
        delta,
        totalChars,
      });
    },
  );

  const parsed = extractJsonObject(resp.text);
  const rawBeats = Array.isArray(parsed.beats) ? (parsed.beats as Array<Record<string, unknown>>) : [];
  if (rawBeats.length === 0) {
    throw new Error("大模型未能拆解出任何创意节拍（beats 为空）");
  }

  const blueprint: CreativeBlueprint = {
    category_id: category.id,
    source_type: "MANUAL_BRIEF",
    title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : ep.title || ep.episode_id,
    hook: typeof parsed.hook === "string" ? parsed.hook.trim() : "",
    style_dna: typeof parsed.style_dna === "string" ? parsed.style_dna.trim() : "",
    dialogue_language: briefLang.language,
    target_total_seconds: targetTotalSec,
    brief_text: briefText,
    beats: rawBeats.map((rb, idx) => ({
      gid: `G${idx + 1}`,
      seconds:
        beatSeconds >= 25
          ? Math.max(25, Math.min(30, Math.round(Number(rb.seconds) || beatSeconds)))
          : Math.max(15, Math.min(30, Math.round(Number(rb.seconds) || beatSeconds))),
      title: String(rb.title || `镜头 ${idx + 1}`),
      visual_desc: String(rb.visual_desc || ""),
      camera_move: String(rb.camera_move || "缓推"),
      audio_narration: String(rb.audio_narration || ""),
      keyframe_prompt: isStoryboardOnly ? "" : String(rb.keyframe_prompt || rb.visual_desc || ""),
      video_prompt: isStoryboardOnly ? "" : String(rb.video_prompt || rb.visual_desc || ""),
      bound_asset_tags: Array.isArray(rb.bound_asset_tags) ? rb.bound_asset_tags.map(String) : [],
      recommended_video_mode:
        rb.recommended_video_mode === "first_frame" ||
        rb.recommended_video_mode === "first_last_frame" ||
        rb.recommended_video_mode === "multimodal_ref"
          ? rb.recommended_video_mode
          : category.default_video_mode,
    })),
  };

  const saved = saveBlueprintAndGroups(db, params.epUid, blueprint, {
    storyboardOnly: isStoryboardOnly,
  });
  return {
    usedProviderId: resp.usedProviderId,
    blueprint: saved.blueprint,
    groups: saved.groups,
  };
}

// ============================================================================
// Phase 2 & 3: Creative Templates, Script Extension Ideation, Asset Swap Clone
// ============================================================================

export function listCreativeTemplates(db: StudioDb, categoryId?: string): CreativeTemplateRow[] {
  if (categoryId && categoryId.trim()) {
    return db
      .prepare("SELECT * FROM creative_templates WHERE category_id = ? ORDER BY updated_at DESC, created_at DESC")
      .all(categoryId.trim()) as CreativeTemplateRow[];
  }
  return db
    .prepare("SELECT * FROM creative_templates ORDER BY updated_at DESC, created_at DESC")
    .all() as CreativeTemplateRow[];
}

export function saveCreativeTemplateFromEpisode(
  db: StudioDb,
  epUid: string,
  input: { name: string; description?: string; tags?: string[] },
): CreativeTemplateRow {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  if (!ep.blueprint_json) throw new Error("当前创意单尚无蓝图，请先反推或生成节拍后再存为模板");

  const rawBp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
  if (!rawBp.beats || rawBp.beats.length === 0) {
    throw new Error("当前蓝图缺少节拍 beats，无法存为模板");
  }

  // Auto-extract replaceable slots when template doesn't already declare them
  const extractedSlots: Array<{ slot: string; role: string; default_tag?: string }> = [];
  const seenDefaultTags = new Set<string>();
  const existingSlots = Array.isArray(rawBp.replaceable_slots) ? rawBp.replaceable_slots : [];
  for (const s of existingSlots) {
    if (!s || (!s.slot && !s.default_tag)) continue;
    const defTag = (s.default_tag || "").replace(/^@/, "").trim();
    if (defTag) seenDefaultTags.add(defTag);
    extractedSlots.push({
      slot: (s.slot || defTag || "角色槽位").trim(),
      role: (s.role || s.slot || "可替换资产").trim(),
      default_tag: defTag || undefined,
    });
  }
  const rolePrefixMap: Record<string, string> = {
    character: "角色",
    scene: "场景",
    product: "商品",
    prop: "道具",
  };
  for (const rc of rawBp.role_casting || []) {
    if (!rc?.role_name) continue;
    const defTag = (rc.asset_tag || "").replace(/^@/, "").trim();
    if (defTag && seenDefaultTags.has(defTag)) continue;
    if (defTag) seenDefaultTags.add(defTag);
    const prefix = rolePrefixMap[rc.role_type] || "角色";
    extractedSlots.push({
      slot: `${prefix}:${rc.role_name}`.trim(),
      role: (rc.role_desc || rc.role_name).trim(),
      default_tag: defTag || undefined,
    });
  }
  for (const beat of rawBp.beats || []) {
    const tags = new Set<string>(
      (beat.bound_asset_tags || []).map((t) => String(t || "").replace(/^@/, "").trim()).filter(Boolean),
    );
    const textBlob = `${beat.visual_desc || ""}\n${beat.keyframe_prompt || ""}\n${beat.audio_narration || ""}`;
    for (const m of textBlob.matchAll(/@([^\s@，。,.;；:："'()（）【】[\]]{1,32})/g)) {
      if (m[1]) tags.add(m[1].trim());
    }
    for (const tag of tags) {
      if (seenDefaultTags.has(tag)) continue;
      seenDefaultTags.add(tag);
      extractedSlots.push({
        slot: `资产:${tag}`,
        role: `原模板引用资产 @${tag}`,
        default_tag: tag,
      });
    }
  }

  // Strip local episode-specific video analysis file paths & proposals from reusable template
  const templateBp: CreativeBlueprint = {
    category_id: rawBp.category_id || ep.category_id || "drama_promo",
    source_type: rawBp.source_type || "MANUAL_BRIEF",
    title: input.name.trim() || rawBp.title || ep.title || ep.episode_id,
    hook: rawBp.hook || "",
    style_dna: rawBp.style_dna || "",
    dialogue_language: rawBp.dialogue_language,
    target_total_seconds: rawBp.target_total_seconds,
    replaceable_slots: extractedSlots,
    role_casting: (rawBp.role_casting || []).map((rc) => ({
      ...rc,
      asset_uid: null,
    })),
    beats: rawBp.beats,
  };

  const templateUid = `TPL_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const name = input.name.trim() || `${ep.title || ep.episode_id} 模板`;
  const desc = (input.description || rawBp.hook || "").trim();
  const tagsJson = JSON.stringify(input.tags || []);

  db.prepare(
    `INSERT INTO creative_templates (
       template_uid, category_id, name, description, source_video_path, blueprint_json, tags_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    templateUid,
    templateBp.category_id,
    name,
    desc,
    ep.source_video_path || null,
    JSON.stringify(templateBp),
    tagsJson,
  );

  const saved = db
    .prepare("SELECT * FROM creative_templates WHERE template_uid = ?")
    .get(templateUid) as CreativeTemplateRow;
  sseHub.broadcast("templates:updated", { template_uid: templateUid });
  return saved;
}

export function deleteCreativeTemplate(db: StudioDb, templateUid: string): { ok: true; template_uid: string } {
  const existing = db.prepare("SELECT 1 FROM creative_templates WHERE template_uid = ?").get(templateUid);
  if (!existing) throw new Error(`未找到模板 ${templateUid}`);
  db.prepare("DELETE FROM creative_templates WHERE template_uid = ?").run(templateUid);
  sseHub.broadcast("templates:updated", { template_uid: templateUid, deleted: true });
  return { ok: true, template_uid: templateUid };
}

export function applyTemplateToEpisode(
  db: StudioDb,
  epUid: string,
  templateUid: string,
  slotMapping?: Record<string, string>,
): { blueprint: CreativeBlueprint; groups: DrawGroupRow[] } {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const tpl = db
    .prepare("SELECT * FROM creative_templates WHERE template_uid = ?")
    .get(templateUid) as CreativeTemplateRow | undefined;
  if (!tpl) throw new Error(`未找到模板 ${templateUid}`);

  const tplBp = JSON.parse(tpl.blueprint_json) as CreativeBlueprint;
  const slotPairs: Array<{ slot: string; defaultTag?: string; targetTag: string }> = [];
  for (const [slotName, targetAssetUid] of Object.entries(slotMapping || {})) {
    if (!targetAssetUid) continue;
    const asset = db.prepare("SELECT tag_name FROM assets WHERE asset_uid = ?").get(targetAssetUid) as
      | { tag_name: string }
      | undefined;
    if (!asset) continue;
    const meta = tplBp.replaceable_slots?.find((s) => s.slot === slotName);
    slotPairs.push({ slot: slotName, defaultTag: meta?.default_tag, targetTag: asset.tag_name });
  }

  const replaceText = (txt: string): string => {
    let out = txt;
    for (const pair of slotPairs) {
      if (pair.defaultTag && pair.defaultTag.trim()) out = out.split(pair.defaultTag).join(pair.targetTag);
      out = out.split(`[${pair.slot}]`).join(pair.targetTag);
      out = out.split(`{${pair.slot}}`).join(pair.targetTag);
    }
    return out;
  };

  const targetTags = [...new Set(slotPairs.map((p) => p.targetTag))];
  const nextBp: CreativeBlueprint = {
    ...tplBp,
    category_id: ep.category_id || tplBp.category_id,
    source_type: ep.source_type === "DRAMA_EPISODE" ? "MANUAL_BRIEF" : ep.source_type,
    title: ep.title || tplBp.title,
    beats: (tplBp.beats || []).map((b) => ({
      ...b,
      visual_desc: replaceText(b.visual_desc),
      keyframe_prompt: replaceText(b.keyframe_prompt),
      video_prompt: replaceText(b.video_prompt),
      bound_asset_tags: targetTags.length > 0 ? targetTags.slice(0, 5) : b.bound_asset_tags,
    })),
  };

  db.prepare("UPDATE episodes SET template_id = ? WHERE ep_uid = ?").run(templateUid, epUid);
  return saveBlueprintAndGroups(db, epUid, nextBp);
}

export async function ideateFromScript(
  db: StudioDb,
  params: {
    epUid: string;
    scriptText?: string;
    selectedEpisodeNums?: number[];
    comboStrategy?: string;
    categoryId?: string;
    selectedAssetUids?: string[];
    dialogueLanguage?: string;
    count?: number;
    focusDirection?: string;
    replaceExisting?: boolean;
    dryRun?: boolean;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  proposals: ScriptCreativeProposal[];
  addedProposals: ScriptCreativeProposal[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const selectedEpNums = Array.isArray(params.selectedEpisodeNums)
    ? [...new Set(params.selectedEpisodeNums.map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b)
    : [];

  let scriptText = "";
  if (selectedEpNums.length > 0) {
    scriptText = buildSelectedEpisodesPromptText(db, proj.project_code, selectedEpNums, 12000).trim();
  }
  if (!scriptText) {
    scriptText = (params.scriptText || "").trim();
  }
  if (!scriptText) throw new Error("请先选择要创意延申的分集或导入剧本剧情内容");

  const category = getCreativeCategory(params.categoryId || ep.category_id || proj.default_category);
  const projectDir = getProjectDir(proj);
  const epDir = ensureEpisodeDirs(projectDir, ep.episode_id);
  const scriptPath = resolveEpisodeFile(epDir, ep.episode_id, "script");
  fs.writeFileSync(scriptPath, scriptText, "utf-8");

  const allReadyAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const selectedSet = new Set((params.selectedAssetUids || []).filter(Boolean));
  const usableAssets = selectedSet.size > 0 ? allReadyAssets.filter((a) => selectedSet.has(a.asset_uid)) : allReadyAssets;
  const assetListText =
    usableAssets
      .filter((a) => a.category !== "video_frame")
      .map((a) => `- ${a.tag_name} (${a.category})`)
      .join("\n") || "（暂无预置资产）";

  const ideateLang = params.dialogueLanguage?.trim()
    ? resolveDialogueLanguage(params.dialogueLanguage)
    : null;
  const proposalCount = Math.max(2, Math.min(6, Math.round(Number(params.count) || 4)));
  const systemPrompt = [
    "你是顶尖 AI 创意短视频策划总监。",
    category.planner_system_addon,
    `你的任务：不要逐字照搬长剧本，而是基于用户选定的【剧本分集剧情/组合】，发散策划出 ${proposalCount} 个高传播力、低 AI 制作出错率的创意短视频提案。`,
    "提案请尽可能覆盖以下差异化切入角度（可按方案数量精选并拉开张力差异）：",
    "1. angle: 'highlight_visual' (高能名场面视觉放大：挑最炸裂的 1 个戏剧冲突点做成强视觉短片)",
    "2. angle: 'hook_promo' (悬念前贴/投流钩子：前 3 秒极端困境或反差，结尾留强悬念)",
    "3. angle: 'character_spinoff' (角色反差番外脑洞：复用人物设定的跨时空/脑洞衍生小剧场)",
    "4. angle: 'silent_concept' (无口型视觉概念片：纯画面动作+旁白/BGM，完全规避正面说话对口型穿帮，严禁画面烧录字幕)",
    "成片总时长（target_seconds）控制在 25~60 秒之间（默认推荐 30 秒对应 1 个完整 25~30 秒生成组，或 50~60 秒对应 2 个 25~30 秒生成组）。**每个 outline_beats 视频生成组时长必须 >= 25 秒（25~30 秒）**，严禁拆成 5~15 秒碎片段。",
    ideateLang?.isForeign
      ? `**语言规范（核心）**：所有提案的 \`title\`、\`hook\`、\`pitch\`、\`why_it_works\`、\`outline_beats[].title\` 与 \`outline_beats[].desc\` **必须 100% 使用简体中文撰写**，绝对不要把创意标题或剧情描述写成纯英文或外文！若文中提及角色标志性台词，必须按双语形式 \`“${ideateLang.language} 原句”〔译：中文〕\` 标注（如：\`“Stop pushing her!”〔译：别推她！〕\`）。`
      : "**语言规范**：所有提案字段全部使用简体中文撰写。",
    "严格只输出一个 JSON 对象：",
    `{
  "proposals": [
    {
      "id": "P1",
      "angle": "highlight_visual",
      "angle_label": "高能名场面提纯",
      "title": "创意提案标题（中文）",
      "hook": "前3秒吸睛设计（中文）",
      "target_seconds": 30,
      "pitch": "完整创意故事线与反转说明（中文，台词可附双语）",
      "why_it_works": "为何适合AI制作且容错率高（中文）",
      "suggested_assets": ["@某资产"],
      "outline_beats": [
        { "title": "节拍1（中文）", "seconds": 30, "desc": "画面概述（中文）" }
      ]
    }
  ]
}`,
  ].join("\n\n");

  let existingBp: Partial<CreativeBlueprint> | null = null;
  if (ep.blueprint_json) {
    try {
      existingBp = JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>;
    } catch {
      existingBp = null;
    }
  }
  const existingProposals: ScriptCreativeProposal[] = Array.isArray(existingBp?.proposals)
    ? existingBp!.proposals!
    : [];

  const userPrompt = [
    `【目标创作大类】${category.name}`,
    ideateLang
      ? ideateLang.isSilent
        ? "【目标对白/配音语言】无对白（优先设计无人物开口口型的纯视觉/环境音效方案；全提案用简体中文）"
        : ideateLang.isForeign
          ? `【目标对白/配音语言】${ideateLang.language}（重要：提案标题/Hook/剧情/节拍大纲必须全部使用简体中文，仅示例台词用「“地道 ${ideateLang.language}”〔译：中文〕」双语标注）`
          : `【目标对白/配音语言】${ideateLang.language}`
      : "",
    selectedEpNums.length > 0 ? `【选定分集范围】第 ${selectedEpNums.join("、")} 集` : "",
    params.comboStrategy?.trim() ? `【选集组合策略】${params.comboStrategy.trim()}` : "",
    params.focusDirection?.trim() ? `【本批重点发散方向】${params.focusDirection.trim()}` : "",
    !params.replaceExisting && existingProposals.length > 0
      ? `【已生成并保留的历史提案（本次请发散全新切入角度与标题，避免与以下创意雷同）】\n${existingProposals
          .slice(0, 12)
          .map((p, i) => `${i + 1}. ${p.title}（${p.angle_label}）`)
          .join("\n")}`
      : "",
    `【可用资产标签】\n${assetListText}`,
    `【选定剧本剧情内容】\n${scriptText.slice(0, 12000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let usedProviderId = "dry-run";
  let rawList: Array<Record<string, unknown>> = [];

  if (params.dryRun) {
    const batchNum = Math.floor(existingProposals.length / 4) + 1;
    const epTag = selectedEpNums.length > 0 ? `第${selectedEpNums.join(",")}集` : "手动剧本";
    rawList = [
      {
        angle: "highlight_visual",
        angle_label: "高能名场面提纯",
        title: `高能名场面第${batchNum}批（${epTag}）`,
        hook: "前三秒冲突拉满",
        target_seconds: 30,
        pitch: "围绕高能反转片段构建强冲击短视频。",
        why_it_works: "冲突集中",
        outline_beats: [{ title: "高能爆发", seconds: 30, desc: "正面冲突与身份反转" }],
      },
      {
        angle: "hook_promo",
        angle_label: "悬念前贴与投流钩子",
        title: `悬念钩子第${batchNum}批（${epTag}）`,
        hook: "危机逼近，结尾留悬念",
        target_seconds: 30,
        pitch: "前 3 秒极致压迫感，留尾勾引点击。",
        why_it_works: "投流转化高",
        outline_beats: [{ title: "危机定格", seconds: 30, desc: "极端困境与悬念黑屏" }],
      },
      {
        angle: "character_spinoff",
        angle_label: "角色反差番外脑洞",
        title: `反差番外第${batchNum}批（${epTag}）`,
        hook: "主配角反差同框",
        target_seconds: 30,
        pitch: "复用已有角色资产做轻幽默脑洞衍生。",
        why_it_works: "人设反差强",
        outline_beats: [{ title: "脑洞展开", seconds: 30, desc: "反差对话与收尾反转" }],
      },
      {
        angle: "silent_concept",
        angle_label: "无口型视觉概念片",
        title: `视觉概念第${batchNum}批（${epTag}）`,
        hook: "无对白强视觉蒙太奇",
        target_seconds: 25,
        pitch: "靠道具与眼神剪辑叙事。",
        why_it_works: "零口型风险",
        outline_beats: [{ title: "视觉蒙太奇", seconds: 25, desc: "快切道具与空间站位" }],
      },
    ];
  } else {
    const resp = await invokeSelectedLlm(
      params.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          ep_uid: params.epUid,
          job_id: params.jobId,
          stage: "正在基于剧本发散创意提案",
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;
    const parsed = extractJsonObject(resp.text);
    rawList = Array.isArray(parsed.proposals) ? (parsed.proposals as Array<Record<string, unknown>>) : [];
    if (rawList.length === 0) throw new Error("大模型未生成任何创意提案 proposals");
  }

  const batchStamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();
  const proposalLang = ideateLang?.language || existingBp?.dialogue_language || "中文";

  const newProposals: ScriptCreativeProposal[] = rawList.map((rp, idx) => ({
    id: `P_${batchStamp}_${idx + 1}`,
    angle: String(rp.angle || "highlight_visual"),
    angle_label: String(rp.angle_label || "创意衍生"),
    title: String(rp.title || `创意提案 ${idx + 1}`),
    hook: String(rp.hook || ""),
    target_seconds: Math.max(25, Math.min(90, Math.round(Number(rp.target_seconds) || 30))),
    pitch: String(rp.pitch || ""),
    why_it_works: String(rp.why_it_works || ""),
    suggested_assets: Array.isArray(rp.suggested_assets) ? rp.suggested_assets.map(String) : [],
    outline_beats: Array.isArray(rp.outline_beats)
      ? (rp.outline_beats as Array<Record<string, unknown>>).map((ob, oi) => ({
          title: String(ob.title || `节拍${oi + 1}`),
          seconds: Math.max(25, Math.min(30, Math.round(Number(ob.seconds) || 25))),
          desc: String(ob.desc || ""),
        }))
      : [],
    created_at: createdAt,
    source_episodes: selectedEpNums.length > 0 ? selectedEpNums : undefined,
    dialogue_language: proposalLang,
    source_mode: "script",
  }));

  let bp: CreativeBlueprint = {
    category_id: category.id,
    source_type: "SCRIPT_EXTEND",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
    ...(existingBp || {}),
  };
  const seenIds = new Set<string>(newProposals.map((p) => p.id));
  const normalizedExisting = existingProposals.map((epItem, ei) => {
    const candidateId = epItem.id && !seenIds.has(epItem.id) ? epItem.id : `P_legacy_${ei + 1}_${batchStamp}`;
    seenIds.add(candidateId);
    return candidateId === epItem.id ? epItem : { ...epItem, id: candidateId };
  });
  const mergedProposals = params.replaceExisting ? newProposals : [...newProposals, ...normalizedExisting];

  bp.source_type = "SCRIPT_EXTEND";
  bp.category_id = category.id;
  if (params.dialogueLanguage?.trim()) {
    bp.dialogue_language = resolveDialogueLanguage(params.dialogueLanguage).language;
  } else if (!bp.dialogue_language) {
    bp.dialogue_language = "中文";
  }
  bp.script_source_text = scriptText;
  bp.proposals = mergedProposals;
  if (selectedEpNums.length > 0) bp.selected_episode_nums = selectedEpNums;
  if (params.comboStrategy?.trim()) bp.combo_strategy = params.comboStrategy.trim();

  db.prepare(
    `UPDATE episodes SET
       category_id = ?,
       source_type = 'SCRIPT_EXTEND',
       blueprint_json = ?,
       script_md5 = ?,
       script_word_count = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE ep_uid = ?`,
  ).run(category.id, JSON.stringify(bp), computeStringMd5(scriptText), scriptText.length, ep.ep_uid);

  sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: ep.ep_uid });
  return { usedProviderId, proposals: mergedProposals, addedProposals: newProposals };
}

function updateEpisodeProposalsList(
  db: StudioDb,
  epUid: string,
  mutator: (prev: ScriptCreativeProposal[]) => ScriptCreativeProposal[],
): { prevCount: number; nextProposals: ScriptCreativeProposal[] } {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || "drama_promo",
    source_type: (ep.source_type === "DRAMA_EPISODE" ? "SCRIPT_EXTEND" : ep.source_type) || "SCRIPT_EXTEND",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep fallback
    }
  }
  const prevList = Array.isArray(bp.proposals) ? bp.proposals : [];
  const nextList = mutator(prevList);
  bp.proposals = nextList;

  db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
    JSON.stringify(bp),
    ep.ep_uid,
  );
  sseHub.broadcast("episodes:updated", { project_code: ep.project_code, ep_uid: ep.ep_uid });
  return { prevCount: prevList.length, nextProposals: nextList };
}

export function deleteScriptProposal(
  db: StudioDb,
  epUid: string,
  proposalId: string,
): { ok: true; deleted: boolean; proposals: ScriptCreativeProposal[] } {
  const { prevCount, nextProposals } = updateEpisodeProposalsList(db, epUid, (prev) =>
    prev.filter((p) => p.id !== proposalId),
  );
  return { ok: true, deleted: nextProposals.length < prevCount, proposals: nextProposals };
}

export function clearScriptProposals(
  db: StudioDb,
  epUid: string,
): { ok: true; clearedCount: number; proposals: ScriptCreativeProposal[] } {
  const { prevCount, nextProposals } = updateEpisodeProposalsList(db, epUid, () => []);
  return { ok: true, clearedCount: prevCount, proposals: nextProposals };
}

export async function expandProposalToBlueprint(
  db: StudioDb,
  params: {
    epUid: string;
    proposalId: string;
    createNewCreative?: boolean;
    targetTotalSeconds?: number;
    defaultBeatSeconds?: number;
    selectedAssetUids?: string[];
    storyboardOnly?: boolean;
    dialogueLanguage?: string;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  targetEpUid: string;
  usedProviderId: string;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const sourceEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!sourceEp) throw new Error(`未找到创意单 ${params.epUid}`);
  if (!sourceEp.blueprint_json) throw new Error("当前创意单尚无剧本提案记录");

  const sourceBp = JSON.parse(sourceEp.blueprint_json) as CreativeBlueprint;
  const proposal = sourceBp.proposals?.find((p) => p.id === params.proposalId);
  if (!proposal) throw new Error(`未找到提案 ${params.proposalId}`);

  let targetEp = sourceEp;
  if (params.createNewCreative) {
    targetEp = createCreativeItem(db, sourceEp.project_code, {
      title: proposal.title,
      category_id: sourceEp.category_id,
      source_type: "SCRIPT_EXTEND",
      brief_text: `${proposal.hook}\n\n${proposal.pitch}`,
    });
  }

  const outlineStr = proposal.outline_beats
    .map((ob, idx) => `${idx + 1}. [${ob.seconds}s] ${ob.title}: ${ob.desc}`)
    .join("\n");
  const combinedBrief = [
    `【衍生方向】${proposal.angle_label}：${proposal.title}`,
    `【前3秒Hook】${proposal.hook}`,
    `【故事与创意方案】${proposal.pitch}`,
    outlineStr ? `【参考节拍骨架】\n${outlineStr}` : "",
    sourceBp.selected_episode_nums?.length ? `【来源分集】第 ${sourceBp.selected_episode_nums.join("、")} 集` : "",
    sourceBp.script_source_text ? `【原剧本参考上下文】\n${sourceBp.script_source_text.slice(0, 5000)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  let sourceDialogueLang: string | undefined;
  try {
    sourceDialogueLang = sourceEp.blueprint_json
      ? (JSON.parse(sourceEp.blueprint_json) as Partial<CreativeBlueprint>).dialogue_language
      : undefined;
  } catch {
    sourceDialogueLang = undefined;
  }
  const compiled = await compileManualCreativeBrief(db, {
    epUid: targetEp.ep_uid,
    briefText: combinedBrief,
    categoryId: sourceEp.category_id,
    targetTotalSeconds: params.targetTotalSeconds || proposal.target_seconds || 30,
    defaultBeatSeconds: params.defaultBeatSeconds || 25,
    selectedAssetUids: params.selectedAssetUids,
    storyboardOnly: params.storyboardOnly,
    dialogueLanguage: params.dialogueLanguage || sourceDialogueLang,
    providerId: params.providerId,
    extraInstruction: proposal.angle === "silent_concept" ? "优先设计无人物正脸口型说话的纯视觉/旁白镜头。" : undefined,
    jobId: params.jobId,
  });

  // Preserve source_type (SCRIPT_EXTEND vs MANUAL_BRIEF) & metadata cleanly
  const preservedSourceType: CreativeSourceType =
    sourceEp.source_type === "MANUAL_BRIEF" || sourceBp.source_type === "MANUAL_BRIEF"
      ? "MANUAL_BRIEF"
      : "SCRIPT_EXTEND";
  const mergedBp: CreativeBlueprint = {
    ...compiled.blueprint,
    source_type: preservedSourceType,
    script_source_text: sourceBp.script_source_text,
    selected_episode_nums: sourceBp.selected_episode_nums,
    combo_strategy: sourceBp.combo_strategy,
    proposals: params.createNewCreative ? [proposal] : sourceBp.proposals,
  };
  db.prepare(
    "UPDATE episodes SET source_type = ?, blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
  ).run(preservedSourceType, JSON.stringify(mergedBp), targetEp.ep_uid);

  return {
    targetEpUid: targetEp.ep_uid,
    usedProviderId: compiled.usedProviderId,
    blueprint: mergedBp,
    groups: compiled.groups,
  };
}

export async function ideateFromManualBrief(
  db: StudioDb,
  params: {
    epUid: string;
    briefText: string;
    categoryId?: string;
    targetTotalSeconds?: number;
    count?: number;
    dialogueLanguage?: string;
    selectedAssetUids?: string[];
    extraInstruction?: string;
    replaceExisting?: boolean;
    dryRun?: boolean;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  proposals: ScriptCreativeProposal[];
  addedProposals: ScriptCreativeProposal[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const briefText = (params.briefText || "").trim();
  if (!briefText) throw new Error("请先输入手动创意描述或灵感卖点");

  const category = getCreativeCategory(params.categoryId || ep.category_id || proj.default_category);
  const proposalCount = Math.max(2, Math.min(6, Math.round(Number(params.count) || 3)));
  const targetSec = Math.max(25, Math.min(90, Math.round(Number(params.targetTotalSeconds) || 30)));
  const langInfo = resolveDialogueLanguage(params.dialogueLanguage);

  const allReadyAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const selectedSet = new Set((params.selectedAssetUids || []).filter(Boolean));
  const usableAssets = selectedSet.size > 0 ? allReadyAssets.filter((a) => selectedSet.has(a.asset_uid)) : allReadyAssets;
  const assetListText =
    usableAssets
      .filter((a) => a.category !== "video_frame")
      .map((a) => `- ${a.tag_name} (${a.category})`)
      .join("\n") || "（暂无预置资产）";

  let existingBp: Partial<CreativeBlueprint> | null = null;
  if (ep.blueprint_json) {
    try {
      existingBp = JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>;
    } catch {
      existingBp = null;
    }
  }
  const existingProposals: ScriptCreativeProposal[] = Array.isArray(existingBp?.proposals)
    ? existingBp!.proposals!
    : [];

  const systemPrompt = [
    "你是顶级 AI 创意短视频导演与爆款提案大师。",
    category.planner_system_addon,
    `你的任务：围绕用户提供的手动创意核心点子，发散构思 ${proposalCount} 套截然不同、各自可直接开拍的差异化短视频方案。`,
    "请为不同方案拉开清晰区别（如：方案A 极致爽感冲突版 / 方案B 悬念钩子倒叙版 / 方案C 视觉奇观/情绪反差或无口型纯画面版 / 方案D 高转化卖点强反转版）。",
    `成片目标时长约 ${targetSec} 秒，每个 outline_beats 视频生成组时长必须控制在 25~30 秒（严禁拆成 5~15 秒碎片段），并且画面严禁出现后期压制屏幕字幕或文字。`,
    langInfo.isForeign
      ? `**语言规范**：所有字段标题、Hook、剧情介绍与节拍描述必须 100% 用简体中文撰写；若含人物台词请写成双语形式 “${langInfo.language} 原句”〔译：中文〕。`
      : "**语言规范**：所有提案字段均使用简体中文撰写。",
    "严格只输出一个 JSON 对象：",
    `{
  "proposals": [
    {
      "id": "PM1",
      "angle": "manual_conflict",
      "angle_label": "高能冲突版",
      "title": "创意方案标题（中文）",
      "hook": "前3秒吸睛设计（中文）",
      "target_seconds": ${targetSec},
      "pitch": "完整故事线与情绪反转设计（中文）",
      "why_it_works": "核心传播点与 AI 低出错原因",
      "suggested_assets": ["@某资产"],
      "outline_beats": [
        { "title": "节拍1", "seconds": ${Math.min(30, targetSec)}, "desc": "画面概述" }
      ]
    }
  ]
}`,
  ].join("\n\n");

  const userPrompt = [
    `【创作大类】${category.name}`,
    `【对白语言偏好】${langInfo.language}`,
    `【用户核心创意描述】\n${briefText}`,
    params.extraInstruction?.trim() ? `【导演补充风格/禁忌】\n${params.extraInstruction.trim()}` : "",
    !params.replaceExisting && existingProposals.length > 0
      ? `【历史方案（本次请换全新角度与切入点）】\n${existingProposals
          .slice(0, 10)
          .map((p, i) => `${i + 1}. ${p.title}（${p.angle_label}）`)
          .join("\n")}`
      : "",
    `【可用项目资产】\n${assetListText}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  let usedProviderId = "dry-run";
  let rawList: Array<Record<string, unknown>> = [];
  if (params.dryRun) {
    rawList = Array.from({ length: proposalCount }, (_, idx) => ({
      angle: ["highlight_visual", "hook_promo", "character_spinoff", "silent_concept"][idx % 4],
      angle_label: ["冲突强化版", "悬念倒叙版", "情绪反转版", "无口型视觉版"][idx % 4],
      title: `手动发散方案 ${idx + 1}`,
      hook: `前3秒变体钩子 ${idx + 1}`,
      target_seconds: targetSec,
      pitch: briefText.slice(0, 120),
      why_it_works: "贴合短剧/投流快节奏",
      suggested_assets: usableAssets.slice(0, 2).map((a) => a.tag_name),
      outline_beats: [{ title: `核心节拍`, seconds: Math.min(30, Math.max(25, targetSec)), desc: briefText.slice(0, 80) }],
    }));
  } else {
    const resp = await invokeSelectedLlm(
      params.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          ep_uid: params.epUid,
          job_id: params.jobId,
          stage: `正在从手动灵感发散 ${proposalCount} 套创意方案`,
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;
    const parsed = extractJsonObject(resp.text);
    rawList = Array.isArray(parsed.proposals) ? (parsed.proposals as Array<Record<string, unknown>>) : [];
    if (rawList.length === 0) throw new Error("大模型未返回任何创意方案 proposals");
  }

  const batchStamp = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();
  const newProposals: ScriptCreativeProposal[] = rawList.map((rp, idx) => ({
    id: `PM_${batchStamp}_${idx + 1}`,
    angle: String(rp.angle || "manual_variant"),
    angle_label: String(rp.angle_label || `创意方向 ${idx + 1}`),
    title: String(rp.title || `手动创意方案 ${idx + 1}`),
    hook: String(rp.hook || ""),
    target_seconds: Math.max(25, Math.min(90, Math.round(Number(rp.target_seconds) || targetSec))),
    pitch: String(rp.pitch || ""),
    why_it_works: String(rp.why_it_works || ""),
    suggested_assets: Array.isArray(rp.suggested_assets) ? rp.suggested_assets.map(String) : [],
    outline_beats: Array.isArray(rp.outline_beats)
      ? (rp.outline_beats as Array<Record<string, unknown>>).map((ob, oi) => ({
          title: String(ob.title || `节拍${oi + 1}`),
          seconds: Math.max(25, Math.min(30, Math.round(Number(ob.seconds) || 25))),
          desc: String(ob.desc || ""),
        }))
      : [],
    created_at: createdAt,
    dialogue_language: langInfo.language,
    source_mode: "manual",
  }));

  const mergedProposals = params.replaceExisting ? newProposals : [...newProposals, ...existingProposals];
  const bp: CreativeBlueprint = {
    category_id: category.id,
    source_type: "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
    ...(existingBp || {}),
    dialogue_language: langInfo.language,
    brief_text: briefText,
    proposals: mergedProposals,
  };
  bp.source_type = "MANUAL_BRIEF";

  db.prepare(
    `UPDATE episodes SET
       category_id = ?,
       source_type = 'MANUAL_BRIEF',
       blueprint_json = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE ep_uid = ?`,
  ).run(category.id, JSON.stringify(bp), ep.ep_uid);

  sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: ep.ep_uid });
  return { usedProviderId, proposals: mergedProposals, addedProposals: newProposals };
}

export async function batchExpandProposals(
  db: StudioDb,
  params: {
    epUid: string;
    proposalIds: string[];
    targetTotalSeconds?: number;
    defaultBeatSeconds?: number;
    selectedAssetUids?: string[];
    storyboardOnly?: boolean;
    dialogueLanguage?: string;
    providerId?: string;
    jobId?: string;
  },
): Promise<{
  createdEpisodes: EpisodeRow[];
  failed: Array<{ proposalId: string; error: string }>;
}> {
  const uniqueIds = [...new Set((params.proposalIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    throw new Error("请先勾选至少 1 套创意方案");
  }
  const createdEpisodes: EpisodeRow[] = [];
  const failed: Array<{ proposalId: string; error: string }> = [];

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const pid = uniqueIds[i];
    if (params.jobId) {
      updateTrackedJobProgress(db, params.jobId, {
        progressPct: Math.round((i / uniqueIds.length) * 90),
        stageDetail: `正在批量展开创意单 (${i + 1}/${uniqueIds.length})...`,
      });
    }
    try {
      const expanded = await expandProposalToBlueprint(db, {
        epUid: params.epUid,
        proposalId: pid,
        createNewCreative: true,
        targetTotalSeconds: params.targetTotalSeconds,
        defaultBeatSeconds: params.defaultBeatSeconds,
        selectedAssetUids: params.selectedAssetUids,
        storyboardOnly: params.storyboardOnly !== false,
        dialogueLanguage: params.dialogueLanguage,
        providerId: params.providerId,
        jobId: params.jobId,
      });
      const created = db
        .prepare("SELECT * FROM episodes WHERE ep_uid = ?")
        .get(expanded.targetEpUid) as EpisodeRow | undefined;
      if (created) createdEpisodes.push(created);
    } catch (e) {
      failed.push({ proposalId: pid, error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (params.jobId) {
    updateTrackedJobProgress(db, params.jobId, {
      progressPct: 100,
      stageDetail: `批量建单完成：成功 ${createdEpisodes.length} 条${failed.length > 0 ? `，失败 ${failed.length} 条` : ""}`,
    });
  }
  const ep = db.prepare("SELECT project_code FROM episodes WHERE ep_uid = ?").get(params.epUid) as
    | { project_code: string }
    | undefined;
  if (ep) {
    sseHub.broadcast("episodes:updated", { project_code: ep.project_code });
  }
  return { createdEpisodes, failed };
}

export function cloneCreativeWithAssetSwap(
  db: StudioDb,
  sourceEpUid: string,
  params: {
    title?: string;
    replacements: Array<{ fromTag: string; toAssetUid: string }>;
    copyKeyframes?: boolean;
  },
): { episode: EpisodeRow; groups: DrawGroupRow[]; replacedCount: number } {
  const srcEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(sourceEpUid) as EpisodeRow | undefined;
  if (!srcEp) throw new Error(`未找到源创意单 ${sourceEpUid}`);

  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(srcEp.project_code) as ProjectRow;
  const resolvedSwaps: Array<{
    fromTag: string;
    oldAssetUid?: string;
    toAsset: AssetRow;
  }> = [];

  for (const rep of params.replacements || []) {
    if (!rep.fromTag || !rep.toAssetUid) continue;
    const normFrom = rep.fromTag.startsWith("@") ? rep.fromTag : `@${rep.fromTag}`;
    const toAsset = db.prepare("SELECT * FROM assets WHERE asset_uid = ?").get(rep.toAssetUid) as AssetRow | undefined;
    if (!toAsset) throw new Error(`目标替换资产 ${rep.toAssetUid} 不存在`);
    const oldAsset = db
      .prepare("SELECT asset_uid FROM assets WHERE project_code = ? AND tag_name = ? LIMIT 1")
      .get(proj.project_code, normFrom) as { asset_uid: string } | undefined;
    resolvedSwaps.push({ fromTag: normFrom, oldAssetUid: oldAsset?.asset_uid, toAsset });
  }

  const swapText = (text: string): string => {
    let out = text;
    for (const s of resolvedSwaps) {
      out = out.split(s.fromTag).join(s.toAsset.tag_name);
    }
    return out;
  };

  let nextBp: CreativeBlueprint | null = null;
  if (srcEp.blueprint_json) {
    try {
      const bp = JSON.parse(srcEp.blueprint_json) as CreativeBlueprint;
      nextBp = {
        ...bp,
        title: params.title?.trim() || `${srcEp.title || srcEp.episode_id}_变体`,
        beats: (bp.beats || []).map((b) => ({
          ...b,
          visual_desc: swapText(b.visual_desc),
          keyframe_prompt: swapText(b.keyframe_prompt),
          video_prompt: swapText(b.video_prompt),
          bound_asset_tags: (b.bound_asset_tags || []).map((t) => {
            const hit = resolvedSwaps.find((s) => s.fromTag === t);
            return hit ? hit.toAsset.tag_name : t;
          }),
        })),
      };
    } catch {
      nextBp = null;
    }
  }

  const newEp = createCreativeItem(db, srcEp.project_code, {
    title: params.title?.trim() || `${srcEp.title || srcEp.episode_id}_变体`,
    category_id: srcEp.category_id,
    source_type: srcEp.source_type === "DRAMA_EPISODE" ? "MANUAL_BRIEF" : (srcEp.source_type as CreativeSourceType),
    source_video_path: srcEp.source_video_path,
    template_id: srcEp.template_id,
    blueprint: nextBp,
  });

  const srcGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(sourceEpUid) as DrawGroupRow[];

  const replacedAssetUids = new Set(resolvedSwaps.map((s) => s.oldAssetUid).filter((x): x is string => Boolean(x)));
  const replacedTags = new Set(resolvedSwaps.map((s) => s.fromTag));
  let replacedCount = 0;

  const copyKf = params.copyKeyframes !== false;
  const insertStmt = db.prepare(
    `INSERT INTO draw_groups (
       group_uid, ep_uid, gid, order_index, seconds, aspect, model, resolution,
       video_mode, keyframe_asset_uid, endframe_asset_uid, source_clip_json,
       bindings_json, shots_json, prompt_text, target_takes, h_group, status, human_locked
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'LOCKED', 1)`,
  );

  const checkFrameImpacted = (frameAssetUid: string | null): boolean => {
    if (!frameAssetUid) return false;
    if (!copyKf) return true;
    if (replacedAssetUids.has(frameAssetUid)) return true;
    const frameRow = db
      .prepare("SELECT parent_asset_uids FROM assets WHERE asset_uid = ?")
      .get(frameAssetUid) as { parent_asset_uids?: string } | undefined;
    if (frameRow?.parent_asset_uids) {
      try {
        const parents = JSON.parse(frameRow.parent_asset_uids) as string[];
        if (parents.some((pid) => replacedAssetUids.has(pid))) return true;
      } catch {
        // ignore
      }
    }
    return false;
  };

  for (const g of srcGroups) {
    let bindings: GroupBinding[] = [];
    try {
      bindings = JSON.parse(g.bindings_json) as GroupBinding[];
    } catch {
      bindings = [];
    }
    let groupImpacted = false;
    const nextBindings = bindings.map((b) => {
      const hit = resolvedSwaps.find((s) => s.fromTag === b.tag);
      if (hit) {
        groupImpacted = true;
        replacedCount += 1;
        return {
          ...b,
          name: hit.toAsset.tag_name.replace(/^@/, ""),
          tag: hit.toAsset.tag_name,
          file: hit.toAsset.rel_path ? path.basename(hit.toAsset.rel_path) : undefined,
          asset_uid: hit.toAsset.asset_uid,
          file_md5: hit.toAsset.file_md5,
          missing: false,
        };
      }
      return b;
    });

    const nextPrompt = swapText(g.prompt_text);
    if (nextPrompt !== g.prompt_text || [...replacedTags].some((t) => g.prompt_text.includes(t))) {
      groupImpacted = true;
    }

    let nextShotsJson = g.shots_json;
    try {
      const parsedShots = JSON.parse(g.shots_json) as ParsedShot[];
      nextShotsJson = JSON.stringify(
        parsedShots.map((sh) => ({
          ...sh,
          position: swapText(sh.position),
          performance: swapText(sh.performance),
          lines: (sh.lines || []).map(swapText),
        })),
      );
    } catch {
      nextShotsJson = swapText(g.shots_json);
    }

    const nextKf = groupImpacted || checkFrameImpacted(g.keyframe_asset_uid) ? null : g.keyframe_asset_uid;
    const nextEf = groupImpacted || checkFrameImpacted(g.endframe_asset_uid) ? null : g.endframe_asset_uid;

    insertStmt.run(
      `${newEp.ep_uid}_${g.gid}`,
      newEp.ep_uid,
      g.gid,
      g.order_index,
      g.seconds,
      g.aspect,
      g.model,
      g.resolution,
      g.video_mode || "multimodal_ref",
      nextKf,
      nextEf,
      g.source_clip_json,
      JSON.stringify(nextBindings),
      nextShotsJson,
      nextPrompt,
      g.target_takes,
      computeStringMd5(`${nextPrompt}||${g.seconds}||${g.video_mode || "multimodal_ref"}`),
    );
  }

  db.prepare(
    "UPDATE episodes SET current_gate = 'STAGE_2_PROMPTS_LOCKED', updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
  ).run(newEp.ep_uid);

  const refreshedEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(newEp.ep_uid) as EpisodeRow;
  const newGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(newEp.ep_uid) as DrawGroupRow[];

  writeEpisodeStateSnapshot(db, newEp.ep_uid);
  sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: newEp.ep_uid });
  return { episode: refreshedEp, groups: newGroups, replacedCount };
}

function extractEndStateSection(promptText: string): string {
  const idx = promptText.indexOf("【结束状态】");
  if (idx === -1) return "";
  return promptText.slice(idx).trim();
}

export function applyRoleCastingToGroups(
  db: StudioDb,
  epUid: string,
  rawCasting: RoleCastingEntry[],
): {
  casting: RoleCastingEntry[];
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
} {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const allGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];
  const validGidSet = new Set(allGroups.map((g) => g.gid));
  const defaultGids = allGroups.map((g) => g.gid);

  const projectAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?)")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const assetByUid = new Map<string, AssetRow>();
  const assetByTag = new Map<string, AssetRow>();
  for (const a of projectAssets) {
    assetByUid.set(a.asset_uid, a);
    const normTag = ensureAtPrefix(a.tag_name);
    if (!assetByTag.has(normTag) || a.status === "READY") {
      assetByTag.set(normTag, a);
    }
    assetByTag.set(normTag.replace(/^@/, ""), a);
  }

  const dedupedByRole = new Map<string, RoleCastingEntry>();
  for (const raw of rawCasting || []) {
    const roleName = (raw.role_name || "").trim();
    if (!roleName) continue;
    const gids = Array.isArray(raw.gids)
      ? [...new Set(raw.gids.map((g) => g.trim()).filter((g) => validGidSet.has(g)))]
      : [];
    const matched =
      (raw.asset_uid ? assetByUid.get(raw.asset_uid) : undefined) ||
      (raw.asset_tag ? assetByTag.get(ensureAtPrefix(raw.asset_tag)) : undefined);
    const matchSource: RoleCastingEntry["match_source"] = matched
      ? raw.match_source === "exact_name" || raw.match_source === "ai_semantic" || raw.match_source === "manual"
        ? raw.match_source
        : "manual"
      : raw.match_source === "text_only"
        ? "text_only"
        : "unmatched";

    const roleDesc = raw.role_desc?.trim() || undefined;
    dedupedByRole.set(roleName, {
      role_name: roleName,
      role_type: normalizeRoleType(raw.role_type, roleName, roleDesc),
      role_desc: roleDesc,
      gids: gids.length > 0 ? gids : defaultGids,
      asset_uid: matched ? matched.asset_uid : null,
      asset_tag: matched ? ensureAtPrefix(matched.tag_name) : null,
      match_source: matchSource,
      match_reason: matched
        ? raw.match_reason?.trim() || undefined
        : matchSource === "text_only"
          ? raw.match_reason?.trim() || "已确认纯文字描述（不绑参考图）"
          : raw.match_reason?.trim() || "待配图：请选择已有图、AI 提词生图或设为纯文字",
      confidence: typeof raw.confidence === "number" ? Math.max(0, Math.min(100, Math.round(raw.confidence))) : undefined,
    });
  }
  const sanitizedCasting = [...dedupedByRole.values()];

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || proj.default_category || "drama_promo",
    source_type: ep.source_type || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep fallback
    }
  }
  bp.role_casting = sanitizedCasting;

  const beatMap = new Map<string, CreativeBeat>();
  for (const b of bp.beats || []) {
    beatMap.set(b.gid, b);
  }

  const updateBindingsStmt = db.prepare(
    "UPDATE draw_groups SET bindings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
  );

  const runTx = db.transaction(() => {
    for (const g of allGroups) {
      let existingBindings: GroupBinding[] = [];
      try {
        existingBindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
      } catch {
        existingBindings = [];
      }

      // Preserve per-shot keyframe / style_ref bindings; character/scene/product/prop bindings follow Casting Map
      const preservedBindings = existingBindings.filter((eb) => {
        const asset =
          (eb.asset_uid ? assetByUid.get(eb.asset_uid) : undefined) ||
          (eb.tag ? assetByTag.get(ensureAtPrefix(eb.tag)) : undefined);
        return asset?.category === "keyframe" || asset?.category === "style_ref";
      });

      const groupBindings: GroupBinding[] = [];
      const seenAssetUids = new Set<string>();
      const seenTags = new Set<string>();

      for (const rc of sanitizedCasting) {
        if (!rc.asset_uid) continue;
        if (rc.gids.length > 0 && !rc.gids.includes(g.gid)) continue;
        const matched = assetByUid.get(rc.asset_uid);
        if (!matched) continue;
        const normTag = ensureAtPrefix(matched.tag_name);
        if (seenAssetUids.has(matched.asset_uid) || seenTags.has(normTag)) continue;
        seenAssetUids.add(matched.asset_uid);
        seenTags.add(normTag);

        groupBindings.push({
          name: rc.role_name,
          tag: normTag,
          duty: rc.role_desc?.trim()
            ? `${rc.role_name}（${rc.role_desc.trim()}）`
            : matched.category === "scene"
              ? "场景参考"
              : matched.category === "product"
                ? "商品主体"
                : matched.category === "prop"
                  ? "关键道具"
                  : "主体形象",
          file: matched.rel_path ? path.basename(matched.rel_path) : undefined,
          asset_uid: matched.asset_uid,
          file_md5: matched.file_md5,
          missing: matched.status !== "READY",
        });
      }

      for (const pb of preservedBindings) {
        const normTag = pb.tag ? ensureAtPrefix(pb.tag) : "";
        if ((pb.asset_uid && seenAssetUids.has(pb.asset_uid)) || (normTag && seenTags.has(normTag))) {
          continue;
        }
        if (pb.asset_uid) seenAssetUids.add(pb.asset_uid);
        if (normTag) seenTags.add(normTag);
        groupBindings.push(pb);
      }

      const cappedBindings = groupBindings.slice(0, 8);
      updateBindingsStmt.run(JSON.stringify(cappedBindings), g.group_uid);

      const beat = beatMap.get(g.gid);
      if (beat) {
        beat.bound_asset_tags = cappedBindings.map((b) => ensureAtPrefix(b.tag)).filter(Boolean);
      }
    }

    db.prepare(
      "UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?",
    ).run(JSON.stringify(bp), ep.ep_uid);
  });

  runTx();
  invalidateEpisodeDirtyCache(ep.ep_uid);
  recomputeEpisodeDirtyState(db, ep.ep_uid);
  writeEpisodeStateSnapshot(db, ep.ep_uid);
  sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
  sseHub.broadcast("episodes:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });

  const updatedGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];

  return { casting: sanitizedCasting, blueprint: bp, groups: updatedGroups };
}

export async function autoPrecastEpisodeRoles(
  db: StudioDb,
  params: {
    epUid: string;
    providerId?: string;
    allowCrossDramaFallback?: boolean;
    applyToGroups?: boolean;
    dryRun?: boolean;
    jobId?: string;
  },
): Promise<{
  usedProviderId: string;
  casting: RoleCastingEntry[];
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const allGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];
  if (allGroups.length === 0) {
    throw new Error("当前尚无分镜镜头，请先生成或添加分镜后再进行 AI 角色预选");
  }

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || proj.default_category || "drama_promo",
    source_type: ep.source_type || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep fallback
    }
  }
  const beatMap = new Map<string, CreativeBeat>();
  for (const b of bp.beats || []) beatMap.set(b.gid, b);

  const readyAssets = (
    db
      .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
      .all(proj.project_code, ep.episode_id) as AssetRow[]
  ).filter((a) => a.category !== "video_frame" && a.category !== "audio_bgm");

  const assetByUid = new Map<string, AssetRow>();
  const assetByTag = new Map<string, AssetRow>();
  for (const a of readyAssets) {
    assetByUid.set(a.asset_uid, a);
    const normTag = ensureAtPrefix(a.tag_name);
    if (!assetByTag.has(normTag) || a.episode_id !== null) {
      assetByTag.set(normTag, a);
    }
    assetByTag.set(normTag.replace(/^@/, ""), a);
  }

  const validGids = allGroups.map((g) => g.gid);
  const validGidSet = new Set(validGids);
  const allowFallback = params.allowCrossDramaFallback !== false;

  const shotSummaries = allGroups.map((g) => {
    const beat = beatMap.get(g.gid);
    let firstShot: ParsedShot | undefined;
    try {
      firstShot = (JSON.parse(g.shots_json || "[]") as ParsedShot[])[0];
    } catch {
      firstShot = undefined;
    }
    let existingBindings: GroupBinding[] = [];
    try {
      existingBindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
    } catch {
      existingBindings = [];
    }
    const unmatchedPlaceholders: string[] = [];
    for (const eb of existingBindings) {
      const rawTag = (eb.tag || eb.name || "").trim();
      const matched = (eb.asset_uid ? assetByUid.get(eb.asset_uid) : undefined) || assetByTag.get(rawTag);
      if (!matched && rawTag) {
        const cleanName = cleanPlaceholderRoleName(rawTag);
        if (cleanName && !unmatchedPlaceholders.includes(cleanName)) {
          unmatchedPlaceholders.push(cleanName);
        }
      }
    }
    for (const bt of beat?.bound_asset_tags || []) {
      const bare = bt.replace(/^@+/, "").trim();
      if (!bare || bare === "无参考" || bare === "无") continue;
      const matched = assetByTag.get(ensureAtPrefix(bare)) || assetByTag.get(bare);
      if (!matched) {
        const cleanName = cleanPlaceholderRoleName(bt);
        if (cleanName && !unmatchedPlaceholders.includes(cleanName)) {
          unmatchedPlaceholders.push(cleanName);
        }
      }
    }
    const title = beat?.title || firstShot?.position || g.gid;
    const visual_desc = beat?.visual_desc || firstShot?.performance || "";
    const camera_move = beat?.camera_move || firstShot?.camera || "";
    const audio_narration = beat?.audio_narration || (firstShot?.lines ? firstShot.lines.join(" ") : "");
    return {
      gid: g.gid,
      title,
      visual_desc,
      camera_move,
      audio_narration,
      unmatchedPlaceholders,
      combinedText: `${title}\n${visual_desc}\n${audio_narration}`,
    };
  });

  let usedProviderId = "dry_run";
  let candidateCasting: RoleCastingEntry[] = [];

  if (params.dryRun) {
    const beatsForExact: CreativeBeat[] = shotSummaries.map((s, idx) => ({
      gid: s.gid,
      seconds: allGroups[idx]?.seconds || 10,
      title: s.title,
      visual_desc: s.visual_desc,
      camera_move: s.camera_move,
      audio_narration: s.audio_narration,
      keyframe_prompt: "",
      video_prompt: "",
      bound_asset_tags: [],
      recommended_video_mode: "multimodal_ref",
    }));
    const exactList = detectExactNameCasting(beatsForExact, readyAssets);
    const seenRoleLower = new Set(exactList.map((e) => e.role_name.toLowerCase()));
    const usedUids = new Set(exactList.map((e) => e.asset_uid).filter((u): u is string => Boolean(u)));
    const usedPrefixByGid = new Map<string, Set<string>>();
    for (const ex of exactList) {
      if (!ex.asset_tag) continue;
      const pfx = getAssetBasePrefix(ex.asset_tag);
      for (const gid of ex.gids) {
        let s = usedPrefixByGid.get(gid);
        if (!s) {
          s = new Set();
          usedPrefixByGid.set(gid, s);
        }
        s.add(pfx);
      }
    }
    candidateCasting = [...exactList];

    const fallbackRoles = extractFallbackRoleCandidates(
      shotSummaries.map((s) => ({ gid: s.gid, text: s.combinedText })),
      bp.script_source_text,
      bp.role_casting,
    );
    const charPool = readyAssets.filter((a) => a.category === "character");
    const propPool = readyAssets.filter((a) => a.category === "prop");

    for (const s of shotSummaries) {
      for (const ph of s.unmatchedPlaceholders) {
        const existing = fallbackRoles.find((r) => r.role_name.toLowerCase() === ph.toLowerCase());
        if (existing) {
          if (!existing.gids.includes(s.gid)) existing.gids.push(s.gid);
        } else {
          fallbackRoles.push({
            role_name: ph,
            role_type: normalizeRoleType(undefined, ph),
            gids: [s.gid],
          });
        }
      }
    }

    for (const fr of fallbackRoles) {
      if (seenRoleLower.has(fr.role_name.toLowerCase())) continue;
      seenRoleLower.add(fr.role_name.toLowerCase());
      const normalizedType = normalizeRoleType(fr.role_type, fr.role_name);

      let chosen: AssetRow | undefined;
      if (allowFallback && readyAssets.length > 0) {
        const typedPool =
          normalizedType === "scene"
            ? readyAssets.filter((a) => a.category === "scene")
            : normalizedType === "product"
              ? readyAssets.filter((a) => a.category === "product")
              : normalizedType === "prop" || normalizedType === "creature"
                ? propPool
                : charPool.length > 0
                  ? charPool
                  : readyAssets;
        const activePool =
          normalizedType === "creature" || normalizedType === "scene" || normalizedType === "product" || normalizedType === "prop"
            ? typedPool
            : typedPool.length > 0
              ? typedPool
              : readyAssets;
        chosen = activePool.find((a) => {
          if (usedUids.has(a.asset_uid)) return false;
          const pfx = getAssetBasePrefix(a.tag_name);
          return fr.gids.every((gid) => !usedPrefixByGid.get(gid)?.has(pfx));
        });
        if (chosen) {
          usedUids.add(chosen.asset_uid);
          const pfx = getAssetBasePrefix(chosen.tag_name);
          for (const gid of fr.gids) {
            let s = usedPrefixByGid.get(gid);
            if (!s) {
              s = new Set();
              usedPrefixByGid.set(gid, s);
            }
            s.add(pfx);
          }
        }
      }

      candidateCasting.push({
        role_name: fr.role_name,
        role_type: normalizedType,
        gids: fr.gids,
        asset_uid: chosen ? chosen.asset_uid : null,
        asset_tag: chosen ? ensureAtPrefix(chosen.tag_name) : null,
        match_source: chosen ? "ai_semantic" : "unmatched",
        match_reason: chosen
          ? "资产库无同名角色，AI 按角色定位预选代演"
          : allowFallback
            ? "资产库暂无独立匹配参考图，可直接 AI 提词生图或改为纯文字描述"
            : "未开启跨剧代演且库中无同名资产",
        confidence: chosen ? 78 : 0,
      });
    }
  } else {
    const categoryOrder: Record<string, number> = {
      character: 0,
      scene: 1,
      product: 2,
      prop: 3,
      style_ref: 4,
      keyframe: 5,
    };
    const sortedCatalog = readyAssets
      .filter((a) => !(a.asset_layer === "derived" && /_(?:场景|首帧站位)_\d+$/.test(a.tag_name)))
      .sort((a, b) => (categoryOrder[a.category] ?? 9) - (categoryOrder[b.category] ?? 9))
      .slice(0, 150);

    const catalogLines =
      sortedCatalog.length > 0
        ? sortedCatalog
            .map((a) => {
              const { primaryName } = extractAssetMatchKeys(a);
              const vp = a.voice_profile?.trim() ? ` | 声线:${a.voice_profile.trim()}` : "";
              return `- uid="${a.asset_uid}" | ${ensureAtPrefix(a.tag_name)} | 类别:${a.category} | 角色基名:${primaryName}${vp}`;
            })
            .join("\n")
        : "（项目资产库当前为空，请仅提取出场主体并将 asset_uid 设为 null、match_source 设为 unmatched）";

    const shotsDesc = shotSummaries
      .map(
        (s) =>
          [
            `### ${s.gid}: ${s.title}`,
            `画面描述: ${s.visual_desc || "（无）"}`,
            `运镜: ${s.camera_move || "（无）"}`,
            `台词/旁白: ${s.audio_narration || "（无）"}`,
            s.unmatchedPlaceholders.length > 0
              ? `尚未配图的分镜占位项: ${s.unmatchedPlaceholders.join("、")}`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
      )
      .join("\n\n");

    const systemPrompt = [
      "你是资深影视选角导演与 AI 视频资产统筹。",
      "任务：阅读下方【分镜脚本】，识别出本片所有真正需要视觉参考图的核心出镜主体（人物、生物/动物、关键场景、核心商品/道具），并从【可用资产库】中智能预选匹配。",
      "严格规则：",
      "1. **只提取主要出镜主体并正确分类 (`role_type`)**：不要提取“路人若干/群演甲”等背景龙套。`role_type` 只能是以下 5 种之一：`\"character\"`（人类角色）、`\"creature\"`（动物/猛兽/神兽等生物，如白虎、橙虎、虎群、狼、狗、马——**严禁把动物归类为 character**！）、`\"scene\"`（核心场景环境）、`\"product\"`（商业商品）、`\"prop\"`（关键道具）。如脚本或“尚未配图的分镜占位项”中有带方括号或“多图参考”字样的项，必须洗净为简短规范中文名（如 `白虎与橙虎群`）。",
      "2. **优先级 1 — 同名精准匹配 (`exact_name`)**：若资产库中存在同名或别名对应的资产（例如角色叫 `梅拉蒂`，库里有 `@梅拉蒂-宴会服务员` / `@梅拉蒂-日常装`），必须优先选择，并根据本片分镜场景挑选最契合的一套服装造型变体，`match_source` 填 `exact_name`，`confidence` 填 `95~100`。",
      allowFallback
        ? "3. **优先级 2 — 跨剧代演 / 相似气质预选 (`ai_semantic`)**：已开启跨剧代演。若库中找不到同名资产，请按人物性别、年龄段、气质身份与服装贴合度（如年轻女主穿连衣裙 vs 晚宴风、霸总西装男配、中年反派等），从同类别资产中挑选最合适的现有资产代演（绝不能把人类演员照片匹配给 `creature` 动物或 `scene` 场景！）。**硬性防撞脸铁律：同一个镜头 (`gid`) 中出场的两个不同角色，严禁分配同一个“角色基名/标签前缀”下的不同服装图**；如果库中没有足够多的独立面孔或同类图，必须把 `asset_uid` 设为 `null`、`asset_tag` 设为 `null`、`match_source` 设为 `unmatched`。"
        : "3. **禁止跨剧代演**：当前未开启跨剧代演。若库中找不到同名/同别名资产，**严禁**强行配对不同名字的图！此时必须将 `asset_uid` 设为 `null`，`asset_tag` 设为 `null`，`match_source` 设为 `unmatched`，`confidence` 设为 `0`。",
      "4. **严禁编造**：`asset_uid` 与 `asset_tag` 必须原样复制自下方【可用资产库】（或均为 `null`），绝不允许自己杜撰资产名或 UID。",
      "5. 严格只输出一个合法 JSON 对象，格式：",
      `{
  "casting": [
    {
      "role_name": "梅拉蒂",
      "role_type": "character",
      "role_desc": "年轻女主，被强行带入酒店走廊冲突",
      "gids": ["G1", "G2", "G3"],
      "asset_uid": "asset_xxxx",
      "asset_tag": "@玛丽莎-连衣裙配羊绒披肩",
      "match_source": "ai_semantic",
      "confidence": 82,
      "match_reason": "资产库无同名角色，按年轻女主气质与连衣裙造型预选代演"
    }
  ]
}`,
    ].join("\n\n");

    const userPrompt = [
      `【作品标题】${ep.title || bp.title || ep.episode_id}`,
      bp.hook ? `【核心Hook】${bp.hook}` : "",
      `【可用资产库（共 ${readyAssets.length} 项 READY 资产${sortedCatalog.length < readyAssets.length ? `，展示前 ${sortedCatalog.length} 项` : ""}）】\n${catalogLines}`,
      `【分镜脚本】\n${shotsDesc}`,
      bp.script_source_text ? `【原剧本参考摘要】\n${bp.script_source_text.slice(0, 2000)}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const resp = await invokeSelectedLlm(
      params.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
      (delta, totalChars) => {
        sseHub.broadcast("llm:stream", {
          ep_uid: params.epUid,
          job_id: params.jobId,
          stage: "AI 正在识别出场角色并从资产库智能预选",
          delta,
          totalChars,
        });
      },
    );
    usedProviderId = resp.usedProviderId;

    const parsed = extractJsonObject(resp.text);
    const rawList = Array.isArray(parsed.casting) ? (parsed.casting as Array<Record<string, unknown>>) : [];

    candidateCasting = rawList
      .map((item): RoleCastingEntry | null => {
        const roleName = String(item.role_name || "").trim();
        if (!roleName) return null;
        const reqUid = item.asset_uid ? String(item.asset_uid).trim() : "";
        const reqTag = item.asset_tag ? ensureAtPrefix(String(item.asset_tag)) : "";
        let matched = (reqUid ? assetByUid.get(reqUid) : undefined) || (reqTag ? assetByTag.get(reqTag) : undefined);

        const isExact = matched ? assetMatchesRoleName(matched, roleName) : false;
        let matchSource: RoleCastingEntry["match_source"] = "unmatched";
        let matchReason = item.match_reason ? String(item.match_reason).trim() : "";

        if (matched) {
          if (isExact) {
            matchSource = "exact_name";
            if (!matchReason) matchReason = "资产库同名精准匹配";
          } else if (allowFallback) {
            matchSource = "ai_semantic";
            if (!matchReason) matchReason = "AI 按角色气质从资产库预选代演";
          } else {
            matched = undefined;
            matchSource = "unmatched";
            matchReason = "未开启跨剧代演且库中无同名资产";
          }
        } else if (!matchReason) {
          matchReason = "资产库中暂未找到匹配参考图";
        }

        const rawGids = Array.isArray(item.gids)
          ? item.gids.map((g) => String(g).trim()).filter((g) => validGidSet.has(g))
          : [];
        const inferredGids =
          rawGids.length > 0
            ? [...new Set(rawGids)]
            : shotSummaries
                .filter((s) => textContainsKey(s.combinedText.toLowerCase(), roleName.toLowerCase()))
                .map((s) => s.gid);

        const roleDesc = item.role_desc ? String(item.role_desc).trim() : undefined;
        return {
          role_name: roleName,
          role_type: normalizeRoleType(item.role_type, roleName, roleDesc),
          role_desc: roleDesc,
          gids: inferredGids.length > 0 ? inferredGids : validGids,
          asset_uid: matched ? matched.asset_uid : null,
          asset_tag: matched ? ensureAtPrefix(matched.tag_name) : null,
          match_source: matchSource,
          match_reason: matchReason || undefined,
          confidence: matched
            ? Math.max(1, Math.min(100, Math.round(Number(item.confidence) || (isExact ? 100 : 80))))
            : 0,
        };
      })
      .filter((x): x is RoleCastingEntry => x !== null);

    // Absorb any unmatched placeholders already attached to shots so they never stay orphaned
    const existingRoleNames = new Set(candidateCasting.map((c) => c.role_name.toLowerCase()));
    for (const s of shotSummaries) {
      for (const ph of s.unmatchedPlaceholders) {
        if (existingRoleNames.has(ph.toLowerCase())) continue;
        existingRoleNames.add(ph.toLowerCase());
        candidateCasting.push({
          role_name: ph,
          role_type: normalizeRoleType(undefined, ph),
          gids: [s.gid],
          asset_uid: null,
          asset_tag: null,
          match_source: "unmatched",
          match_reason: "从分镜缺图占位自动收编，请配图、AI 提词生图或改为纯文字",
          confidence: 0,
        });
      }
    }

    // Deterministic anti-collision pass: guarantee two distinct roles in the same shot NEVER share the same asset prefix
    const usedPrefixByGid = new Map<string, Set<string>>();
    const usedUids = new Set<string>();
    const registerUsage = (entry: RoleCastingEntry) => {
      if (entry.asset_uid) usedUids.add(entry.asset_uid);
      if (!entry.asset_tag) return;
      const pfx = getAssetBasePrefix(entry.asset_tag);
      for (const gid of entry.gids) {
        let set = usedPrefixByGid.get(gid);
        if (!set) {
          set = new Set();
          usedPrefixByGid.set(gid, set);
        }
        set.add(pfx);
      }
    };

    for (const entry of candidateCasting) {
      if (entry.match_source === "exact_name" && entry.asset_uid) {
        registerUsage(entry);
      }
    }
    for (const entry of candidateCasting) {
      if (entry.match_source === "exact_name" || !entry.asset_uid || !entry.asset_tag) continue;
      const pfx = getAssetBasePrefix(entry.asset_tag);
      const collides = entry.gids.some((gid) => usedPrefixByGid.get(gid)?.has(pfx));
      if (!collides && !usedUids.has(entry.asset_uid)) {
        registerUsage(entry);
        continue;
      }

      let replacement: AssetRow | undefined;
      if (allowFallback) {
        const preferredPool = readyAssets.filter(
          (a) =>
            (entry.role_type === "scene" && a.category === "scene") ||
            (entry.role_type === "product" && a.category === "product") ||
            ((entry.role_type === "prop" || entry.role_type === "creature") && a.category === "prop") ||
            (entry.role_type === "character" && a.category === "character"),
        );
        replacement = preferredPool.find((a) => {
          if (usedUids.has(a.asset_uid)) return false;
          const rp = getAssetBasePrefix(a.tag_name);
          return entry.gids.every((gid) => !usedPrefixByGid.get(gid)?.has(rp));
        });
      }

      if (replacement) {
        entry.asset_uid = replacement.asset_uid;
        entry.asset_tag = ensureAtPrefix(replacement.tag_name);
        entry.match_source = "ai_semantic";
        entry.match_reason = "自动避开同镜角色撞脸，改选独立参考资产";
        entry.confidence = Math.min(entry.confidence || 75, 78);
        registerUsage(entry);
      } else {
        entry.asset_uid = null;
        entry.asset_tag = null;
        entry.match_source = "unmatched";
        entry.confidence = 0;
        entry.match_reason = "资产库无其他独立面孔/同类图（避免同镜撞脸），建议纯文字描述或即梦 CLI 生图补齐";
      }
    }
  }

  if (params.applyToGroups !== false) {
    const applied = applyRoleCastingToGroups(db, ep.ep_uid, candidateCasting);
    return {
      usedProviderId,
      casting: applied.casting,
      blueprint: applied.blueprint,
      groups: applied.groups,
    };
  }

  bp.role_casting = candidateCasting;
  db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
    JSON.stringify(bp),
    ep.ep_uid,
  );
  sseHub.broadcast("episodes:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
  return { usedProviderId, casting: candidateCasting, blueprint: bp, groups: allGroups };
}

export interface GenerateMissingCastingAssetsParams {
  epUid: string;
  roleNames?: string[];
  customPrompts?: Record<string, string>;
  engine?: "auto" | "ark_seedream" | "dreamina_cli";
  providerId?: string;
  model?: string;
  resolution?: string;
  ratio?: string;
  dryRun?: boolean;
  jobId?: string;
}

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function buildRoleGenerationPrompt(
  entry: Pick<RoleCastingEntry, "role_name" | "role_type" | "role_desc">,
  styleDna?: string,
  extraVisualHint?: string,
): string {
  const cleanName = cleanPlaceholderRoleName(entry.role_name) || entry.role_name.trim();
  const cleanDesc = sanitizeImagePromptText(entry.role_desc || "");
  const cleanStyle = sanitizeImagePromptText(styleDna || "");
  const cleanHint = sanitizeImagePromptText(extraVisualHint || "");
  const descBit = cleanDesc ? `${cleanDesc}，` : "";
  const styleBit = cleanStyle ? `${cleanStyle}，` : "";
  const hintBit = cleanHint ? `环境与细节参考：${cleanHint.slice(0, 120)}，` : "";

  if (entry.role_type === "creature") {
    return `${cleanName}，${descBit}${styleBit}${hintBit}电影级写实生物/动物主体设定参考图，毛发质感与体态细节逼真自然，严禁画成人类肖像或人物抢镜，${SINGLE_FRAME_CONSTRAINTS}`;
  }
  if (entry.role_type === "scene") {
    return `${cleanName}，${descBit}${styleBit}${hintBit}影视级无人空镜场景设定参考图，只展现纯环境建筑、地貌与空间光影层次，严禁出现任何人物或动物主体，${SINGLE_FRAME_CONSTRAINTS}`;
  }
  if (entry.role_type === "product") {
    return `${cleanName}，${descBit}${styleBit}商业商品主体高清参考图，纯色干净背景，材质工艺细节锐利，${SINGLE_FRAME_CONSTRAINTS}`;
  }
  if (entry.role_type === "prop") {
    return `${cleanName}，${descBit}${styleBit}核心道具高清特写参考图，干净背景，造型与材质细节清晰，${SINGLE_FRAME_CONSTRAINTS}`;
  }
  return `${cleanName}，${descBit}${styleBit}高清电影级单人正面半身定妆照，五官清晰稳定、服装配饰完整，柔和影棚或电影布光，干净背景，${SINGLE_FRAME_CONSTRAINTS}`;
}

export interface DraftAssetPromptParams {
  epUid: string;
  targetType: "casting_role" | "shot_scene" | "shot_staging";
  roleName?: string;
  roleType?: RoleCastingEntry["role_type"];
  roleDesc?: string;
  gid?: string;
  providerId?: string;
  dryRun?: boolean;
}

export async function draftAssetGenerationPrompt(
  db: StudioDb,
  params: DraftAssetPromptParams,
): Promise<{
  ok: true;
  prompt: string;
  suggestedTagName: string;
  targetCategory: AssetRow["category"];
  roleType: RoleCastingEntry["role_type"];
  ratio: string;
  usedProviderId: string;
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || proj.default_category || "drama_promo",
    source_type: ep.source_type || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // ignore invalid JSON
    }
  }

  const allGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];

  const targetGroup =
    (params.gid ? allGroups.find((g) => g.gid === params.gid) : undefined) || allGroups[0];
  const targetBeat = targetGroup ? bp.beats?.find((b) => b.gid === targetGroup.gid) : bp.beats?.[0];
  const ratio = targetGroup?.aspect || proj.aspect_ratio || "9:16";

  const castingEntry = params.roleName
    ? bp.role_casting?.find((rc) => rc.role_name === params.roleName)
    : undefined;

  const resolvedRoleType: RoleCastingEntry["role_type"] =
    params.targetType === "shot_scene"
      ? "scene"
      : params.targetType === "shot_staging"
        ? "scene"
        : normalizeRoleType(
            params.roleType || castingEntry?.role_type,
            params.roleName || castingEntry?.role_name,
            params.roleDesc || castingEntry?.role_desc,
          );

  const cleanName = cleanPlaceholderRoleName(params.roleName || castingEntry?.role_name || "") ||
    params.roleName?.trim() ||
    (params.targetType === "shot_scene"
      ? `${ep.episode_id}_${targetGroup?.gid || "G1"}_场景`
      : params.targetType === "shot_staging"
        ? `${ep.episode_id}_${targetGroup?.gid || "G1"}_首帧站位`
        : "新增素材");

  const resolvedDesc = (params.roleDesc ?? castingEntry?.role_desc ?? "").trim();
  const cleanStyleDna = sanitizeImagePromptText(bp.style_dna || "");

  let rawShotContext = "";
  let stagingOpeningContext = "";
  let boundCharsSummary = "";

  if (params.targetType === "casting_role") {
    const matchedGids = new Set(castingEntry?.gids || []);
    const relevantBeats = (bp.beats || []).filter(
      (b) => matchedGids.has(b.gid) || (cleanName && (b.visual_desc || "").includes(cleanName)),
    );
    const sourceBeats = relevantBeats.length > 0 ? relevantBeats.slice(0, 2) : (bp.beats || []).slice(0, 1);
    rawShotContext = sourceBeats
      .map((b) => sanitizeImagePromptText(`${b.title || ""}：${b.visual_desc || ""}`))
      .filter(Boolean)
      .join("；");
  } else if (targetGroup) {
    let parsedShots: ParsedShot[] = [];
    try {
      parsedShots = JSON.parse(targetGroup.shots_json || "[]") as ParsedShot[];
    } catch {
      parsedShots = [];
    }
    const visualSummary = targetBeat?.visual_desc || parsedShots[0]?.performance || parsedShots[0]?.position || "";
    const envSection = sanitizeImagePromptText(extractPromptSection(targetGroup.prompt_text || "", "画面风格与环境"));
    const spatialSection = sanitizeImagePromptText(extractPromptSection(targetGroup.prompt_text || "", "本场空间站位"));

    rawShotContext = [envSection, sanitizeImagePromptText(visualSummary)].filter(Boolean).join("；");
    stagingOpeningContext = [envSection, spatialSection, extractOpeningInstant(visualSummary)]
      .filter(Boolean)
      .join("；");

    try {
      const bList = JSON.parse(targetGroup.bindings_json || "[]") as GroupBinding[];
      boundCharsSummary = bList
        .filter((b) => !b.missing && b.name)
        .map((b) => `${b.name}${b.duty ? `(${b.duty})` : ""}`)
        .join("、");
    } catch {
      boundCharsSummary = "";
    }
  }

  let fallbackPrompt = "";
  if (params.targetType === "shot_scene") {
    fallbackPrompt = [
      `${ratio}竖屏影视级无人空镜场景设定图`,
      cleanStyleDna ? `整体影调与画风：${cleanStyleDna}` : "",
      rawShotContext ? `空间与光影环境：${rawShotContext.slice(0, 180)}` : "",
      "画面中严禁出现任何人物或动物主体",
      SINGLE_FRAME_CONSTRAINTS,
    ]
      .filter(Boolean)
      .join("，");
  } else if (params.targetType === "shot_staging") {
    fallbackPrompt = [
      `${ratio}竖屏电影首帧空间站位定格画面（仅描绘开场第0秒起始瞬间）`,
      cleanStyleDna ? `整体影调：${cleanStyleDna}` : "",
      boundCharsSummary ? `出场参考主体：${boundCharsSummary}` : "",
      stagingOpeningContext ? `开场定格构图：${stagingOpeningContext.slice(0, 180)}` : "",
      SINGLE_FRAME_CONSTRAINTS,
    ]
      .filter(Boolean)
      .join("，");
  } else {
    fallbackPrompt = buildRoleGenerationPrompt(
      { role_name: cleanName, role_type: resolvedRoleType, role_desc: resolvedDesc },
      cleanStyleDna,
      resolvedRoleType === "scene" || resolvedRoleType === "creature" ? rawShotContext : undefined,
    );
  }

  let finalPrompt = fallbackPrompt;
  let suggestedTagName = cleanName;
  let usedProviderId = "fallback_sanitizer";

  if (!params.dryRun) {
    try {
      const roleTypeSpec: Record<string, string> = {
        character:
          "【单人人物定妆照】仅描绘这 1 位核心人物的正面/半身电影定妆照（年龄、气质、五官、发型、具体服装配饰、自然或影棚布光与干净背景）；不要画成动作打斗或多人混杂图。",
        creature:
          "【生物/动物主体设定图】仅描绘该动物/猛兽群体（如白虎与橙虎群）本身的外貌特征、毛色花纹、体型姿态与所处自然微环境光影；绝对不要把人类女主角画成主角抢戏，不要画成人类肖像。",
        scene:
          "【无人空镜场景图】仅描绘该地点的建筑结构、地貌岩石、植被、光线色调与空气质感；画面内绝不允许出现任何人或动物主体。",
        product:
          "【商业商品主体图】仅描绘该商品/产品的工业材质、包装造型、高光质感与纯净桌面/影棚背景。",
        prop:
          "【核心道具特写图】仅描绘该道具本身的外观造型、材质细节与干净背景。",
      };

      const objective =
        params.targetType === "shot_scene"
          ? "提炼本镜头所需的【无人空镜电影场景参考图】提示词：只保留地点环境、材质和光影，删除所有人物动作、剧情发展和时间线。"
          : params.targetType === "shot_staging"
            ? "提炼本镜头【开场第 0 秒起始首帧定格照片】提示词：只定格片头第一瞬间的空间站位与人物左右位置关系，严禁把整段 30 秒剧情变化或后续镜头画出来！"
            : `为「${cleanName}」（类别：${resolvedRoleType}）提炼【单幅电影级参考图】提示词：${roleTypeSpec[resolvedRoleType] || roleTypeSpec.character}`;

      const systemPrompt = [
        "你是顶级 AI 影视概念设计师与 Seedream 单图提示词编译专家。",
        objective,
        "硬性铁律（违者整张废片）：",
        "1. **只描述唯一一张完整静态照片/电影单帧**：严禁包含任何分镜时间段（如 `0-3秒`、`26-30s`）、多格构图（九宫格、连环画、分格漫画、四宫格、分镜图）、镜头剪辑指令（切黑、切回、推进、交替剪辑）。",
        "2. **严禁文字与字幕**：绝不写台词对白内容、绝不提及“字幕”“悬念字幕”“逐字浮现”“旁白”“配文”等字样。",
        "3. 输出简练、画面感极强的 60~140 字中文单图视觉提示词，严格返回合法 JSON：`{\"prompt\": \"...\", \"tag_name\": \"...\"}`，`tag_name` 为简短无特殊符号无方括号斜杠的中文名称。",
      ].join("\n\n");

      const userPrompt = [
        `目标画幅：${ratio}`,
        cleanStyleDna ? `整体画风与影调：${cleanStyleDna}` : "",
        `目标名称：${cleanName}`,
        resolvedDesc ? `设定说明：${sanitizeImagePromptText(resolvedDesc)}` : "",
        params.targetType === "shot_staging" && stagingOpeningContext
          ? `开场第0秒空间与站位摘要：${stagingOpeningContext.slice(0, 320)}`
          : rawShotContext
            ? `清洗后的上下文画面参考：${rawShotContext.slice(0, 380)}`
            : "",
        boundCharsSummary && params.targetType === "shot_staging"
          ? `已出场参考主体：${boundCharsSummary}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      const resp = await invokeSelectedLlm(
        params.providerId,
        systemPrompt,
        [{ role: "user", content: userPrompt }],
        getRepoRoot(),
      );
      usedProviderId = resp.usedProviderId;
      let rawDrafted = "";
      let parsedTag = "";
      try {
        const obj = extractJsonObject(resp.text);
        rawDrafted = String(obj.prompt || "").trim();
        parsedTag = String(obj.tag_name || "").trim();
      } catch {
        rawDrafted = stripOuterFences(resp.text).trim();
      }

      const cleanedDrafted = sanitizeImagePromptText(rawDrafted);
      if (cleanedDrafted.length >= 12) {
        finalPrompt = cleanedDrafted.includes("九宫格")
          ? cleanedDrafted
          : `${cleanedDrafted}，${SINGLE_FRAME_CONSTRAINTS}`;
      }
      if (params.targetType === "casting_role" && parsedTag) {
        const cleanedParsedTag = cleanPlaceholderRoleName(parsedTag);
        if (cleanedParsedTag && cleanedParsedTag.length >= 2 && cleanedParsedTag.length <= 24) {
          suggestedTagName = cleanedParsedTag;
        }
      }
    } catch {
      usedProviderId = "fallback_sanitizer";
    }
  }

  return {
    ok: true,
    prompt: finalPrompt,
    suggestedTagName,
    targetCategory: roleTypeToAssetCategory(resolvedRoleType),
    roleType: resolvedRoleType,
    ratio,
    usedProviderId,
  };
}

export async function generateMissingCastingAssets(
  db: StudioDb,
  params: GenerateMissingCastingAssetsParams,
): Promise<{
  generatedCount: number;
  failedCount: number;
  results: Array<{ role_name: string; ok: boolean; asset_uid?: string; asset_tag?: string; error?: string }>;
  casting: RoleCastingEntry[];
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || proj.default_category || "drama_promo",
    source_type: ep.source_type || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep fallback
    }
  }

  const currentCasting = Array.isArray(bp.role_casting) ? [...bp.role_casting] : [];
  const roleFilter =
    Array.isArray(params.roleNames) && params.roleNames.length > 0
      ? new Set(params.roleNames.map((n) => n.trim()).filter(Boolean))
      : null;

  const targets = currentCasting.filter((rc) =>
    roleFilter
      ? roleFilter.has(rc.role_name)
      : !rc.asset_uid && rc.match_source !== "text_only",
  );
  if (targets.length === 0) {
    throw new Error("当前出镜素材清单中没有需要生图补齐的未绑定项目");
  }

  const nextCasting = currentCasting.map((rc) => ({ ...rc }));
  const results: Array<{ role_name: string; ok: boolean; asset_uid?: string; asset_tag?: string; error?: string }> = [];

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const overridePrompt = params.customPrompts?.[target.role_name]?.trim();
    sseHub.broadcast("job:progress", {
      job_id: params.jobId,
      ep_uid: ep.ep_uid,
      project_code: proj.project_code,
      stage: overridePrompt
        ? `正在生成「${target.role_name}」参考图 (${i + 1}/${targets.length})...`
        : `AI 正在为「${target.role_name}」提炼纯净单图提示词并生图 (${i + 1}/${targets.length})...`,
    });

    const drafted = overridePrompt
      ? null
      : await draftAssetGenerationPrompt(db, {
          epUid: ep.ep_uid,
          targetType: "casting_role",
          roleName: target.role_name,
          roleType: target.role_type,
          roleDesc: target.role_desc,
          providerId: params.providerId,
          dryRun: params.dryRun,
        });

    const prompt = overridePrompt || drafted!.prompt;
    const assetCategory = roleTypeToAssetCategory(target.role_type);
    const safeStem =
      cleanPlaceholderRoleName(target.role_name) ||
      target.role_name.replace(/[<>:"/\\|?*@\s]+/g, "_").trim() ||
      `asset_${Date.now().toString().slice(-4)}`;

    try {
      let generatedAsset: AssetRow;
      if (params.dryRun) {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opentake_cast_"));
        const tmpFile = path.join(tmpDir, `${safeStem}.png`);
        try {
          fs.writeFileSync(tmpFile, Buffer.from(TINY_PNG_BASE64, "base64"));
          const registered = registerAssetFile(db, {
            project_code: proj.project_code,
            episode_id: null,
            category: assetCategory,
            asset_layer: "derived",
            remix_mode: "t2i",
            remix_prompt: prompt,
            tag_name: ensureAtPrefix(safeStem),
            script_alias: target.role_name,
            filename: `${safeStem}.png`,
            sourceFilePath: tmpFile,
          });
          generatedAsset = registered.asset;
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      } else {
        const res = await remixAssetWithDreamina(db, {
          projectCode: proj.project_code,
          episodeId: null,
          remixMode: "t2i",
          prompt,
          targetCategory: assetCategory,
          tagName: safeStem,
          ratio: params.ratio || proj.aspect_ratio || "9:16",
          resolution: params.resolution || "1.5K",
          model: params.model || "seedream_5.5",
          engine: params.engine || "auto",
          jobId: params.jobId,
        });
        generatedAsset = res.asset;
      }

      const normTag = ensureAtPrefix(generatedAsset.tag_name);
      const matchIdx = nextCasting.findIndex((item) => item.role_name === target.role_name);
      if (matchIdx >= 0) {
        nextCasting[matchIdx] = {
          ...nextCasting[matchIdx],
          role_type: normalizeRoleType(nextCasting[matchIdx].role_type, target.role_name, target.role_desc),
          asset_uid: generatedAsset.asset_uid,
          asset_tag: normTag,
          match_source: "manual",
          match_reason: "AI 提词生图自动入库回绑",
          confidence: 100,
        };
      }
      results.push({
        role_name: target.role_name,
        ok: true,
        asset_uid: generatedAsset.asset_uid,
        asset_tag: normTag,
      });
    } catch (err) {
      results.push({
        role_name: target.role_name,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const generatedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - generatedCount;
  if (generatedCount === 0 && failedCount > 0) {
    throw new Error(results[0]?.error || "生成缺失素材失败");
  }

  const applied = applyRoleCastingToGroups(db, ep.ep_uid, nextCasting);
  return {
    generatedCount,
    failedCount,
    results,
    casting: applied.casting,
    blueprint: applied.blueprint,
    groups: applied.groups,
  };
}

const DIALOGUE_GLOSS_RE =
  /[ \t]*(?:〔\s*(?:译|中|中文)\s*[：:][^〕\n]*〕|【\s*(?:译|中|中文)\s*[：:][^】\n]*】|[（(]\s*(?:译|中|中文)\s*[：:][^）)\n]*[）)])/g;

export function stripOnscreenSubtitleDirectives(text: string): string {
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  const cleanedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (/^【[^】]+】$/.test(trimmed)) return line;
    let out = line
      .replace(/(?:[，,、；;]\s*)?(?:字幕|花字|标题字样|屏幕文字)\s*(?:在画面|从画面|于画面)[^，,。；;\n]{0,40}/g, "")
      .replace(
        /(?:[，,、；;]\s*)?(?:留下|浮现|弹出|打出|配有|叠印)\s*[“"「][^”"」\n]{1,80}[”"」]\s*的?\s*(?:悬念|片尾|开场|屏幕|画面)?(?:字幕|花字|大字|标题字样|标题文字|屏幕文字)/g,
        "",
      )
      .replace(
        /(?:[，,、；;]\s*)?(?:画面(?:中央|正中|底部|下方|顶部|上方|左下角|右下角|左上角|右上角)?|屏幕(?:中央|正中|底部|下方|上方|顶部|左下角|右下角|左上角|右上角)?|左下角|右下角|左上角|右上角|片尾|开场)?(?:逐字|短暂|缓慢|依次|突然|同步)?(?:出现|浮现|弹出|打出|显示|定格|叠加|停顿出现)?(?:悬念|片尾|开场|屏幕|画面|卡点|大字)?(?:字幕|花字|大字|标题字样|标题文字|屏幕文字|画面文字)(?:\s*[“"「][^”"」\n]{1,80}[”"」])?(?:\s*的?\s*(?:悬念|定格|收口|提示))?(?:完成定格收口|短暂停顿出现|逐字浮现|定格收口|收尾|定格)?/g,
        (match, offset, full) => {
          const prefix = String(full).slice(Math.max(0, offset - 12), offset);
          if (/(?:无任何|禁止|严禁|不可|不出现|无文字无|纯画面与环境|无|不含)/.test(prefix)) {
            return match;
          }
          return "";
        },
      );

    out = out
      .replace(/([：:])\s*[，,]+/g, "$1")
      .replace(/[，,]{2,}/g, "，")
      .replace(/[，,、]+\s*([。；;！!？?])/g, "$1")
      .replace(/([。；;！!？?”"」])\s*[，,]+\s*(?=[。；;！!？?]|$)/g, "$1")
      .replace(/^\s*[，,、]+/g, "")
      .replace(/\s*[，,、]+\s*$/g, "")
      .trim();
    return out;
  });

  return cleanedLines
    .filter((l, idx, arr) => {
      if (l !== "") return true;
      const prev = idx > 0 ? arr[idx - 1] : "";
      const next = idx + 1 < arr.length ? arr[idx + 1] : "";
      return Boolean(prev && next && !/^【/.test(prev));
    })
    .join("\n")
    .trim();
}

export function ensureCleanFeedVisualGuard(promptText: string): string {
  const stripped = stripOnscreenSubtitleDirectives(promptText);
  if (!stripped) return stripped;
  const guardSentence = "全程纯净无字实拍画面，严禁画面中出现任何屏幕字幕、花字、标题文字或水印。";
  if (/无任何屏幕字幕|严禁画面中出现任何屏幕字幕|禁止画面(?:中)?出现任何(?:屏幕)?字幕/.test(stripped)) {
    return stripped;
  }
  const m = stripped.match(/(【画面风格与环境】\r?\n)([\s\S]*?)(\r?\n【|$)/);
  if (!m) return stripped;
  const body = m[2].trimEnd();
  const sep = /[。！？.!?]$/.test(body) ? "" : "；";
  const replaced = `${m[1]}${body}${sep}${guardSentence}${m[3]}`;
  return stripped.slice(0, m.index!) + replaced + stripped.slice(m.index! + m[0].length);
}

export function isChineseLanguage(lang?: string | null): boolean {
  const l = (lang || "").trim().toLowerCase();
  return (
    !l ||
    l === "中文" ||
    l === "简体中文" ||
    l === "繁體中文" ||
    l === "繁体中文" ||
    l === "普通话" ||
    l === "国语" ||
    l === "chinese" ||
    l === "zh" ||
    l === "zh-cn" ||
    l === "zh-tw"
  );
}

export function resolveDialogueLanguage(
  requested?: string | null,
  stored?: string | null,
): { language: string; isSilent: boolean; isForeign: boolean } {
  const raw = (requested ?? stored ?? "").trim();
  if (!raw) return { language: "中文", isSilent: false, isForeign: false };
  const lower = raw.toLowerCase();
  if (
    raw === "无对白" ||
    raw === "纯画面" ||
    lower === "silent" ||
    lower === "no dialogue" ||
    lower === "none"
  ) {
    return { language: "无对白", isSilent: true, isForeign: false };
  }
  return { language: raw, isSilent: false, isForeign: !isChineseLanguage(raw) };
}

export function countPromptDialogueGlosses(text: string): number {
  if (!text) return 0;
  const matches = text.match(DIALOGUE_GLOSS_RE);
  return matches ? matches.length : 0;
}

export function stripPromptDialogueGlosses(text: string): string {
  if (!text) return text;
  return text.replace(DIALOGUE_GLOSS_RE, "").replace(/[ \t]+\r?\n/g, "\n");
}

function splitSpokenLineAndGloss(rawText: string): { spoken: string; glossSuffix: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { spoken: "", glossSuffix: "" };
  const glossMatches = trimmed.match(DIALOGUE_GLOSS_RE);
  const glossSuffix = glossMatches ? glossMatches.map((m) => m.trim()).join("") : "";
  const cleaned = stripPromptDialogueGlosses(trimmed)
    .trim()
    .replace(/^[“"「『]+|[”"」』]+$/g, "")
    .trim();
  return { spoken: cleaned, glossSuffix };
}

export interface CompileStoryboardPromptsParams {
  epUid: string;
  gids?: string[];
  dialogueLanguage?: string;
  providerId?: string;
  extraInstruction?: string;
  dryRun?: boolean;
  jobId?: string;
}

export async function compileStoryboardToPrompts(
  db: StudioDb,
  params: CompileStoryboardPromptsParams,
): Promise<{
  usedProviderId: string;
  compiledCount: number;
  check: SubmitCheckResult;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const allGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];
  if (allGroups.length === 0) {
    throw new Error("当前创意单还没有任何分镜镜头，请先生成或添加分镜后再生成提示词");
  }

  const targetGidsSet =
    params.gids && params.gids.length > 0 ? new Set(params.gids.map((g) => g.trim()).filter(Boolean)) : null;
  const targetGroups = targetGidsSet
    ? allGroups.filter((g) => targetGidsSet.has(g.gid))
    : allGroups;
  if (targetGroups.length === 0) {
    throw new Error("未找到需要生成提示词的目标分镜镜头");
  }

  const maxTargetSec = Math.max(...targetGroups.map((g) => g.seconds || 10), 10);
  const rawCap = ep.capacity_override || proj.default_capacity || 30;
  const capacity: number = maxTargetSec > 15 || rawCap > 15 ? 30 : 15;
  const aspect = targetGroups[0]?.aspect || proj.aspect_ratio || "9:16";

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const manifestPath = writeEpisodeManifest(db, ep.ep_uid);

  const category = getCreativeCategory(ep.category_id || proj.default_category);
  const readyAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const assetByTag = new Map<string, AssetRow>();
  const assetByUid = new Map<string, AssetRow>();
  for (const a of readyAssets) {
    assetByUid.set(a.asset_uid, a);
    if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
      assetByTag.set(a.tag_name, a);
    }
  }

  let bp: CreativeBlueprint = {
    category_id: category.id,
    source_type: ep.source_type || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // keep fallback blueprint
    }
  }

  const beatMap = new Map<string, CreativeBeat>();
  for (const b of bp.beats || []) {
    beatMap.set(b.gid, b);
  }

  const shotSpecs = targetGroups.map((g) => {
    const beat = beatMap.get(g.gid);
    let firstShot: ParsedShot | undefined;
    try {
      firstShot = (JSON.parse(g.shots_json || "[]") as ParsedShot[])[0];
    } catch {
      firstShot = undefined;
    }
    let bindings: GroupBinding[] = [];
    try {
      bindings = JSON.parse(g.bindings_json || "[]") as GroupBinding[];
    } catch {
      bindings = [];
    }
    const resolvedBindingMap = new Map<string, { tag: string; roleName: string; asset?: AssetRow; duty?: string }>();
    const roleByAssetUid = new Map<string, string>();
    const roleByTag = new Map<string, string>();
    for (const rc of bp.role_casting || []) {
      if (rc.gids && rc.gids.length > 0 && !rc.gids.includes(g.gid)) continue;
      if (rc.asset_uid && !roleByAssetUid.has(rc.asset_uid)) roleByAssetUid.set(rc.asset_uid, rc.role_name);
      if (rc.asset_tag) {
        const nt = ensureAtPrefix(rc.asset_tag);
        if (!roleByTag.has(nt)) roleByTag.set(nt, rc.role_name);
      }
    }
    for (const b of bindings) {
      const candidateRaw = (b.tag || b.name || "").trim();
      const candidateBare = candidateRaw.replace(/^@+/, "");
      if (!candidateBare || candidateBare === "无参考" || candidateBare === "无") continue;
      const matched = (b.asset_uid ? assetByUid.get(b.asset_uid) : undefined) || assetByTag.get(ensureAtPrefix(candidateBare));
      if (!matched && !b.asset_uid) continue;
      const rawTag = matched?.tag_name || candidateBare;
      const tag = rawTag ? ensureAtPrefix(rawTag) : "";
      const bare = tag.replace(/^@/, "");
      if (!bare || bare === "无参考") continue;
      const explicitName = b.name?.trim().replace(/^@+/, "");
      const roleName =
        roleByAssetUid.get(matched?.asset_uid || b.asset_uid || "") ||
        roleByTag.get(tag) ||
        (explicitName && explicitName !== bare ? explicitName : "") ||
        matched?.script_alias ||
        bare;
      if (tag && !resolvedBindingMap.has(tag)) {
        resolvedBindingMap.set(tag, { tag, roleName, asset: matched, duty: b.duty });
      }
    }
    const resolvedBindings = [...resolvedBindingMap.values()];
    const boundTags = resolvedBindings.map((rb) => rb.tag);
    return {
      group: g,
      gid: g.gid,
      seconds: Math.max(4, Math.min(capacity, Math.round(g.seconds || 10))),
      aspect: g.aspect || aspect,
      video_mode: ep.source_type !== "DRAMA_EPISODE" ? "multimodal_ref" : g.video_mode || "multimodal_ref",
      title: beat?.title || firstShot?.position || g.gid,
      visual_desc: beat?.visual_desc || firstShot?.performance || "",
      camera_move: beat?.camera_move || firstShot?.camera || "稳定推进",
      audio_narration: beat?.audio_narration || (firstShot?.lines ? firstShot.lines.join(" ") : ""),
      boundTags,
      resolvedBindings,
      bindings,
    };
  });

  let usedProviderId = "dry_run";
  let draftToValidate = "";

  if (params.dryRun) {
    const blocks: string[] = [];
    for (const s of shotSpecs) {
      // Detect any multi-variant tags sharing the same @base prefix so dryRun complies with submit_check.py range rules
      const prefixCount = new Map<string, number>();
      for (const rb of s.resolvedBindings) {
        const prefix = rb.tag.split("-")[0];
        prefixCount.set(prefix, (prefixCount.get(prefix) || 0) + 1);
      }
      const hasVariants = [...prefixCount.values()].some((cnt) => cnt > 1);
      const subShotCount = hasVariants ? Math.max(2, s.resolvedBindings.length) : 1;

      const bindingLines =
        s.resolvedBindings.length === 0
          ? ["无参考"]
          : s.resolvedBindings.map((rb, idx) => {
              const rawName = (rb.roleName || rb.asset?.script_alias || rb.tag.replace(/^@/, "")).replace(/^@+/, "");
              const roleDesc =
                rb.asset?.category === "scene"
                  ? "空间场景与光影基调参考"
                  : rb.asset?.category === "product"
                    ? "核心展示商品与材质参考"
                    : "角色造型与主体形象参考";
              const isVar = (prefixCount.get(rb.tag.split("-")[0]) || 0) > 1;
              const rangeSuffix = isVar ? `（镜头${idx + 1}）` : "";
              return `${rawName}｜${rb.tag}｜${roleDesc}${rangeSuffix}`;
            });

      const charBindings = s.resolvedBindings.filter(
        (rb) => !rb.asset || rb.asset.category === "character",
      );
      const shotLang = resolveDialogueLanguage(params.dialogueLanguage, bp.dialogue_language);
      const voiceLines = shotLang.isSilent
        ? ["无人声（纯画面与环境音效/BGM，无发声台词）。"]
        : charBindings.length > 0 && s.audio_narration.trim()
          ? [
              ...charBindings.map((rb) => {
                const vp = rb.asset?.voice_profile?.trim() || "自然连贯、语速明快、贴合角色性格的写实嗓音";
                return `${rb.tag}｜${vp}`;
              }),
              `对白语言：${shotLang.language}；仅引号内为实际发声台词。`,
            ]
          : s.audio_narration.trim()
            ? [
                "旁白/语音｜自然连贯、贴合视频节奏的写实解说嗓音",
                `对白语言：${shotLang.language}；仅引号内为实际发声台词。`,
              ]
            : ["无人声（无发声台词，以动作推进与环境音效为主）。"];

      const stagingLines = [
        "场景参照：以正前方主观察视角朝主体区域方向定义画面左右；核心视觉区域居于画面中央。",
        ...(s.resolvedBindings.length > 0
          ? s.resolvedBindings.map(
              (rb, i) =>
                `${rb.tag}：位于画面${i % 2 === 0 ? "中央偏左" : "中央偏右"}位置，首帧即就位，与镜头保持清晰构图距离。`,
            )
          : ["主体构图：核心视觉元素位于画面中央前侧，首帧即进入关键动态状态。"]),
        "关键道具与通路：各主体首帧已在锚点就位，视野通路清晰无遮挡。",
      ];

      const shotLines: string[] = [];
      for (let i = 0; i < subShotCount; i += 1) {
        const start = i === 0 ? 0 : Math.round((s.seconds * i) / subShotCount);
        const end = i === subShotCount - 1 ? s.seconds : Math.round((s.seconds * (i + 1)) / subShotCount);
        const activeTags =
          hasVariants && s.resolvedBindings[i]
            ? [s.resolvedBindings[i].tag]
            : s.boundTags;
        const tagsPrefix = activeTags.length > 0 ? `${activeTags.join(" ")} ` : "";
        const visualCore = stripOnscreenSubtitleDirectives((s.visual_desc || s.title).trim());
        const needsTagPrefix = activeTags.some((t) => !visualCore.includes(t));
        const visualAction = `${needsTagPrefix ? tagsPrefix : ""}${visualCore}`;
        const spokenInfo = splitSpokenLineAndGloss(s.audio_narration);
        const narrationBit = shotLang.isSilent || !spokenInfo.spoken
          ? ""
          : i === subShotCount - 1
            ? charBindings[0]
              ? `，${charBindings[0].tag}（画内，对前景方向）：“${spokenInfo.spoken}”${spokenInfo.glossSuffix}`
              : `（同期旁白/音效：“${spokenInfo.spoken}”${spokenInfo.glossSuffix}）`
            : "";

        shotLines.push(`镜头${i + 1}〔${start}–${end}秒〕：`);
        shotLines.push(`镜头位置：${s.camera_move || "中近景平视"}；主体位于画面前景视觉中心，首帧即就位。`);
        shotLines.push(`运镜：${s.camera_move || "稳定推进"}`);
        shotLines.push(`表演：${visualAction}${narrationBit}`);
      }

      const endLines =
        s.resolvedBindings.length > 0
          ? s.resolvedBindings.map(
              (rb, i) => `${rb.tag}：保持在画面${i % 2 === 0 ? "中央偏左" : "中央偏右"}结束点位，姿态自然收束。`,
            )
          : ["画面整体动作在末帧自然收束，主体清晰稳定。"];

      const block = [
        `【${s.gid}｜${s.seconds}秒｜${s.aspect}】`,
        "【画面风格与环境】",
        `${bp.style_dna || "写实高清影视质感，自然光影反差鲜明，画面材质细腻"}；沿用本场环境光源与连贯环境底噪。`,
        "【参考绑定】",
        ...bindingLines,
        "【本场空间站位】",
        ...stagingLines,
        "【人物声音】",
        ...voiceLines,
        "【逐镜画面与声音】",
        ...shotLines,
        "【结束状态】",
        ...endLines,
      ].join("\n");
      blocks.push(`\`\`\`text\n${block}\n\`\`\``);
    }
    draftToValidate = blocks.map((b) => ensureCleanFeedVisualGuard(b)).join("\n\n");
  } else {
    const skill = loadStoryboardSkillTexts();
    const targetLang = resolveDialogueLanguage(params.dialogueLanguage, bp.dialogue_language);
    const systemPrompt = [
      "你现在执行《script-to-seedance-25-multi》中的【分镜师终稿编译】唯一职责。",
      "重要工作流上下文：用户已在上一阶段完成【创意策划 → 分镜脚本审校与矫正】。请你严格基于下方【已审定创意分镜脚本】中的每一组定稿，直接编译出完全符合《script-to-seedance-25-multi (cn.34)》规范的 Seedance 2.5 提示词代码块。",
      "系统强规则：",
      "1. **组号、秒数与剧情 100% 对齐分镜**：用户指定几个组（如 G1、G2），你就输出对应的几个 `text` 代码块；每个代码块首行严格为 `【G<N>｜<该组实际秒数>秒｜<画幅>】`（组长不超过单组 30 秒容量上限）。根据每组实际秒数合理拆分为 2~4 秒紧凑子镜头（例如 25~30 秒大组拆分为 7~10 个 2.5~4 秒紧凑子镜头，15 秒组拆分为 4~6 个子镜头），时码从 `0` 无缝衔接累加到该组总秒数。",
      "2. **严格六栏 + 逐镜三行锁**：每组内依次包含 `【画面风格与环境】`、`【参考绑定】`、`【本场空间站位】`、`【人物声音】`、`【逐镜画面与声音】`、`【结束状态】`；每个子镜头严格写出 `镜头位置：` / `运镜：` / `表演：` 三行，直入动作状态、动作与台词同镜完成。",
      targetLang.isSilent
        ? "**目标对白语言约束（无对白）**：本次目标语言设为「无对白」。每组 `【人物声音】` 固定写 `无人声（纯画面与环境音效/BGM，无发声台词）。`；`【逐镜画面与声音】` 内严禁出现任何人物开口说话台词或引号对白（即便原分镜文字含台词，也必须转化为面部神态/肢体反应与环境音效/配乐）。"
        : targetLang.isForeign
          ? `**目标对白语言与中文双语审校规范（${targetLang.language}）**：
  (a) 全部栏目名（【G...】、【画面风格与环境】、【参考绑定】、【本场空间站位】、【人物声音】、【逐镜画面与声音】、【结束状态】）、【人物声音】声线描摹、「镜头位置： / 运镜： / 表演：」标签及全部画面/动作/运镜描写，**必须 100% 使用简体中文**，严禁把画面动作描写成英文或外文；
  (b) \`【人物声音】\` 内必须写明 \`对白语言：${targetLang.language}；仅引号内为实际发声台词。\`；
  (c) \`【逐镜画面与声音】\` 中所有人物发声引号 \`“...”\` **内部只能放纯正自然的 ${targetLang.language} 台词**（引号内禁止混入中文）；同时为了方便导演审校和修改，必须在每句闭引号 \`”\` 之后紧跟 \`〔译：对应中文含义〕\`（例：\`@玛丽莎-连衣裙配羊绒披肩（画内，对前景方向）：“Stop pushing her!”〔译：别推她！〕\`）。`
          : `**目标对白语言约束（中文）**：全部栏目、画面描写与引号内台词统一使用规范简体中文，\`【人物声音】\` 中声明 \`对白语言：中文；仅引号内为实际发声台词。\`。`,
      "3. **资产标签严格白名单 & 跨剧选角 & 缺失资产纯文字规则**：代码块内一切 `@标签` 必须 100% 来自下方【全局资产映射表】中的 `@参考图标签`（`【参考绑定】` 严格按 `剧本称呼｜@参考图原文件名去后缀｜本组作用` 三列排列，第一列不带 `@`，第二列必带 `@`，代码块内部不出现 `.png/.jpg`）。**严禁把未绑图的角色或场景写进 `【参考绑定】`**（例如绝不能写 `VIP包间｜无参考｜...` 或使用 `@无参考` 标签！无图角色/场景应采用纯文字描述生成：直接在 `【画面风格与环境】`、`【本场空间站位】`、`【逐镜画面与声音】` 中用具体文字描绘其外观与空间）；仅当整组没有任何已绑定的真实 `@参考图` 时，`【参考绑定】` 才单独写一行 `无参考`。当下方【本片已绑定参考资产映射表】存在角色代演关系（例如 `梅拉蒂 → @玛丽莎-连衣裙配羊绒披肩`）时，`【参考绑定】` **第一列必须保留剧本角色称呼 `梅拉蒂`，第二列必须使用映射的真实标签 `@玛丽莎-连衣裙配羊绒披肩`**，正文叙事与台词说话人统一使用 `@玛丽莎-连衣裙配羊绒披肩`，严禁捏造不存在的 `@梅拉蒂`。同一人物若同组换穿多套造型，必须在职责末尾标注互斥生效镜号区间如 `（镜头1–2）`，不要把同前缀两套图拆给两个不同人。",
      "4. **跨组站位 1:1 承接与禁词**：`G2+` 的 `【本场空间站位】` 必须严格承接上一组的 `【结束状态】`；禁用“同上一组/位置同前”、禁用“语速慢/缓”、禁用局部肤色变色词与五官扭曲词。",
      "5. **严禁画面烧录文字与字幕（Clean Feed 铁律）**：视频画面必须 100% 纯净无字！每组 `【画面风格与环境】` 必须明确注明“全程纯净无字实拍画面，严禁画面中出现任何屏幕字幕、花字、标题文字或水印”。`【逐镜画面与声音】` 与 `【结束状态】` 中**绝不允许出现**“出现字幕”“浮现字幕”“悬念字幕”“花字”“画面文字”等描写（哪怕原始分镜写了结尾悬念字幕，也必须删去并改用人物表情/眼神/运镜/音效定格收口；所有台词只能通过角色发声或画外音表达，绝不呈现在画面文字中）。",
      "6. **纯代码交付**：仅输出各组的 Markdown `text` 代码块，不要输出开场白、说明、承接总结表或多余解释。",
      "",
      "--- 以下为分镜师任务书 (agents/storyboard.md) ---",
      skill.storyboard,
      "",
      "--- 以下为提交格式与范例 (references/prompt-template.md) ---",
      skill.promptTemplate,
      "",
      "--- 以下为分组与节奏规则 (references/directing-and-pacing.md) ---",
      skill.directingPacing,
    ].join("\n");

    const shotsPromptText = shotSpecs
      .map(
        (s) =>
          [
            `### ${s.gid} | 本组实际总秒数:${s.seconds}秒 | 画幅:${s.aspect} | 推荐模式:${s.video_mode} | 标题:${s.title}`,
            `- 画面内容与核心动作(visual_desc): ${stripOnscreenSubtitleDirectives(s.visual_desc) || "（未填写）"}`,
            `- 运镜景别倾向(camera_move): ${stripOnscreenSubtitleDirectives(s.camera_move) || "稳定推进"}`,
            `- 台词/旁白/音效需求(audio_narration): ${stripOnscreenSubtitleDirectives(s.audio_narration) || "（无指定台词）"}`,
            `- 用户为本镜绑定的参考资产(boundTags): ${
              s.resolvedBindings.length > 0
                ? s.resolvedBindings
                    .map((rb) =>
                      rb.roleName && rb.roleName !== rb.tag.replace(/^@/, "")
                        ? `${rb.roleName} → ${rb.tag}`
                        : rb.tag,
                    )
                    .join("、")
                : "（未指定，如无合适库内资产则本组写 无参考）"
            }`,
          ].join("\n"),
      )
      .join("\n\n");

    let prevGroupCarryOver = "";
    if (targetGroups.length === 1) {
      const targetIdx = allGroups.findIndex((g) => g.gid === targetGroups[0].gid);
      if (targetIdx > 0 && allGroups[targetIdx - 1].prompt_text?.trim()) {
        const endSec = extractEndStateSection(allGroups[targetIdx - 1].prompt_text);
        if (endSec) {
          prevGroupCarryOver = `【上一组（${allGroups[targetIdx - 1].gid}）结束状态——本组【本场空间站位】必须 1:1 无缝承接】\n${endSec}`;
        }
      }
    }

    const boundCasting = (bp.role_casting || []).filter((rc) => Boolean(rc.asset_tag));
    const textOnlyCasting = (bp.role_casting || []).filter((rc) => !rc.asset_tag);
    const castingPromptSection = [
      boundCasting.length > 0
        ? [
            "【本片已绑定参考资产映射表（只能将这些真实 @标签 写入对应组的【参考绑定】三列）】",
            ...boundCasting.map((rc) => {
              const gidsText = rc.gids && rc.gids.length > 0 ? rc.gids.join("、") : "全片";
              return `- ${rc.role_name}（${rc.role_type}，出场：${gidsText}）→ ${ensureAtPrefix(rc.asset_tag!)}（${rc.role_desc || rc.match_reason || "已指定参考图"}）`;
            }),
          ].join("\n")
        : "",
      textOnlyCasting.length > 0
        ? [
            "【本片无参考图、采用纯文字描写的角色/场景（严禁写入【参考绑定】，仅用具体文字描写其视觉细节）】",
            ...textOnlyCasting.map((rc) => {
              const gidsText = rc.gids && rc.gids.length > 0 ? rc.gids.join("、") : "全片";
              return `- ${rc.role_name}（${rc.role_type}，出场：${gidsText}）：不绑参考图${rc.role_desc ? `，视觉定位：${rc.role_desc}` : ""}`;
            }),
          ].join("\n")
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const userPrompt = [
      `【本次规格】单组容量上限：${capacity}秒；目标画幅：${aspect}；创作大类：${category.name}`,
      targetLang.isSilent
        ? "【目标对白/配音语言】无对白（全片纯视觉/音效推进，不得出现任何开口台词或引号对话）"
        : targetLang.isForeign
          ? `【目标对白/配音语言】${targetLang.language}（提示词正文、镜头动作与站位全部用简体中文；【人物声音】写「对白语言：${targetLang.language}；仅引号内为实际发声台词。」；引号内只放纯 ${targetLang.language} 台词，并在闭引号后紧跟〔译：中文意思〕供导演审校）`
          : "【目标对白/配音语言】中文（提示词与台词全中文，【人物声音】写明「对白语言：中文；仅引号内为实际发声台词。」）",
      bp.hook ? `【前3秒核心Hook】${bp.hook}` : "",
      bp.style_dna ? `【整体视觉风格DNA】${bp.style_dna}` : "",
      `【全局资产映射表】\n${buildAssetMappingTable(readyAssets)}`,
      castingPromptSection,
      `【全剧人物固定声线表】\n${buildVoiceTable(readyAssets)}`,
      `【已审定创意分镜脚本】\n${shotsPromptText}`,
      prevGroupCarryOver,
      params.extraInstruction?.trim() ? `【用户补充提示词风格要求】\n${params.extraInstruction.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const conversation: Array<{ role: "user" | "assistant"; content: string }> = [
      { role: "user", content: userPrompt },
    ];

    const checkTempPath = path.join(epDir, "04_prompts", ".compile_check_tmp.md");
    fs.mkdirSync(path.dirname(checkTempPath), { recursive: true });

    let bestCheck: SubmitCheckResult = { errors: [], warnings: [], groups: [] };
    for (let round = 0; round < 2; round += 1) {
      const stageLabel =
        round === 0
          ? "正在按《cn.34》分镜规范编译 Seedance 提示词"
          : "校验脚本发现格式或时码瑕疵，自动精修修正中";
      sseHub.broadcast("job:progress", {
        job_id: params.jobId,
        ep_uid: params.epUid,
        stage: stageLabel,
      });

      const resp = await invokeSelectedLlm(
        params.providerId,
        systemPrompt,
        conversation,
        getRepoRoot(),
        (delta, totalChars) => {
          sseHub.broadcast("llm:stream", {
            ep_uid: params.epUid,
            job_id: params.jobId,
            stage: stageLabel,
            delta,
            totalChars,
          });
        },
      );
      usedProviderId = resp.usedProviderId;
      draftToValidate = ensureCleanFeedVisualGuard(resp.text.trim());
      conversation.push({ role: "assistant", content: draftToValidate });

      fs.writeFileSync(checkTempPath, draftToValidate, "utf-8");
      bestCheck = await runSubmitCheck(checkTempPath, capacity, undefined, manifestPath);
      if (bestCheck.errors.length === 0) break;

      if (round < 1) {
        conversation.push({
          role: "user",
          content: [
            "校验脚本 `submit_check.py` 检测到以下客观错误，请严格修复并重新完整输出目标组的 ```text 代码块：",
            JSON.stringify(bestCheck.errors, null, 2),
          ].join("\n"),
        });
      }
    }
    try {
      if (fs.existsSync(checkTempPath)) fs.unlinkSync(checkTempPath);
    } catch {
      // ignore cleanup error
    }
  }

  // Run deterministic submit_check validation on final candidate blocks (also validates dryRun!)
  const checkFile = path.join(epDir, "04_prompts", ".compile_final_check.md");
  fs.mkdirSync(path.dirname(checkFile), { recursive: true });
  fs.writeFileSync(checkFile, draftToValidate, "utf-8");
  const check = await runSubmitCheck(checkFile, capacity, undefined, manifestPath);
  try {
    if (fs.existsSync(checkFile)) fs.unlinkSync(checkFile);
  } catch {
    // ignore cleanup error
  }

  const parsedDraft = parseDraftMarkdown(draftToValidate, capacity, readyAssets);
  if (parsedDraft.groups.length === 0) {
    throw new Error(
      check.errors[0] || "大模型未返回标准 Seedance 提示词代码块（缺少【G1｜秒数｜画幅】结构）",
    );
  }

  const compiledSpecsMap = new Map(shotSpecs.map((s) => [s.gid, s]));
  const parsedByGid = new Map(parsedDraft.groups.map((pg) => [pg.gid, pg]));

  const updateGroupStmt = db.prepare(
    `UPDATE draw_groups SET
       seconds = ?,
       aspect = ?,
       video_mode = ?,
       bindings_json = ?,
       shots_json = ?,
       prompt_text = ?,
       h_group = ?,
       signals_json = ?,
       status = 'LOCKED',
       human_locked = 1,
       updated_at = CURRENT_TIMESTAMP
     WHERE group_uid = ?`,
  );

  let compiledCount = 0;

  const runTx = db.transaction(() => {
    const nextBeats: CreativeBeat[] = [];
    for (let idx = 0; idx < allGroups.length; idx += 1) {
      const g = allGroups[idx];
      const prevBeat = beatMap.get(g.gid);
      const spec = compiledSpecsMap.get(g.gid);
      const parsedGroup =
        spec
          ? parsedByGid.get(g.gid) ||
            (targetGroups.length === 1 && parsedDraft.groups.length === 1 ? parsedDraft.groups[0] : undefined)
          : undefined;

      if (spec && parsedGroup) {
        compiledCount += 1;
        const resolvedBindings: GroupBinding[] = parsedGroup.bindings
          .filter((b) => {
            const bare = (b.tag || "").replace(/^@+/, "").trim();
            return bare !== "" && bare !== "无参考" && b.name?.trim() !== "无参考";
          })
          .map((b) => {
            const existingB = spec.bindings.find((eb) => eb.tag === b.tag || eb.asset_uid === b.asset_uid);
            const matched = (b.asset_uid ? assetByUid.get(b.asset_uid) : undefined) || assetByTag.get(b.tag);
            return {
              name: b.name || b.tag.replace(/^@/, ""),
              tag: b.tag,
              duty: b.duty || existingB?.duty || matched?.category || "参考",
              file: matched?.rel_path ? path.basename(matched.rel_path) : existingB?.file || b.file,
              asset_uid: matched?.asset_uid || existingB?.asset_uid || b.asset_uid,
              file_md5: matched?.file_md5 || existingB?.file_md5 || b.file_md5,
              missing: !matched && !b.asset_uid && !existingB?.asset_uid,
            };
          });
        const mergedTags = Array.from(new Set(resolvedBindings.map((rb) => rb.tag))).slice(0, 8);
        const groupErrors = check.errors
          .filter((err) => err.startsWith(g.gid) || err.includes(`${g.gid}：`) || err.includes(`${g.gid}-`))
          .map((msg) => ({ code: "ERR_SUBMIT_CHECK", level: "error", group: g.gid, msg }));

        const nextSeconds = Math.max(4, Math.min(capacity, Math.round(parsedGroup.seconds) || g.seconds));
        const mode: VideoGenMode = spec.video_mode || "multimodal_ref";
        const hGroup = computeStringMd5(`${parsedGroup.promptClean}||${nextSeconds}||${mode}`);

        updateGroupStmt.run(
          nextSeconds,
          parsedGroup.aspect || g.aspect,
          mode,
          JSON.stringify(resolvedBindings),
          JSON.stringify(parsedGroup.shots),
          parsedGroup.promptClean,
          hGroup,
          JSON.stringify(groupErrors),
          g.group_uid,
        );

        nextBeats.push({
          gid: g.gid,
          seconds: nextSeconds,
          title: spec.title,
          visual_desc: spec.visual_desc,
          camera_move: spec.camera_move,
          audio_narration: spec.audio_narration,
          keyframe_prompt: prevBeat?.keyframe_prompt || "",
          video_prompt: parsedGroup.promptClean,
          bound_asset_tags: mergedTags,
          recommended_video_mode: mode,
        });
      } else if (prevBeat) {
        nextBeats.push(prevBeat);
      } else {
        let pShots: ParsedShot[] = [];
        try {
          pShots = JSON.parse(g.shots_json || "[]") as ParsedShot[];
        } catch {
          pShots = [];
        }
        nextBeats.push({
          gid: g.gid,
          seconds: g.seconds,
          title: pShots[0]?.position || g.gid,
          visual_desc: pShots[0]?.performance || "",
          camera_move: pShots[0]?.camera || "稳定推进",
          audio_narration: pShots[0]?.lines?.join(" ") || "",
          keyframe_prompt: "",
          video_prompt: g.prompt_text || "",
          bound_asset_tags: [],
          recommended_video_mode: g.video_mode || "multimodal_ref",
        });
      }
    }

    const allPromptsReady = rewriteEpisodePromptsDraftFile(db, epDir, ep.ep_uid, ep.episode_id);

    const savedLang = resolveDialogueLanguage(params.dialogueLanguage, bp.dialogue_language).language;
    const nextBp: CreativeBlueprint = {
      ...bp,
      dialogue_language: savedLang,
      stage: allPromptsReady ? "PROMPTS_READY" : "STORYBOARD_DRAFT",
      prompts_compiled_at: allPromptsReady ? new Date().toISOString() : bp.prompts_compiled_at,
      beats: nextBeats,
    };

    db.prepare(
      `UPDATE episodes SET
         blueprint_json = ?,
         current_gate = CASE WHEN ? = 1 THEN 'STAGE_2_PROMPTS_LOCKED' ELSE current_gate END,
         updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid = ?`,
    ).run(JSON.stringify(nextBp), allPromptsReady ? 1 : 0, ep.ep_uid);
  });

  runTx();
  invalidateEpisodeDirtyCache(ep.ep_uid);
  recomputeEpisodeDirtyState(db, ep.ep_uid);
  writeEpisodeStateSnapshot(db, ep.ep_uid);
  sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
  sseHub.broadcast("episodes:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });

  const updatedEp = db.prepare("SELECT blueprint_json FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as {
    blueprint_json: string;
  };
  const updatedGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];

  return {
    usedProviderId,
    compiledCount,
    check,
    blueprint: JSON.parse(updatedEp.blueprint_json) as CreativeBlueprint,
    groups: updatedGroups,
  };
}

function rewriteEpisodePromptsDraftFile(
  db: StudioDb,
  epDir: string,
  epUid: string,
  episodeId: string,
): boolean {
  const latestGroups = db
    .prepare("SELECT gid, prompt_text FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(epUid) as Array<{ gid: string; prompt_text: string }>;
  const allPromptsReady = latestGroups.length > 0 && latestGroups.every((lg) => Boolean(lg.prompt_text?.trim()));
  const fullDraftContent = latestGroups
    .filter((lg) => Boolean(lg.prompt_text?.trim()))
    .map((lg) => `\`\`\`text\n${stripOuterFences(lg.prompt_text)}\n\`\`\``)
    .join("\n\n");
  if (fullDraftContent) {
    const draftPath = resolveEpisodeFile(epDir, episodeId, "prompts_draft");
    fs.mkdirSync(path.dirname(draftPath), { recursive: true });
    fs.writeFileSync(draftPath, fullDraftContent, "utf-8");
  }
  return allPromptsReady;
}

export function stripEpisodePromptGlosses(
  db: StudioDb,
  epUid: string,
  gids?: string[],
): {
  ok: true;
  updatedGroupsCount: number;
  removedGlossCount: number;
  groups: DrawGroupRow[];
} {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const epDir = getEpisodeDir(proj, ep.episode_id);
  const allGroups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];
  const gidFilter = gids && gids.length > 0 ? new Set(gids) : null;

  let updatedGroupsCount = 0;
  let removedGlossCount = 0;
  const cleanedByGid = new Map<string, string>();

  const updateStmt = db.prepare(
    "UPDATE draw_groups SET prompt_text = ?, h_group = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
  );

  const runTx = db.transaction(() => {
    for (const g of allGroups) {
      if (gidFilter && !gidFilter.has(g.gid)) continue;
      const glossCount = countPromptDialogueGlosses(g.prompt_text || "");
      if (glossCount <= 0) continue;
      const cleaned = stripPromptDialogueGlosses(g.prompt_text);
      const nextHash = computeStringMd5(`${cleaned}||${g.seconds}||${g.video_mode || "multimodal_ref"}`);
      updateStmt.run(cleaned, nextHash, g.group_uid);
      cleanedByGid.set(g.gid, cleaned);
      updatedGroupsCount += 1;
      removedGlossCount += glossCount;
    }

    if (updatedGroupsCount > 0) {
      rewriteEpisodePromptsDraftFile(db, epDir, ep.ep_uid, ep.episode_id);
      if (ep.blueprint_json) {
        try {
          const bp = JSON.parse(ep.blueprint_json) as CreativeBlueprint;
          if (Array.isArray(bp.beats)) {
            bp.beats = bp.beats.map((b) =>
              cleanedByGid.has(b.gid) ? { ...b, video_prompt: cleanedByGid.get(b.gid)! } : b,
            );
            db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
              JSON.stringify(bp),
              ep.ep_uid,
            );
          }
        } catch {
          // ignore malformed blueprint JSON
        }
      }
    }
  });

  runTx();

  if (updatedGroupsCount > 0) {
    invalidateEpisodeDirtyCache(ep.ep_uid);
    writeEpisodeStateSnapshot(db, ep.ep_uid);
    sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
    sseHub.broadcast("episodes:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
  }

  const groups = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
    .all(ep.ep_uid) as DrawGroupRow[];

  return { ok: true, updatedGroupsCount, removedGlossCount, groups };
}

export async function generateShotMissingAsset(
  db: StudioDb,
  params: {
    epUid: string;
    gid: string;
    kind: "scene" | "staging";
    customPrompt?: string;
    engine?: "auto" | "ark_seedream" | "dreamina_cli";
    providerId?: string;
    dryRun?: boolean;
    jobId?: string;
  },
): Promise<{
  ok: true;
  asset: AssetRow;
  group: DrawGroupRow;
  blueprint: CreativeBlueprint;
  usedEngine: "ark_seedream" | "dreamina_cli" | "dry_run";
}> {
  const ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid) as EpisodeRow | undefined;
  if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);

  const group = db
    .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? AND gid = ?")
    .get(ep.ep_uid, params.gid) as DrawGroupRow | undefined;
  if (!group) throw new Error(`未找到镜头 ${params.gid}`);

  let bp: CreativeBlueprint = {
    category_id: ep.category_id || "drama_promo",
    source_type: (ep.source_type === "DRAMA_EPISODE" ? "MANUAL_BRIEF" : ep.source_type) || "MANUAL_BRIEF",
    title: ep.title || ep.episode_id,
    hook: "",
    style_dna: "",
    beats: [],
  };
  if (ep.blueprint_json) {
    try {
      bp = { ...bp, ...(JSON.parse(ep.blueprint_json) as Partial<CreativeBlueprint>) };
    } catch {
      // ignore invalid JSON
    }
  }
  const ratio = group.aspect || proj.aspect_ratio || "9:16";
  let existingBindings: GroupBinding[] = [];
  try {
    existingBindings = JSON.parse(group.bindings_json || "[]") as GroupBinding[];
  } catch {
    existingBindings = [];
  }

  let prompt = (params.customPrompt || "").trim();
  if (!prompt) {
    sseHub.broadcast("job:progress", {
      job_id: params.jobId,
      ep_uid: ep.ep_uid,
      project_code: proj.project_code,
      stage: `AI 正在为 ${group.gid} 提炼纯净单图提示词...`,
    });
    const drafted = await draftAssetGenerationPrompt(db, {
      epUid: ep.ep_uid,
      targetType: params.kind === "staging" ? "shot_staging" : "shot_scene",
      gid: group.gid,
      providerId: params.providerId,
      dryRun: params.dryRun,
    });
    prompt = drafted.prompt;
  }

  const stamp = Date.now().toString().slice(-5);
  const tagBase =
    params.kind === "scene"
      ? `${ep.episode_id}_${group.gid}_场景_${stamp}`
      : `${ep.episode_id}_${group.gid}_首帧站位_${stamp}`;

  const parentUids =
    params.kind === "staging"
      ? existingBindings.map((b) => b.asset_uid).filter((u): u is string => Boolean(u))
      : [];

  let generatedAsset: AssetRow;
  let usedEngine: "ark_seedream" | "dreamina_cli" | "dry_run" = "dry_run";

  if (params.dryRun) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opentake_shot_asset_"));
    const tmpFile = path.join(tmpDir, `${tagBase}.png`);
    try {
      const tinyPng =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      fs.writeFileSync(tmpFile, Buffer.from(tinyPng, "base64"));
      const reg = registerAssetFile(db, {
        project_code: proj.project_code,
        episode_id: null,
        category: "scene",
        asset_layer: "derived",
        parent_asset_uids: parentUids,
        remix_mode: params.kind === "staging" && parentUids.length > 0 ? "keyframe_staging" : "t2i",
        remix_prompt: prompt,
        tag_name: `@${tagBase}`,
        script_alias: tagBase,
        filename: `${tagBase}.png`,
        sourceFilePath: tmpFile,
      });
      generatedAsset = reg.asset;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    const remixRes = await remixAssetWithDreamina(db, {
      projectCode: proj.project_code,
      episodeId: null,
      remixMode: params.kind === "staging" && parentUids.length > 0 ? "keyframe_staging" : "t2i",
      parentAssetUids: parentUids,
      prompt,
      targetCategory: "scene",
      tagName: tagBase,
      ratio,
      resolution: "1.5K",
      engine: params.engine,
      jobId: params.jobId,
    });
    generatedAsset = remixRes.asset;
    usedEngine = remixRes.usedEngine || "dreamina_cli";
  }

  const newTag = ensureAtPrefix(generatedAsset.tag_name);
  const filteredBindings = existingBindings.filter(
    (b) => b.asset_uid !== generatedAsset.asset_uid && ensureAtPrefix(b.tag) !== newTag,
  );
  const nextBindings: GroupBinding[] = [
    ...filteredBindings,
    {
      name: params.kind === "scene" ? `${group.gid}场景` : `${group.gid}首帧站位`,
      tag: newTag,
      duty: params.kind === "scene" ? "本镜场景与光影参考" : "本镜首帧空间站位定妆参考",
      file: generatedAsset.rel_path ? path.basename(generatedAsset.rel_path) : undefined,
      asset_uid: generatedAsset.asset_uid,
      file_md5: generatedAsset.file_md5,
      missing: false,
    },
  ];

  db.prepare(
    "UPDATE draw_groups SET bindings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE group_uid = ?",
  ).run(JSON.stringify(nextBindings), group.group_uid);

  const nextBeats = (bp.beats || []).map((b) =>
    b.gid === group.gid
      ? {
          ...b,
          bound_asset_tags: [...new Set([...(b.bound_asset_tags || []), newTag])],
        }
      : b,
  );
  const nextBp: CreativeBlueprint = { ...bp, beats: nextBeats };
  db.prepare("UPDATE episodes SET blueprint_json = ?, updated_at = CURRENT_TIMESTAMP WHERE ep_uid = ?").run(
    JSON.stringify(nextBp),
    ep.ep_uid,
  );

  invalidateEpisodeDirtyCache(ep.ep_uid);
  recomputeEpisodeDirtyState(db, ep.ep_uid);
  writeEpisodeStateSnapshot(db, ep.ep_uid);
  sseHub.broadcast("assets:updated", { project_code: proj.project_code });
  sseHub.broadcast("prompts:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });
  sseHub.broadcast("episodes:updated", { ep_uid: ep.ep_uid, project_code: proj.project_code });

  const updatedGroup = db
    .prepare("SELECT * FROM draw_groups WHERE group_uid = ?")
    .get(group.group_uid) as DrawGroupRow;

  return {
    ok: true,
    asset: generatedAsset,
    group: updatedGroup,
    blueprint: nextBp,
    usedEngine,
  };
}

export interface RemixFromTemplateParams {
  templateUid: string;
  epUid?: string;
  projectCode?: string;
  mode?: "slot_swap" | "ai_remix";
  slotMapping?: Record<string, string>;
  scriptEpisodeNums?: number[];
  scriptText?: string;
  selectedAssetUids?: string[];
  customBrief?: string;
  title?: string;
  dialogueLanguage?: string;
  storyboardOnly?: boolean;
  dryRun?: boolean;
  providerId?: string;
  jobId?: string;
}

function replaceTagTokens(text: string, tagSwapMap: Map<string, string>): string {
  let out = text || "";
  for (const [oldTag, newTag] of tagSwapMap.entries()) {
    const cleanOld = oldTag.replace(/^@/, "").trim();
    const cleanNew = newTag.replace(/^@/, "").trim();
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) continue;
    out = out.split(`@${cleanOld}`).join(`@${cleanNew}`);
    if (cleanOld.length >= 2) {
      out = out.split(cleanOld).join(cleanNew);
    }
  }
  return out;
}

export async function remixEpisodeFromTemplate(
  db: StudioDb,
  params: RemixFromTemplateParams,
): Promise<{
  episode: EpisodeRow;
  blueprint: CreativeBlueprint;
  groups: DrawGroupRow[];
  usedProviderId: string;
  template: CreativeTemplateRow;
}> {
  const tmpl = db
    .prepare("SELECT * FROM creative_templates WHERE template_uid = ?")
    .get(params.templateUid) as CreativeTemplateRow | undefined;
  if (!tmpl) throw new Error(`未找到模板 ${params.templateUid}`);

  const tplBp = JSON.parse(tmpl.blueprint_json) as CreativeBlueprint;
  if (!tplBp.beats || tplBp.beats.length === 0) {
    throw new Error("模板不包含可用分镜节拍，无法进行二创");
  }

  const mode = params.mode === "slot_swap" ? "slot_swap" : "ai_remix";
  const storyboardOnly = params.storyboardOnly !== false;
  const scriptEpNums = (params.scriptEpisodeNums || [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  const rawScriptText = (params.scriptText || "").trim();
  const hasScriptContext = scriptEpNums.length > 0 || rawScriptText.length > 0;
  // Respect episodes.source_type SQLite CHECK constraint:
  // ('VIDEO_REMIX', 'SCRIPT_EXTEND', 'MANUAL_BRIEF', 'DRAMA_EPISODE')
  const validSourceType: CreativeSourceType = hasScriptContext ? "SCRIPT_EXTEND" : "MANUAL_BRIEF";

  let ep: EpisodeRow | undefined;
  let proj: ProjectRow | undefined;
  if (params.epUid?.trim()) {
    ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(params.epUid.trim()) as EpisodeRow | undefined;
    if (!ep) throw new Error(`未找到创意单 ${params.epUid}`);
    proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(ep.project_code) as ProjectRow | undefined;
    if (!proj) throw new Error(`未找到项目 ${ep.project_code}`);
    db.prepare(
      `UPDATE episodes
       SET template_id = ?, source_type = ?, category_id = ?,
           title = COALESCE(NULLIF(?, ''), title),
           updated_at = CURRENT_TIMESTAMP
       WHERE ep_uid = ?`,
    ).run(
      tmpl.template_uid,
      validSourceType,
      tplBp.category_id || tmpl.category_id || ep.category_id,
      (params.title || "").trim(),
      ep.ep_uid,
    );
    ep = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as EpisodeRow;
  } else {
    const projectCode = (params.projectCode || "").trim();
    if (!projectCode) throw new Error("必须提供 epUid 或 projectCode");
    proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
    if (!proj) throw new Error(`未找到项目 ${projectCode}`);
    ep = createCreativeItem(db, proj.project_code, {
      title: (params.title || "").trim() || `${tmpl.name} · 模板二创`,
      category_id: tplBp.category_id || tmpl.category_id || proj.default_category || "drama_promo",
      source_type: validSourceType,
      template_id: tmpl.template_uid,
      brief_text: (params.customBrief || "").trim() || tmpl.description || tplBp.hook || "",
    });
  }

  const availableAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND (episode_id IS NULL OR episode_id = ?) AND status = 'READY'")
    .all(proj.project_code, ep.episode_id) as AssetRow[];
  const assetByTag = new Map<string, AssetRow>();
  const assetByUid = new Map<string, AssetRow>();
  for (const a of availableAssets) {
    assetByUid.set(a.asset_uid, a);
    const bare = a.tag_name.replace(/^@/, "").trim();
    if (!assetByTag.has(a.tag_name) || a.episode_id !== null) {
      assetByTag.set(a.tag_name, a);
    }
    if (bare && (!assetByTag.has(bare) || a.episode_id !== null)) {
      assetByTag.set(bare, a);
    }
  }

  const selectedAssetSet = new Set((params.selectedAssetUids || []).filter(Boolean));
  const selectedAssets = availableAssets.filter((a) => selectedAssetSet.has(a.asset_uid));
  const promptAssets = selectedAssets.length > 0 ? selectedAssets : availableAssets;

  // Build normalized tagSwapMap from slotMapping (keys may be slot name OR default_tag)
  const slotToTargetTag = new Map<string, string>();
  const tagSwapMap = new Map<string, string>();
  for (const [k, rawTarget] of Object.entries(params.slotMapping || {})) {
    const cleanTarget = String(rawTarget || "").replace(/^@/, "").trim();
    if (!cleanTarget) continue;
    const cleanKey = k.trim();
    slotToTargetTag.set(cleanKey, cleanTarget);
    const cleanKeyNoPrefix = cleanKey.replace(/^(角色|场景|商品|道具|资产):/, "").replace(/^@/, "").trim();
    if (cleanKeyNoPrefix) tagSwapMap.set(cleanKeyNoPrefix, cleanTarget);
    const matchedSlot = (tplBp.replaceable_slots || []).find(
      (s) => s.slot === cleanKey || s.default_tag === cleanKeyNoPrefix,
    );
    if (matchedSlot?.default_tag) {
      tagSwapMap.set(matchedSlot.default_tag.replace(/^@/, "").trim(), cleanTarget);
    }
  }

  const scriptSection =
    scriptEpNums.length > 0
      ? buildSelectedEpisodesPromptText(db, proj.project_code, scriptEpNums, 10000).trim()
      : "";
  const combinedScript = [scriptSection, rawScriptText].filter(Boolean).join("\n\n").trim();
  const dialogueLangInfo = resolveDialogueLanguage(params.dialogueLanguage || tplBp.dialogue_language || "中文");
  const dialogueLanguage = dialogueLangInfo.language;

  if (mode === "slot_swap") {
    const remappedBeats: CreativeBeat[] = tplBp.beats.map((b, idx) => {
      const gid = b.gid || `G${idx + 1}`;
      const boundTags = [
        ...new Set(
          (b.bound_asset_tags || [])
            .map((t) => {
              const clean = String(t || "").replace(/^@/, "").trim();
              return tagSwapMap.get(clean) || clean;
            })
            .filter(Boolean),
        ),
      ];
      for (const a of selectedAssets) {
        const bareSel = a.tag_name.replace(/^@/, "").trim();
        if (bareSel && !boundTags.includes(bareSel) && !boundTags.includes(a.tag_name) && idx === 0) {
          boundTags.push(bareSel);
        }
      }
      return {
        ...b,
        gid,
        visual_desc: replaceTagTokens(b.visual_desc || "", tagSwapMap),
        audio_narration: replaceTagTokens(b.audio_narration || "", tagSwapMap),
        keyframe_prompt: storyboardOnly
          ? ""
          : replaceTagTokens(b.keyframe_prompt || b.visual_desc || "", tagSwapMap),
        bound_asset_tags: boundTags,
      };
    });

    const rebuiltCasting: RoleCastingEntry[] = [];
    for (const s of tplBp.replaceable_slots || []) {
      const defTag = (s.default_tag || "").replace(/^@/, "").trim();
      const targetTag = slotToTargetTag.get(s.slot) || (defTag ? tagSwapMap.get(defTag) : undefined) || defTag;
      const matched = targetTag ? assetByTag.get(targetTag) : undefined;
      const matchedGids = remappedBeats
        .filter((bt) => (bt.bound_asset_tags || []).includes(targetTag))
        .map((bt) => bt.gid);
      const inferredType: RoleCastingEntry["role_type"] = s.slot.startsWith("场景:")
        ? "scene"
        : s.slot.startsWith("商品:")
          ? "product"
          : s.slot.startsWith("道具:")
            ? "prop"
            : "character";
      rebuiltCasting.push({
        role_name: s.slot.replace(/^(角色|场景|商品|道具|资产):/, "").trim() || targetTag || "角色",
        role_type: inferredType,
        role_desc: s.role,
        gids: matchedGids.length > 0 ? matchedGids : [remappedBeats[0]?.gid || "G1"],
        asset_uid: matched?.asset_uid ?? null,
        asset_tag: matched?.tag_name || (targetTag || null),
        match_source: matched ? "manual" : "unmatched",
        confidence: matched ? 1 : 0,
      });
    }

    const nextBp: CreativeBlueprint = {
      ...tplBp,
      category_id: tplBp.category_id || tmpl.category_id || ep.category_id,
      source_type: validSourceType,
      title: (params.title || "").trim() || replaceTagTokens(tplBp.title || tmpl.name, tagSwapMap),
      hook: replaceTagTokens(tplBp.hook || "", tagSwapMap),
      style_dna: replaceTagTokens(tplBp.style_dna || "", tagSwapMap),
      dialogue_language: dialogueLanguage,
      brief_text: (params.customBrief || "").trim() || tplBp.brief_text || tmpl.description,
      stage: storyboardOnly ? "STORYBOARD_DRAFT" : "PROMPTS_READY",
      selected_episode_nums: scriptEpNums.length > 0 ? scriptEpNums : undefined,
      role_casting:
        rebuiltCasting.length > 0 ? rebuiltCasting : detectExactNameCasting(remappedBeats, availableAssets),
      beats: remappedBeats,
    };

    const saved = saveBlueprintAndGroups(db, ep.ep_uid, nextBp, { storyboardOnly });
    sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: ep.ep_uid });
    sseHub.broadcast("templates:updated", { template_uid: tmpl.template_uid });
    const latestEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as EpisodeRow;
    return {
      episode: latestEp,
      blueprint: saved.blueprint,
      groups: saved.groups,
      usedProviderId: "local_slot_swap",
      template: tmpl,
    };
  }

  // mode === "ai_remix": 爆款模板节奏骨架 × 剧本剧情 × 资产库深度融合二创
  const category = getCreativeCategory(tplBp.category_id || tmpl.category_id || ep.category_id);
  const assetTable = buildAssetMappingTable(promptAssets);
  const slotLines =
    (tplBp.replaceable_slots || []).length > 0
      ? (tplBp.replaceable_slots || [])
          .map((s) => {
            const mapped =
              slotToTargetTag.get(s.slot) ||
              (s.default_tag ? tagSwapMap.get(s.default_tag) : undefined) ||
              s.default_tag ||
              "待选资产";
            return `- ${s.slot} (${s.role}) => 目标资产 @${mapped}`;
          })
          .join("\n")
      : "- 若未指定槽位，请从下方可用资产表自动挑选最契合剧情的人物/场景/商品并绑定 `@资产名`";

  const beatSkeleton = tplBp.beats
    .map(
      (b, i) =>
        `${b.gid || `G${i + 1}`} (${b.seconds || 25}s) | 标题:${b.title} | 运镜:${b.camera_move || "稳推"}\n画面节奏:${b.visual_desc}\n原对白/节奏:${b.audio_narration || "无"}`,
    )
    .join("\n---\n");

  let usedProviderId = "dry_run";
  let parsed: Record<string, unknown> = {};

  if (params.dryRun) {
    const firstTag = (
      selectedAssets[0]?.tag_name ||
      [...tagSwapMap.values()][0] ||
      availableAssets[0]?.tag_name ||
      ""
    )
      .replace(/^@+/, "")
      .trim();
    const scriptHint = combinedScript
      ? combinedScript.replace(/\s+/g, " ").slice(0, 120)
      : params.customBrief?.trim() || tplBp.hook || tmpl.description;
    parsed = {
      title: (params.title || "").trim() || `${tmpl.name}·二创版`,
      hook: `${replaceTagTokens(tplBp.hook || "", tagSwapMap)} · 结合新剧情切入：${scriptHint.slice(0, 48)}`,
      style_dna: tplBp.style_dna || "高情绪短剧电影质感、强钩子节奏",
      target_total_seconds:
        tplBp.target_total_seconds || tplBp.beats.reduce((sum, b) => sum + (Number(b.seconds) || 25), 0),
      beats: tplBp.beats.map((b, idx) => {
        const mappedTags = [
          ...new Set(
            (b.bound_asset_tags || [])
              .map((t) => {
                const bare = String(t || "").replace(/^@+/, "").trim();
                return (tagSwapMap.get(bare) || bare).replace(/^@+/, "").trim();
              })
              .concat(firstTag ? [firstTag] : [])
              .filter(Boolean),
          ),
        ];
        const tagMention = mappedTags.map((t) => `@${t.replace(/^@+/, "")}`).join(" ");
        return {
          gid: b.gid || `G${idx + 1}`,
          seconds: Math.max(category.default_shot_seconds >= 25 ? 25 : 4, Number(b.seconds) || 25),
          title: `${b.title || `镜头 ${idx + 1}`}（二创）`,
          visual_desc: `${tagMention ? `${tagMention} ` : ""}${replaceTagTokens(b.visual_desc || "", tagSwapMap)}；结合剧情线索：${scriptHint.slice(0, 70)}`.trim(),
          camera_move: b.camera_move || "稳定推进特写",
          audio_narration: b.audio_narration || `（${dialogueLanguage}对白）${scriptHint.slice(0, 36)}`,
          bound_asset_tags: mappedTags,
        };
      }),
    };
  } else {
    const systemPrompt = [
      "你是魔光 AI 的顶级爆款短剧与创意视频导演，精通【结构复用 + 剧情重构】的爆款模板二创方法。",
      `当前创作大类：${category.name} (${category.id})`,
      `目标对白语言：${dialogueLanguage}`,
      "你的任务是严格保留爆款模板的【前3秒强钩子结构、情绪翻转节奏、每镜时长与镜头语言骨架】，",
      "但把人物关系、故事剧情、核心卖点/台词冲突，完整改写为用户提供的【剧本选集剧情 + 选定资产库 @标签】。",
      "严格输出单一 JSON 对象（不要输出 Markdown 代码块以外多余废话），Schema：",
      JSON.stringify(
        {
          title: "二创成片标题",
          hook: "前3秒核心吸睛钩子（中文导演描述）",
          style_dna: "延续并微调的视觉风格基因",
          target_total_seconds: tplBp.target_total_seconds || 25,
          role_casting: [
            {
              role_name: "剧中角色或物品名称",
              role_type: "character | scene | product | prop",
              role_desc: "一句话外貌或功能定位",
              asset_tag: "匹配的可用资产名（不带@，未匹配可留空）",
              gids: ["G1"],
            },
          ],
          beats: [
            {
              gid: "G1",
              seconds: Math.max(25, Number(tplBp.beats[0]?.seconds) || 25),
              title: "镜头标题",
              visual_desc: "融合模板构图节奏与新剧情动作细节的画面描述（引用 @资产标签）",
              camera_move: "运镜调度描述",
              audio_narration: `使用 ${dialogueLanguage} 编写的核心台词/旁白/音效节奏`,
              bound_asset_tags: ["资产名（不带@）"],
            },
          ],
        },
        null,
        2,
      ),
    ].join("\n");

    const userPrompt = [
      `## 1. 爆款模板骨架《${tmpl.name}》`,
      `原始 Hook：${tplBp.hook || "无"}`,
      `原始风格 DNA：${tplBp.style_dna || "无"}`,
      `模板槽位映射指令：\n${slotLines}`,
      `原始分镜节拍骨架：\n${beatSkeleton}`,
      "",
      `## 2. 本次融合的剧本剧情`,
      combinedScript || "（用户未勾选剧本分集，请围绕爆款骨架与选定资产/补充创意自主深化戏剧冲突）",
      "",
      `## 3. 补充创意要求`,
      params.customBrief?.trim() || "紧贴爆款节奏与反转力度，确保开场前3秒高能抓人。",
      "",
      `## 4. 项目可用资产库（仅引用下表真实存在的标签，无匹配则在 role_casting 中留空以便 AI 补图）`,
      assetTable || "（当前项目暂无可用资产）",
    ].join("\n");

    const res = await invokeSelectedLlm(
      params.providerId,
      systemPrompt,
      [{ role: "user", content: userPrompt }],
      getRepoRoot(),
    );
    usedProviderId = res.usedProviderId;
    parsed = extractJsonObject(res.text);
  }

  const rawBeats = Array.isArray(parsed.beats) ? (parsed.beats as Array<Record<string, unknown>>) : [];
  if (rawBeats.length === 0) {
    throw new Error("AI 模板二创未生成有效 beats，请重试或切换大模型引擎");
  }

  const nextBeats: CreativeBeat[] = rawBeats.map((b, idx) => {
    const orig = tplBp.beats[idx];
    const minBeatSec = category.default_shot_seconds >= 25 ? 25 : 4;
    const rawSec = Number(b.seconds) || Number(orig?.seconds) || category.default_shot_seconds || 25;
    const cleanTags = Array.isArray(b.bound_asset_tags)
      ? b.bound_asset_tags.map((t) => String(t || "").replace(/^@/, "").trim()).filter(Boolean)
      : [];
    return {
      gid: String(b.gid || orig?.gid || `G${idx + 1}`),
      seconds: Math.max(minBeatSec, Math.min(30, Math.round(rawSec))),
      title: String(b.title || orig?.title || `镜头 ${idx + 1}`).trim(),
      visual_desc: String(b.visual_desc || orig?.visual_desc || "").trim(),
      camera_move: String(b.camera_move || orig?.camera_move || "稳定推进").trim(),
      audio_narration: String(b.audio_narration || orig?.audio_narration || "").trim(),
      keyframe_prompt: storyboardOnly ? "" : String(b.keyframe_prompt || b.visual_desc || "").trim(),
      video_prompt: storyboardOnly ? "" : String(b.video_prompt || orig?.video_prompt || b.visual_desc || "").trim(),
      recommended_video_mode: orig?.recommended_video_mode || category.default_video_mode,
      bound_asset_tags: cleanTags,
    };
  });

  const rawCasting = Array.isArray(parsed.role_casting)
    ? (parsed.role_casting as Array<Record<string, unknown>>)
    : [];
  const nextCasting: RoleCastingEntry[] = rawCasting
    .filter((r) => typeof r?.role_name === "string" && r.role_name.trim())
    .map((r) => {
      const requestedTag = String(r.asset_tag || "").replace(/^@/, "").trim();
      const matched = requestedTag ? assetByTag.get(requestedTag) : undefined;
      const rt = r.role_type === "scene" || r.role_type === "product" || r.role_type === "prop"
        ? r.role_type
        : "character";
      return {
        role_name: String(r.role_name).trim(),
        role_type: rt,
        role_desc: typeof r.role_desc === "string" ? r.role_desc.trim() : undefined,
        gids: Array.isArray(r.gids) ? r.gids.map((g) => String(g)) : [nextBeats[0]?.gid || "G1"],
        asset_uid: matched?.asset_uid ?? null,
        asset_tag: matched?.tag_name || (requestedTag || null),
        match_source: matched ? "ai_semantic" : "unmatched",
        confidence: matched ? 0.9 : 0,
      };
    });

  const nextBp: CreativeBlueprint = {
    category_id: tplBp.category_id || tmpl.category_id || ep.category_id,
    source_type: validSourceType,
    title: String(parsed.title || params.title || `${tmpl.name} · 二创`).trim(),
    hook: String(parsed.hook || tplBp.hook || "").trim(),
    style_dna: String(parsed.style_dna || tplBp.style_dna || "").trim(),
    dialogue_language: dialogueLanguage,
    brief_text: (params.customBrief || "").trim() || tplBp.brief_text || tmpl.description,
    target_total_seconds:
      Number(parsed.target_total_seconds) ||
      nextBeats.reduce((sum, bt) => sum + (Number(bt.seconds) || 25), 0),
    replaceable_slots: tplBp.replaceable_slots,
    selected_episode_nums: scriptEpNums.length > 0 ? scriptEpNums : undefined,
    script_source_text: rawScriptText || undefined,
    stage: storyboardOnly ? "STORYBOARD_DRAFT" : "PROMPTS_READY",
    role_casting:
      nextCasting.length > 0 ? nextCasting : detectExactNameCasting(nextBeats, availableAssets),
    beats: nextBeats,
  };

  const saved = saveBlueprintAndGroups(db, ep.ep_uid, nextBp, { storyboardOnly });
  sseHub.broadcast("episodes:updated", { project_code: proj.project_code, ep_uid: ep.ep_uid });
  sseHub.broadcast("templates:updated", { template_uid: tmpl.template_uid });
  const latestEp = db.prepare("SELECT * FROM episodes WHERE ep_uid = ?").get(ep.ep_uid) as EpisodeRow;

  return {
    episode: latestEp,
    blueprint: saved.blueprint,
    groups: saved.groups,
    usedProviderId,
    template: tmpl,
  };
}
