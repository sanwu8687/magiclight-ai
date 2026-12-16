import fs from "node:fs";
import path from "node:path";
import { writeEpisodeManifest } from "./asset-manager.js";
import type { StudioDb } from "./db.js";
import { resolveEpisodeFile } from "./episode-files.js";
import { getEpisodeDir, getProjectDir } from "./fingerprint.js";
import { sseHub } from "./sse.js";
import type {
  AssetRow,
  ContextSignal,
  DrawGroupRow,
  EpisodeRow,
  ProjectRow,
} from "./types.js";
import {
  generateEpisodePrompts,
  recheckAndIngestDraft,
} from "../workers/skill-runner.js";

export type IssueCategory =
  | "MISSING_ASSET"
  | "UNBOUND_TAG"
  | "DIALOGUE"
  | "TIMING"
  | "PSEUDO_CUT"
  | "BINDING_RANGE"
  | "OTHER";

export interface ProjectIssueItem {
  id: string;
  ep_uid: string;
  episode_id: string;
  group_uid: string | null;
  gid: string | null;
  code: string;
  category: IssueCategory;
  target?: string;
  msg: string;
  snippet?: string;
}

export interface MissingAssetAggregate {
  target: string;
  occurrence_count: number;
  episodes: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
    count: number;
  }>;
  suggested_global_assets: Array<{
    asset_uid: string;
    tag_name: string;
    category: string;
    script_alias: string | null;
  }>;
}

export interface UnboundTagAggregate {
  tag: string;
  occurrence_count: number;
  episodes: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
  }>;
  matched_global_asset: {
    asset_uid: string;
    tag_name: string;
    category: string;
    script_alias: string | null;
  } | null;
}

export interface EpisodeIssuesSummary {
  ep_uid: string;
  episode_id: string;
  episode_num: number;
  groups_count: number;
  blocked_groups_count: number;
  dirty_groups_count: number;
  issues: ProjectIssueItem[];
}

export interface ProjectIssuesReport {
  project_code: string;
  summary: {
    total_episodes_with_issues: number;
    total_blocked_groups: number;
    total_issues: number;
    by_category: Record<IssueCategory, number>;
  };
  missing_asset_targets: MissingAssetAggregate[];
  unbound_tag_targets: UnboundTagAggregate[];
  episodes: EpisodeIssuesSummary[];
}

const MISSING_TAG_MSG_RE = /\[MISSING_ASSET:\s*([^\]]+)\]/;
const UNBOUND_SUBMIT_TAG_RE =
  /(?:未在【参考绑定】登记的标签|引用的资产)\s+(@[^\s，。；：、（）()【】《》“”"']+)/;
const MISMATCH_SUBMIT_TAG_RE = /标签\s+(@[^\s，。；：、（）()【】]+)\s+与已知图片文件名不匹配/;
const GROUP_HEADER_LINE_RE = /^【(G[1-9][0-9]*)｜[0-9]+(?:\.[0-9]+)?秒｜[1-9][0-9]*:[1-9][0-9]*】$/;
const SECTION_HEADER_LINE_RE = /^【[^】]+】$/;
const FENCE_LINE_RE = /^(`{3,}|~{3,})(.*)$/;

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeAtTag(tag: string): string {
  const clean = tag.trim().replace(/^`|`$/g, "");
  return clean.startsWith("@") ? clean : `@${clean}`;
}

export function classifySignal(sig: ContextSignal): {
  category: IssueCategory;
  target?: string;
} {
  const msg = sig.msg || "";
  const missingMatch = MISSING_TAG_MSG_RE.exec(msg);
  if (sig.code === "ERR_MISSING_ASSET_TAG" || missingMatch) {
    return {
      category: "MISSING_ASSET",
      target: (sig.target || missingMatch?.[1] || "").trim() || undefined,
    };
  }

  if (msg.includes("生效镜号区间") || msg.includes("区间重叠")) {
    return { category: "BINDING_RANGE", target: sig.target };
  }

  const unboundMatch = UNBOUND_SUBMIT_TAG_RE.exec(msg) || MISMATCH_SUBMIT_TAG_RE.exec(msg);
  if (sig.code === "ERR_UNBOUND_ASSET" || unboundMatch) {
    return {
      category: "UNBOUND_TAG",
      target: (sig.target || unboundMatch?.[1] || "").trim() || undefined,
    };
  }

  if (msg.includes("对白核对") || msg.includes("对白源文件")) {
    return { category: "DIALOGUE", target: sig.target };
  }

  if (msg.includes("伪切镜")) {
    return { category: "PSEUDO_CUT", target: sig.target };
  }

  if (
    sig.code === "ERR_CAPACITY_EXCEEDED" ||
    /语速需约|容量上限|时码|组长/.test(msg)
  ) {
    return { category: "TIMING", target: sig.target };
  }

  return { category: "OTHER", target: sig.target };
}

interface DraftMissingOccurrence {
  target: string;
  gid: string | null;
  line: string;
}

function scanDraftMissingOccurrences(draftText: string): DraftMissingOccurrence[] {
  const out: DraftMissingOccurrence[] = [];
  let currentGid: string | null = null;
  let fence: string | null = null;
  const re = /\[MISSING_ASSET:\s*([^\]]+)\]/g;

  for (const rawLine of draftText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fm = FENCE_LINE_RE.exec(trimmed);
    if (fm) {
      const marker = fm[1];
      const suffix = fm[2];
      if (fence === null) {
        fence = marker;
        currentGid = null;
        continue;
      }
      if (marker[0] === fence[0] && marker.length >= fence.length && !suffix) {
        fence = null;
        currentGid = null;
        continue;
      }
    }
    const hm = /^【(G[1-9][0-9]*)｜/.exec(trimmed);
    if (hm) {
      currentGid = hm[1];
    }
    for (const m of rawLine.matchAll(re)) {
      const target = m[1]?.trim();
      if (target) {
        out.push({
          target,
          gid: currentGid,
          line: trimmed.slice(0, 140),
        });
      }
    }
  }
  return out;
}

function findTagSnippetInDraft(draftText: string, tag: string, gid: string | null): string | undefined {
  const norm = normalizeAtTag(tag);
  const tagRe = new RegExp(`${escapeRegExp(norm)}(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`);
  let currentGid: string | null = null;
  let inBindings = false;

  for (const rawLine of draftText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const hm = /^【(G[1-9][0-9]*)｜/.exec(trimmed);
    if (hm) {
      currentGid = hm[1];
      inBindings = false;
      continue;
    }
    if (trimmed === "【参考绑定】" || trimmed === "【参考】") {
      inBindings = true;
      continue;
    }
    if (SECTION_HEADER_LINE_RE.test(trimmed)) {
      inBindings = false;
      continue;
    }
    if (inBindings) continue;
    if (gid && currentGid !== gid) continue;
    if (tagRe.test(trimmed)) {
      return trimmed.slice(0, 140);
    }
  }
  return undefined;
}

function suggestGlobalAssetsForTarget(
  target: string,
  globalAssets: AssetRow[],
): MissingAssetAggregate["suggested_global_assets"] {
  const cleanTarget = target.trim().toLowerCase();
  const scored: Array<{ score: number; asset: AssetRow }> = [];

  for (const a of globalAssets) {
    if (a.status !== "READY") continue;
    const bareTag = a.tag_name.replace(/^@/, "").toLowerCase();
    const alias = (a.script_alias || "").trim().toLowerCase();

    let score = 0;
    if (bareTag === cleanTarget) score = 100;
    else if (alias && alias === cleanTarget) score = 90;
    else if (bareTag.startsWith(`${cleanTarget}-`) || bareTag.startsWith(`${cleanTarget}_`)) score = 75;
    else if (bareTag.includes(cleanTarget) || (alias && alias.includes(cleanTarget))) score = 55;
    else if (cleanTarget.includes(bareTag) || (alias && cleanTarget.includes(alias))) score = 40;

    if (score > 0) scored.push({ score, asset: a });
  }

  scored.sort((a, b) => b.score - a.score || a.asset.tag_name.localeCompare(b.asset.tag_name));
  return scored.slice(0, 5).map(({ asset }) => ({
    asset_uid: asset.asset_uid,
    tag_name: asset.tag_name,
    category: asset.category,
    script_alias: asset.script_alias,
  }));
}

export function getProjectIssuesReport(
  db: StudioDb,
  projectCode: string,
): ProjectIssuesReport {
  const proj = db
    .prepare("SELECT * FROM projects WHERE project_code = ?")
    .get(projectCode) as ProjectRow | undefined;
  if (!proj) {
    throw new Error(`未找到项目 ${projectCode}`);
  }

  const episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];

  const globalAssets = db
    .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL ORDER BY category, tag_name")
    .all(projectCode) as AssetRow[];

  const globalByTag = new Map<string, AssetRow>();
  for (const a of globalAssets) {
    if (a.status === "READY") {
      globalByTag.set(normalizeAtTag(a.tag_name), a);
    }
  }

  const allGroups = db
    .prepare(
      `SELECT dg.* FROM draw_groups dg
       JOIN episodes e ON dg.ep_uid = e.ep_uid
       WHERE e.project_code = ?
       ORDER BY e.episode_num ASC, dg.order_index ASC`,
    )
    .all(projectCode) as DrawGroupRow[];

  const groupsByEp = new Map<string, DrawGroupRow[]>();
  for (const g of allGroups) {
    const arr = groupsByEp.get(g.ep_uid) || [];
    arr.push(g);
    groupsByEp.set(g.ep_uid, arr);
  }

  const byCategory: Record<IssueCategory, number> = {
    MISSING_ASSET: 0,
    UNBOUND_TAG: 0,
    DIALOGUE: 0,
    TIMING: 0,
    PSEUDO_CUT: 0,
    BINDING_RANGE: 0,
    OTHER: 0,
  };

  let totalBlockedGroups = 0;
  let totalIssues = 0;

  const missingMap = new Map<
    string,
    {
      occurrenceCount: number;
      epMap: Map<string, { ep_uid: string; episode_id: string; gids: Set<string>; count: number }>;
    }
  >();

  const unboundMap = new Map<
    string,
    {
      occurrenceCount: number;
      epMap: Map<string, { ep_uid: string; episode_id: string; gids: Set<string> }>;
    }
  >();

  const episodeSummaries: EpisodeIssuesSummary[] = [];

  for (const ep of episodes) {
    const epGroups = groupsByEp.get(ep.ep_uid) || [];
    const blockedCount = epGroups.filter((g) => g.status === "BLOCKED").length;
    const dirtyCount = epGroups.filter((g) => g.status === "DIRTY").length;
    totalBlockedGroups += blockedCount;

    const epDir = getEpisodeDir(proj, ep.episode_id);
    const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
    const draftText = fs.existsSync(draftPath) ? fs.readFileSync(draftPath, "utf-8") : "";
    const draftMissingOccs = draftText ? scanDraftMissingOccurrences(draftText) : [];

    const seenEpKeys = new Set<string>();
    const epIssues: ProjectIssueItem[] = [];

    for (const g of epGroups) {
      let sigs: ContextSignal[] = [];
      try {
        sigs = JSON.parse(g.signals_json || "[]") as ContextSignal[];
      } catch {
        sigs = [];
      }
      const errSigs = sigs.filter((s) => s.level === "error");

      if (errSigs.length === 0 && g.status === "BLOCKED" && g.dirty_reason) {
        errSigs.push({
          code: "ERR_BLOCKED",
          level: "error",
          group: g.gid,
          msg: g.dirty_reason,
        });
      }

      for (const s of errSigs) {
        const effectiveGid = s.group || null;
        const dedupeKey = `${effectiveGid ?? ""}|${s.code}|${s.msg}`;
        if (seenEpKeys.has(dedupeKey)) continue;
        seenEpKeys.add(dedupeKey);

        const classified = classifySignal(s);
        let snippet: string | undefined;
        let resolvedGid = effectiveGid;
        if (classified.category === "MISSING_ASSET" && classified.target) {
          const hit = draftMissingOccs.find(
            (o) => o.target === classified.target && (!effectiveGid || o.gid === effectiveGid),
          );
          snippet = hit?.line;
          if (!resolvedGid && hit?.gid) {
            resolvedGid = hit.gid;
          }
        } else if (classified.category === "UNBOUND_TAG" && classified.target && draftText) {
          snippet = findTagSnippetInDraft(draftText, classified.target, effectiveGid);
        }

        const matchedGroup = resolvedGid
          ? epGroups.find((item) => item.gid === resolvedGid) || g
          : null;

        const item: ProjectIssueItem = {
          id: `${ep.ep_uid}_${resolvedGid || "EP"}_${epIssues.length + 1}`,
          ep_uid: ep.ep_uid,
          episode_id: ep.episode_id,
          group_uid: matchedGroup ? matchedGroup.group_uid : null,
          gid: resolvedGid,
          code: s.code,
          category: classified.category,
          target: classified.target,
          msg: s.msg,
          snippet,
        };
        epIssues.push(item);
        byCategory[classified.category] += 1;
        totalIssues += 1;

        if (classified.category === "UNBOUND_TAG" && classified.target) {
          const normTag = normalizeAtTag(classified.target);
          let entry = unboundMap.get(normTag);
          if (!entry) {
            entry = { occurrenceCount: 0, epMap: new Map() };
            unboundMap.set(normTag, entry);
          }
          entry.occurrenceCount += 1;
          let epEntry = entry.epMap.get(ep.ep_uid);
          if (!epEntry) {
            epEntry = { ep_uid: ep.ep_uid, episode_id: ep.episode_id, gids: new Set() };
            entry.epMap.set(ep.ep_uid, epEntry);
          }
          if (effectiveGid) epEntry.gids.add(effectiveGid);
        }
      }
    }

    // Aggregate missing assets accurately from draft.md if available, else fallback to epIssues
    const epMissingTargetsFromIssues = epIssues.filter(
      (i) => i.category === "MISSING_ASSET" && i.target,
    );
    if (draftMissingOccs.length > 0) {
      for (const occ of draftMissingOccs) {
        let entry = missingMap.get(occ.target);
        if (!entry) {
          entry = { occurrenceCount: 0, epMap: new Map() };
          missingMap.set(occ.target, entry);
        }
        entry.occurrenceCount += 1;
        let epEntry = entry.epMap.get(ep.ep_uid);
        if (!epEntry) {
          epEntry = { ep_uid: ep.ep_uid, episode_id: ep.episode_id, gids: new Set(), count: 0 };
          entry.epMap.set(ep.ep_uid, epEntry);
        }
        epEntry.count += 1;
        if (occ.gid) epEntry.gids.add(occ.gid);
      }
    } else if (epMissingTargetsFromIssues.length > 0) {
      for (const iss of epMissingTargetsFromIssues) {
        const target = iss.target!;
        let entry = missingMap.get(target);
        if (!entry) {
          entry = { occurrenceCount: 0, epMap: new Map() };
          missingMap.set(target, entry);
        }
        entry.occurrenceCount += 1;
        let epEntry = entry.epMap.get(ep.ep_uid);
        if (!epEntry) {
          epEntry = { ep_uid: ep.ep_uid, episode_id: ep.episode_id, gids: new Set(), count: 0 };
          entry.epMap.set(ep.ep_uid, epEntry);
        }
        epEntry.count += 1;
        if (iss.gid) epEntry.gids.add(iss.gid);
      }
    }

    if (epIssues.length > 0 || blockedCount > 0) {
      episodeSummaries.push({
        ep_uid: ep.ep_uid,
        episode_id: ep.episode_id,
        episode_num: ep.episode_num,
        groups_count: epGroups.length,
        blocked_groups_count: blockedCount,
        dirty_groups_count: dirtyCount,
        issues: epIssues,
      });
    }
  }

  const missingAssetTargets: MissingAssetAggregate[] = Array.from(missingMap.entries())
    .map(([target, info]) => ({
      target,
      occurrence_count: info.occurrenceCount,
      episodes: Array.from(info.epMap.values()).map((e) => ({
        ep_uid: e.ep_uid,
        episode_id: e.episode_id,
        gids: Array.from(e.gids),
        count: e.count,
      })),
      suggested_global_assets: suggestGlobalAssetsForTarget(target, globalAssets),
    }))
    .sort((a, b) => b.occurrence_count - a.occurrence_count || a.target.localeCompare(b.target));

  const unboundTagTargets: UnboundTagAggregate[] = Array.from(unboundMap.entries())
    .map(([tag, info]) => {
      const matched = globalByTag.get(tag) || null;
      return {
        tag,
        occurrence_count: info.occurrenceCount,
        episodes: Array.from(info.epMap.values()).map((e) => ({
          ep_uid: e.ep_uid,
          episode_id: e.episode_id,
          gids: Array.from(e.gids),
        })),
        matched_global_asset: matched
          ? {
              asset_uid: matched.asset_uid,
              tag_name: matched.tag_name,
              category: matched.category,
              script_alias: matched.script_alias,
            }
          : null,
      };
    })
    .sort((a, b) => b.occurrence_count - a.occurrence_count || a.tag.localeCompare(b.tag));

  return {
    project_code: projectCode,
    summary: {
      total_episodes_with_issues: episodeSummaries.length,
      total_blocked_groups: totalBlockedGroups,
      total_issues: totalIssues,
      by_category: byCategory,
    },
    missing_asset_targets: missingAssetTargets,
    unbound_tag_targets: unboundTagTargets,
    episodes: episodeSummaries,
  };
}

function buildBindingLineFromAsset(asset: AssetRow, aliasOverride?: string): string {
  const normTag = normalizeAtTag(asset.tag_name);
  const bare = normTag.replace(/^@/, "");
  const cleanName = (aliasOverride || asset.script_alias || bare.split("-")[0] || bare)
    .replace(/^@+/, "")
    .replace(/[｜`]/g, "")
    .trim();
  const name = cleanName || bare;
  const duty =
    asset.category === "character"
      ? "出场人物角色，保持五官与服装特征一致"
      : asset.category === "scene"
        ? "本场空间环境参考"
        : asset.category === "prop"
          ? "关键道具外观参考"
          : "首帧锚点参考";
  return `${name}｜${normTag}｜${duty}`;
}

export function ensureBindingInDraftGroups(
  draftText: string,
  tag: string,
  bindingLine: string,
  onlyGids?: Set<string>,
): { text: string; addedGids: string[] } {
  const normTag = normalizeAtTag(tag);
  const eol = draftText.includes("\r\n") ? "\r\n" : "\n";
  const lines = draftText.split(/\r?\n/);

  interface BlockSpan {
    gid: string;
    startIdx: number;
    endIdx: number; // exclusive
  }

  const blocks: BlockSpan[] = [];
  let curStart = -1;
  let curGid = "";
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const fm = FENCE_LINE_RE.exec(trimmed);
    const hm = GROUP_HEADER_LINE_RE.exec(trimmed);
    if (hm) {
      if (curStart >= 0) {
        blocks.push({ gid: curGid, startIdx: curStart, endIdx: i });
      }
      curStart = i;
      curGid = hm[1];
    } else if (fm && curStart >= 0) {
      blocks.push({ gid: curGid, startIdx: curStart, endIdx: i });
      curStart = -1;
      curGid = "";
    }
  }
  if (curStart >= 0) {
    blocks.push({ gid: curGid, startIdx: curStart, endIdx: lines.length });
  }

  const tagMentionRe = new RegExp(`${escapeRegExp(normTag)}(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`);
  const addedGids: string[] = [];

  // Process from bottom to top so line splices do not invalidate earlier indices
  for (let bIdx = blocks.length - 1; bIdx >= 0; bIdx -= 1) {
    const blk = blocks[bIdx];
    let bindingHeaderIdx = -1;
    let bindingEndIdx = blk.endIdx;
    for (let i = blk.startIdx + 1; i < blk.endIdx; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed === "【参考绑定】" || trimmed === "【参考】") {
        bindingHeaderIdx = i;
        continue;
      }
      if (bindingHeaderIdx >= 0 && SECTION_HEADER_LINE_RE.test(trimmed)) {
        bindingEndIdx = i;
        break;
      }
    }
    if (bindingHeaderIdx < 0) continue;

    // Check whether this group is targeted or mentions normTag outside 【参考绑定】
    let shouldBind = onlyGids ? onlyGids.has(blk.gid) : false;
    if (!onlyGids) {
      for (let i = blk.startIdx + 1; i < blk.endIdx; i += 1) {
        if (i >= bindingHeaderIdx && i < bindingEndIdx) continue;
        if (tagMentionRe.test(lines[i])) {
          shouldBind = true;
          break;
        }
      }
    }
    if (!shouldBind) continue;

    // Check if already bound
    let alreadyBound = false;
    let noRefLineIdx = -1;
    let lastNonEmptyIdx = bindingHeaderIdx;
    for (let i = bindingHeaderIdx + 1; i < bindingEndIdx; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      lastNonEmptyIdx = i;
      if (trimmed === "无参考") {
        noRefLineIdx = i;
      }
      const cols = trimmed.split("｜").map((c) => c.trim().replace(/^`|`$/g, ""));
      if (cols.length >= 2 && normalizeAtTag(cols[1]) === normTag) {
        alreadyBound = true;
        break;
      }
    }
    if (alreadyBound) continue;

    if (noRefLineIdx >= 0) {
      lines[noRefLineIdx] = bindingLine;
    } else {
      lines.splice(lastNonEmptyIdx + 1, 0, bindingLine);
    }
    addedGids.unshift(blk.gid);
  }

  return { text: lines.join(eol), addedGids };
}

export function applyMissingAssetFixToDraft(
  draftText: string,
  target: string,
  opts: {
    action: "map_asset" | "replace_text" | "strip_tag";
    tag?: string;
    replacementText?: string;
    bindingLine?: string;
    ensureBinding?: boolean;
  },
): { text: string; replacements: number; addedBindingGids: string[] } {
  const esc = escapeRegExp(target.trim());
  let text = draftText;
  let replacements = 0;

  const replaceWithCount = (re: RegExp, repl: string | ((...args: string[]) => string)) => {
    text = text.replace(re, (...args) => {
      replacements += 1;
      return typeof repl === "function" ? repl(...args) : repl;
    });
  };

  if (opts.action === "map_asset") {
    const normTag = normalizeAtTag(opts.tag || target);
    const trailingSpacer = (match: string, offset: number, full: string): string => {
      const nextChar = full[offset + match.length] || "";
      return /[A-Za-z0-9_\u4e00-\u9fff]/.test(nextChar) ? " " : "";
    };
    // 1. 角色（[MISSING_ASSET: 角色]） -> @标签
    replaceWithCount(
      new RegExp(`${esc}\\s*[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[）)]`, "g"),
      (match, ...rest) => {
        const offset = Number(rest[rest.length - 2]);
        const full = String(rest[rest.length - 1]);
        return `${normTag}${trailingSpacer(match, offset, full)}`;
      },
    );
    // 2. 角色（[MISSING_ASSET: 角色]，描述...） -> @标签（描述...）
    replaceWithCount(
      new RegExp(`${esc}\\s*[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[，,、]\\s*`, "g"),
      `${normTag}（`,
    );
    // 3. （前缀角色，[MISSING_ASSET: 角色] -> （前缀@标签
    replaceWithCount(
      new RegExp(`([（(][^）)\\n]*?)${esc}\\s*[，,、]\\s*\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
      (match, prefix, ...rest) => {
        const offset = Number(rest[rest.length - 2]);
        const full = String(rest[rest.length - 1]);
        return `${prefix}${normTag}${trailingSpacer(match, offset, full)}`;
      },
    );
    // 4. 其余孤立 [MISSING_ASSET: 角色] -> @标签
    replaceWithCount(
      new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
      (match, ...rest) => {
        const offset = Number(rest[rest.length - 2]);
        const full = String(rest[rest.length - 1]);
        return `${normTag}${trailingSpacer(match, offset, full)}`;
      },
    );

    let addedBindingGids: string[] = [];
    if (opts.ensureBinding && opts.bindingLine) {
      const boundRes = ensureBindingInDraftGroups(text, normTag, opts.bindingLine);
      text = boundRes.text;
      addedBindingGids = boundRes.addedGids;
    }
    return { text, replacements, addedBindingGids };
  }

  if (opts.action === "strip_tag") {
    // 0. If a binding line directly wrote `称呼｜[MISSING_ASSET: X]｜作用`, drop it (keeping `无参考` if section becomes empty)
    const bindingRowRe = new RegExp(`^[^\\n｜]*｜\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*｜[^\\n]*\\r?\\n?`, "gm");
    replaceWithCount(bindingRowRe, "");
    text = text.replace(
      /(【参考(?:绑定)?】\r?\n)(?=(?:【[^】]+】|```|~~~|$))/g,
      "$1无参考\n",
    );

    // 1. （[MISSING_ASSET: X]） -> ""
    replaceWithCount(
      new RegExp(`[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[）)]`, "g"),
      "",
    );
    // 2. [MISSING_ASSET: X]， / 、 -> ""
    replaceWithCount(
      new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]\\s*[，,、]\\s*`, "g"),
      "",
    );
    // 3. ，[MISSING_ASSET: X] -> ""
    replaceWithCount(
      new RegExp(`[，,、]\\s*\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
      "",
    );
    // 4. Remaining [MISSING_ASSET: X] -> plain target name
    replaceWithCount(
      new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
      target.trim(),
    );
    return { text, replacements, addedBindingGids: [] };
  }

  // replace_text
  const replText = opts.replacementText ?? "";
  replaceWithCount(new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]`, "g"), replText);
  return { text, replacements, addedBindingGids: [] };
}

export function applyUnboundTagFixToDraft(
  draftText: string,
  tag: string,
  opts: {
    action: "add_binding" | "replace_tag" | "strip_at";
    newTag?: string;
    bindingLine?: string;
    targetGids?: Set<string>;
  },
): { text: string; replacements: number; addedBindingGids: string[] } {
  const normTag = normalizeAtTag(tag);
  if (opts.action === "add_binding") {
    if (!opts.bindingLine) {
      return { text: draftText, replacements: 0, addedBindingGids: [] };
    }
    const res = ensureBindingInDraftGroups(draftText, normTag, opts.bindingLine, opts.targetGids);
    return { text: res.text, replacements: res.addedGids.length, addedBindingGids: res.addedGids };
  }

  const tagBoundaryRe = new RegExp(
    `\`?${escapeRegExp(normTag)}\`?(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`,
    "g",
  );

  if (opts.action === "replace_tag") {
    const nextTag = normalizeAtTag(opts.newTag || normTag);
    let replacements = 0;
    let text = draftText.replace(tagBoundaryRe, () => {
      replacements += 1;
      return nextTag;
    });
    let addedBindingGids: string[] = [];
    if (opts.bindingLine) {
      const boundRes = ensureBindingInDraftGroups(text, nextTag, opts.bindingLine, opts.targetGids);
      text = boundRes.text;
      addedBindingGids = boundRes.addedGids;
    }
    return { text, replacements, addedBindingGids };
  }

  // strip_at: remove '@' outside 【参考绑定】
  const bareName = normTag.replace(/^@/, "");
  const eol = draftText.includes("\r\n") ? "\r\n" : "\n";
  const lines = draftText.split(/\r?\n/);
  let currentGid: string | null = null;
  let inBindings = false;
  let replacements = 0;

  const updated = lines.map((line) => {
    const trimmed = line.trim();
    const hm = /^【(G[1-9][0-9]*)｜/.exec(trimmed);
    if (hm) {
      currentGid = hm[1];
      inBindings = false;
      return line;
    }
    if (trimmed === "【参考绑定】" || trimmed === "【参考】") {
      inBindings = true;
      return line;
    }
    if (SECTION_HEADER_LINE_RE.test(trimmed)) {
      inBindings = false;
      return line;
    }
    if (inBindings) return line;
    if (opts.targetGids && (!currentGid || !opts.targetGids.has(currentGid))) {
      return line;
    }
    return line.replace(tagBoundaryRe, () => {
      replacements += 1;
      return bareName;
    });
  });

  return { text: updated.join(eol), replacements, addedBindingGids: [] };
}

function mapGlobalAssetToEpisode(
  db: StudioDb,
  ep: EpisodeRow,
  gAsset: AssetRow,
  scriptAlias?: string,
): void {
  const bare = gAsset.tag_name.replace(/^@/, "");
  const uid = `${ep.project_code}_${ep.episode_id}_${bare}`;
  db.prepare(
    `INSERT INTO assets (asset_uid, project_code, episode_id, category, tag_name, script_alias, voice_profile, rel_path, file_md5, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_uid) DO UPDATE SET
       rel_path=excluded.rel_path,
       file_md5=excluded.file_md5,
       status=excluded.status,
       script_alias=COALESCE(excluded.script_alias, assets.script_alias),
       updated_at=CURRENT_TIMESTAMP`,
  ).run(
    uid,
    ep.project_code,
    ep.episode_id,
    gAsset.category,
    gAsset.tag_name,
    scriptAlias || gAsset.script_alias,
    gAsset.voice_profile,
    gAsset.rel_path,
    gAsset.file_md5,
    gAsset.status,
  );
  if (scriptAlias) {
    db.prepare(
      "DELETE FROM assets WHERE project_code = ? AND episode_id = ? AND script_alias = ? AND status = 'MISSING'",
    ).run(ep.project_code, ep.episode_id, scriptAlias);
  }
  writeEpisodeManifest(db, ep.ep_uid);
}

function countBlockedGroups(db: StudioDb, epUid: string): number {
  const row = db
    .prepare("SELECT COUNT(*) as c FROM draw_groups WHERE ep_uid = ? AND status = 'BLOCKED'")
    .get(epUid) as { c: number } | undefined;
  return row?.c ?? 0;
}

export async function batchFixMissingAsset(
  db: StudioDb,
  projectCode: string,
  opts: {
    target: string;
    action: "map_asset" | "replace_text" | "strip_tag";
    target_asset_uid?: string;
    replacement_text?: string;
    ep_uids?: string[];
    ensure_binding?: boolean;
    run_check?: boolean;
  },
): Promise<{
  ok: boolean;
  target: string;
  action: string;
  updated_episodes: number;
  total_replacements: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }>;
}> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  if (!opts.target || !opts.target.trim()) throw new Error("请指定需要修复的缺失资产名称");

  let gAsset: AssetRow | undefined;
  if (opts.action === "map_asset") {
    if (!opts.target_asset_uid) throw new Error("请选择要映射的全局资产");
    gAsset = db
      .prepare("SELECT * FROM assets WHERE asset_uid = ? AND project_code = ?")
      .get(opts.target_asset_uid, projectCode) as AssetRow | undefined;
    if (!gAsset) throw new Error(`未找到资产 ${opts.target_asset_uid}`);
  }

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];
  if (Array.isArray(opts.ep_uids) && opts.ep_uids.length > 0) {
    const wanted = new Set(opts.ep_uids);
    episodes = episodes.filter((e) => wanted.has(e.ep_uid));
  }

  const targetMatchRe = new RegExp(`\\[MISSING_ASSET:\\s*${escapeRegExp(opts.target.trim())}\\]`);
  const ensureBinding = opts.ensure_binding !== false;
  const runCheck = opts.run_check !== false;
  const results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }> = [];
  let totalReplacements = 0;

  for (const ep of episodes) {
    const epDir = getEpisodeDir(proj, ep.episode_id);
    const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
    if (!fs.existsSync(draftPath)) continue;
    const rawDraft = fs.readFileSync(draftPath, "utf-8");
    if (!targetMatchRe.test(rawDraft)) continue;

    const beforeBlocked = countBlockedGroups(db, ep.ep_uid);

    if (gAsset && ensureBinding) {
      mapGlobalAssetToEpisode(db, ep, gAsset, opts.target.trim());
    }

    const fix = applyMissingAssetFixToDraft(rawDraft, opts.target.trim(), {
      action: opts.action,
      tag: gAsset?.tag_name,
      replacementText: opts.replacement_text,
      bindingLine: gAsset ? buildBindingLineFromAsset(gAsset, opts.target.trim()) : undefined,
      ensureBinding,
    });

    if (fix.replacements === 0 && fix.addedBindingGids.length === 0) continue;

    fs.writeFileSync(draftPath, fix.text, "utf-8");
    totalReplacements += fix.replacements;

    let remainingErrors: string[] = [];
    if (runCheck) {
      const checkRes = await recheckAndIngestDraft(db, ep.ep_uid, fix.text);
      remainingErrors = checkRes.check.errors;
    }

    const afterBlocked = countBlockedGroups(db, ep.ep_uid);
    results.push({
      ep_uid: ep.ep_uid,
      episode_id: ep.episode_id,
      replacements: fix.replacements,
      added_binding_gids: fix.addedBindingGids,
      before_blocked: beforeBlocked,
      after_blocked: afterBlocked,
      remaining_errors: remainingErrors,
    });
  }

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return {
    ok: true,
    target: opts.target.trim(),
    action: opts.action,
    updated_episodes: results.length,
    total_replacements: totalReplacements,
    results,
  };
}

export async function batchFixUnboundTag(
  db: StudioDb,
  projectCode: string,
  opts: {
    tag: string;
    action: "add_binding" | "replace_tag" | "strip_at";
    target_asset_uid?: string;
    ep_uids?: string[];
    run_check?: boolean;
  },
): Promise<{
  ok: boolean;
  tag: string;
  action: string;
  updated_episodes: number;
  total_replacements: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }>;
}> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  if (!opts.tag || !opts.tag.trim()) throw new Error("请指定需要处理的 @标签");

  const normTag = normalizeAtTag(opts.tag);
  let gAsset: AssetRow | undefined;
  if (opts.target_asset_uid) {
    gAsset = db
      .prepare("SELECT * FROM assets WHERE asset_uid = ? AND project_code = ?")
      .get(opts.target_asset_uid, projectCode) as AssetRow | undefined;
    if (!gAsset) throw new Error(`未找到资产 ${opts.target_asset_uid}`);
  } else if (opts.action === "add_binding") {
    gAsset = db
      .prepare("SELECT * FROM assets WHERE project_code = ? AND episode_id IS NULL AND tag_name = ?")
      .get(projectCode, normTag) as AssetRow | undefined;
    if (!gAsset) {
      throw new Error(`全本资产库中不存在 ${normTag}，请选择要映射的资产或改用“替换/去@”`);
    }
  } else if (opts.action === "replace_tag") {
    throw new Error("替换标签操作需要选择一个目标资产");
  }

  const report = getProjectIssuesReport(db, projectCode);
  const tagAgg = report.unbound_tag_targets.find((u) => u.tag === normTag);
  const gidsByEp = new Map<string, Set<string>>();
  if (tagAgg) {
    for (const e of tagAgg.episodes) {
      if (e.gids.length > 0) gidsByEp.set(e.ep_uid, new Set(e.gids));
    }
  }

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];
  if (Array.isArray(opts.ep_uids) && opts.ep_uids.length > 0) {
    const wanted = new Set(opts.ep_uids);
    episodes = episodes.filter((e) => wanted.has(e.ep_uid));
  } else if (tagAgg) {
    const affected = new Set(tagAgg.episodes.map((e) => e.ep_uid));
    episodes = episodes.filter((e) => affected.has(e.ep_uid));
  }

  const runCheck = opts.run_check !== false;
  const results: Array<{
    ep_uid: string;
    episode_id: string;
    replacements: number;
    added_binding_gids: string[];
    before_blocked: number;
    after_blocked: number;
    remaining_errors: string[];
  }> = [];
  let totalReplacements = 0;

  for (const ep of episodes) {
    const epDir = getEpisodeDir(proj, ep.episode_id);
    const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
    if (!fs.existsSync(draftPath)) continue;
    const rawDraft = fs.readFileSync(draftPath, "utf-8");

    const beforeBlocked = countBlockedGroups(db, ep.ep_uid);

    if (gAsset && (opts.action === "add_binding" || opts.action === "replace_tag")) {
      mapGlobalAssetToEpisode(db, ep, gAsset);
    }

    const fix = applyUnboundTagFixToDraft(rawDraft, normTag, {
      action: opts.action,
      newTag: gAsset?.tag_name,
      bindingLine: gAsset ? buildBindingLineFromAsset(gAsset) : undefined,
      targetGids: gidsByEp.get(ep.ep_uid),
    });

    if (fix.replacements === 0 && fix.addedBindingGids.length === 0) continue;

    fs.writeFileSync(draftPath, fix.text, "utf-8");
    totalReplacements += fix.replacements;

    let remainingErrors: string[] = [];
    if (runCheck) {
      const checkRes = await recheckAndIngestDraft(db, ep.ep_uid, fix.text);
      remainingErrors = checkRes.check.errors;
    }

    const afterBlocked = countBlockedGroups(db, ep.ep_uid);
    results.push({
      ep_uid: ep.ep_uid,
      episode_id: ep.episode_id,
      replacements: fix.replacements,
      added_binding_gids: fix.addedBindingGids,
      before_blocked: beforeBlocked,
      after_blocked: afterBlocked,
      remaining_errors: remainingErrors,
    });
  }

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return {
    ok: true,
    tag: normTag,
    action: opts.action,
    updated_episodes: results.length,
    total_replacements: totalReplacements,
    results,
  };
}

export interface BatchReplacePreviewItem {
  ep_uid: string;
  episode_id: string;
  file_kind: "prompts" | "storyboard";
  match_count: number;
  samples: Array<{ line_no: number; before: string; after: string }>;
  before_blocked?: number;
  after_blocked?: number;
}

export async function batchReplaceProjectText(
  db: StudioDb,
  projectCode: string,
  opts: {
    find: string;
    replace: string;
    is_regex?: boolean;
    case_sensitive?: boolean;
    scope?: "prompts" | "storyboards" | "both";
    ep_uids?: string[];
    dry_run?: boolean;
    run_check?: boolean;
  },
): Promise<{
  ok: boolean;
  dry_run: boolean;
  total_matches: number;
  matched_episodes: number;
  previews: BatchReplacePreviewItem[];
}> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  if (!opts.find) throw new Error("查找内容不能为空");

  let re: RegExp;
  try {
    const flags = opts.case_sensitive ? "g" : "gi";
    const pattern = opts.is_regex ? opts.find : escapeRegExp(opts.find);
    re = new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`正则表达式语法错误: ${err instanceof Error ? err.message : String(err)}`);
  }

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];
  if (Array.isArray(opts.ep_uids) && opts.ep_uids.length > 0) {
    const wanted = new Set(opts.ep_uids);
    episodes = episodes.filter((e) => wanted.has(e.ep_uid));
  }

  const scope = opts.scope || "prompts";
  const dryRun = Boolean(opts.dry_run);
  const runCheck = opts.run_check !== false;
  const previews: BatchReplacePreviewItem[] = [];
  const touchedEpSet = new Set<string>();
  let totalMatches = 0;

  for (const ep of episodes) {
    const epDir = getEpisodeDir(proj, ep.episode_id);
    const targets: Array<{ kind: "prompts" | "storyboard"; filePath: string }> = [];
    if (scope === "prompts" || scope === "both") {
      targets.push({ kind: "prompts", filePath: resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft") });
    }
    if (scope === "storyboards" || scope === "both") {
      targets.push({
        kind: "storyboard",
        filePath: resolveEpisodeFile(epDir, ep.episode_id, "storyboard"),
      });
    }

    for (const target of targets) {
      if (!fs.existsSync(target.filePath)) continue;
      const raw = fs.readFileSync(target.filePath, "utf-8");
      const eol = raw.includes("\r\n") ? "\r\n" : "\n";
      const lines = raw.split(/\r?\n/);

      let fileMatchCount = 0;
      const samples: Array<{ line_no: number; before: string; after: string }> = [];
      const newLines = lines.map((line, idx) => {
        re.lastIndex = 0;
        const matches = line.match(re);
        if (!matches || matches.length === 0) return line;
        fileMatchCount += matches.length;
        re.lastIndex = 0;
        const replaced = line.replace(re, opts.replace);
        if (samples.length < 8) {
          samples.push({
            line_no: idx + 1,
            before: line.trim().slice(0, 140),
            after: replaced.trim().slice(0, 140),
          });
        }
        return replaced;
      });

      if (fileMatchCount === 0) continue;

      totalMatches += fileMatchCount;
      touchedEpSet.add(ep.ep_uid);

      const preview: BatchReplacePreviewItem = {
        ep_uid: ep.ep_uid,
        episode_id: ep.episode_id,
        file_kind: target.kind,
        match_count: fileMatchCount,
        samples,
      };

      if (!dryRun) {
        const nextContent = newLines.join(eol);
        if (target.kind === "prompts") {
          preview.before_blocked = countBlockedGroups(db, ep.ep_uid);
          fs.writeFileSync(target.filePath, nextContent, "utf-8");
          if (runCheck) {
            await recheckAndIngestDraft(db, ep.ep_uid, nextContent);
          }
          preview.after_blocked = countBlockedGroups(db, ep.ep_uid);
        } else {
          fs.writeFileSync(target.filePath, nextContent, "utf-8");
          sseHub.broadcast("storyboard:updated", { ep_uid: ep.ep_uid, storyboardPath: target.filePath });
        }
      }

      previews.push(preview);
    }
  }

  if (!dryRun && previews.length > 0) {
    sseHub.broadcast("episodes:updated", { project_code: projectCode });
  }

  return {
    ok: true,
    dry_run: dryRun,
    total_matches: totalMatches,
    matched_episodes: touchedEpSet.size,
    previews,
  };
}

export async function batchRecheckProject(
  db: StudioDb,
  projectCode: string,
  opts: { ep_uids?: string[]; only_blocked?: boolean } = {},
): Promise<{
  ok: boolean;
  checked_episodes: number;
  before_total_blocked: number;
  after_total_blocked: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    before_blocked: number;
    after_blocked: number;
    errors_count: number;
  }>;
}> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);

  let episodes = db
    .prepare("SELECT * FROM episodes WHERE project_code = ? ORDER BY episode_num ASC")
    .all(projectCode) as EpisodeRow[];
  if (Array.isArray(opts.ep_uids) && opts.ep_uids.length > 0) {
    const wanted = new Set(opts.ep_uids);
    episodes = episodes.filter((e) => wanted.has(e.ep_uid));
  }

  const results: Array<{
    ep_uid: string;
    episode_id: string;
    before_blocked: number;
    after_blocked: number;
    errors_count: number;
  }> = [];
  let beforeTotalBlocked = 0;
  let afterTotalBlocked = 0;

  for (const ep of episodes) {
    const beforeBlocked = countBlockedGroups(db, ep.ep_uid);
    if (opts.only_blocked && beforeBlocked === 0) continue;

    const epDir = getEpisodeDir(proj, ep.episode_id);
    const draftPath = resolveEpisodeFile(epDir, ep.episode_id, "prompts_draft");
    if (!fs.existsSync(draftPath)) continue;
    const draftText = fs.readFileSync(draftPath, "utf-8");
    if (!draftText.trim()) continue;

    beforeTotalBlocked += beforeBlocked;
    const checkRes = await recheckAndIngestDraft(db, ep.ep_uid, draftText);
    const afterBlocked = countBlockedGroups(db, ep.ep_uid);
    afterTotalBlocked += afterBlocked;

    results.push({
      ep_uid: ep.ep_uid,
      episode_id: ep.episode_id,
      before_blocked: beforeBlocked,
      after_blocked: afterBlocked,
      errors_count: checkRes.check.errors.length,
    });
  }

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return {
    ok: true,
    checked_episodes: results.length,
    before_total_blocked: beforeTotalBlocked,
    after_total_blocked: afterTotalBlocked,
    results,
  };
}

export async function batchRepairGroupsWithAi(
  db: StudioDb,
  projectCode: string,
  opts: {
    items: Array<{ ep_uid: string; gids?: string[] }>;
    providerId?: string;
    extraInstruction?: string;
  },
): Promise<{
  ok: boolean;
  repaired_episodes: number;
  results: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
    ok: boolean;
    before_blocked: number;
    after_blocked: number;
    error?: string;
  }>;
}> {
  const proj = db.prepare("SELECT * FROM projects WHERE project_code = ?").get(projectCode) as ProjectRow | undefined;
  if (!proj) throw new Error(`未找到项目 ${projectCode}`);
  if (!Array.isArray(opts.items) || opts.items.length === 0) {
    throw new Error("请至少选择一集或一个错误组进行 AI 修复");
  }

  const results: Array<{
    ep_uid: string;
    episode_id: string;
    gids: string[];
    ok: boolean;
    before_blocked: number;
    after_blocked: number;
    error?: string;
  }> = [];

  let cursor = 0;
  const workerCount = Math.min(2, opts.items.length);
  const runOne = async (item: { ep_uid: string; gids?: string[] }) => {
    const ep = db
      .prepare("SELECT * FROM episodes WHERE ep_uid = ? AND project_code = ?")
      .get(item.ep_uid, projectCode) as EpisodeRow | undefined;
    if (!ep) return;

    const beforeBlocked = countBlockedGroups(db, ep.ep_uid);
    const epGroups = db
      .prepare("SELECT * FROM draw_groups WHERE ep_uid = ? ORDER BY order_index ASC")
      .all(ep.ep_uid) as DrawGroupRow[];

    const targetGids = Array.isArray(item.gids) && item.gids.length > 0 ? item.gids : [];

    try {
      if (targetGids.length > 0) {
        // Sequential within the same episode to avoid draft.md race conditions
        for (const gid of targetGids) {
          const gRow = epGroups.find((g) => g.gid === gid);
          let errMsgs: string[] = [];
          if (gRow) {
            try {
              const sigs = JSON.parse(gRow.signals_json || "[]") as ContextSignal[];
              errMsgs = sigs.filter((s) => s.level === "error").map((s) => s.msg);
            } catch {
              errMsgs = [];
            }
            if (errMsgs.length === 0 && gRow.dirty_reason) errMsgs = [gRow.dirty_reason];
          }
          const repairNote = [
            opts.extraInstruction?.trim(),
            errMsgs.length > 0
              ? `【定向修错任务】请严格保留本组剧情与时长，重点修复 ${gid} 的以下阻塞问题：\n${errMsgs
                  .map((m) => `- ${m}`)
                  .join("\n")}`
              : `请修复 ${gid} 的技术校验错误并输出合规格式。`,
          ]
            .filter(Boolean)
            .join("\n\n");

          await generateEpisodePrompts(db, {
            epUid: ep.ep_uid,
            groupGid: gid,
            providerId: opts.providerId,
            extraInstruction: repairNote,
          });
        }
      } else {
        const allErrs: string[] = [];
        for (const gRow of epGroups) {
          try {
            const sigs = JSON.parse(gRow.signals_json || "[]") as ContextSignal[];
            for (const s of sigs) {
              if (s.level === "error" && !allErrs.includes(s.msg)) allErrs.push(s.msg);
            }
          } catch {
            // ignore
          }
        }
        const repairNote = [
          opts.extraInstruction?.trim(),
          allErrs.length > 0
            ? `【全集定向修错任务】请重点修复以下校验报错（特别是对白核对或结构问题）：\n${allErrs
                .slice(0, 12)
                .map((m) => `- ${m}`)
                .join("\n")}`
            : undefined,
        ]
          .filter(Boolean)
          .join("\n\n");

        await generateEpisodePrompts(db, {
          epUid: ep.ep_uid,
          providerId: opts.providerId,
          extraInstruction: repairNote || undefined,
        });
      }

      results.push({
        ep_uid: ep.ep_uid,
        episode_id: ep.episode_id,
        gids: targetGids,
        ok: true,
        before_blocked: beforeBlocked,
        after_blocked: countBlockedGroups(db, ep.ep_uid),
      });
    } catch (err) {
      results.push({
        ep_uid: ep.ep_uid,
        episode_id: ep.episode_id,
        gids: targetGids,
        ok: false,
        before_blocked: beforeBlocked,
        after_blocked: countBlockedGroups(db, ep.ep_uid),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < opts.items.length) {
        const idx = cursor;
        cursor += 1;
        await runOne(opts.items[idx]);
      }
    }),
  );

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return {
    ok: results.every((r) => r.ok),
    repaired_episodes: results.filter((r) => r.ok).length,
    results,
  };
}

export async function batchAutoFixSafeIssues(
  db: StudioDb,
  projectCode: string,
): Promise<{
  ok: boolean;
  fixed_missing_assets: Array<{
    target: string;
    tag: string;
    updated_episodes: number;
    replacements: number;
  }>;
  fixed_unbound_tags: Array<{
    tag: string;
    updated_episodes: number;
    replacements: number;
  }>;
  rechecked_episodes: number;
  before_blocked_episodes: number;
  after_blocked_episodes: number;
  before_blocked_groups: number;
  after_blocked_groups: number;
  remaining_issues: number;
}> {
  const beforeReport = getProjectIssuesReport(db, projectCode);
  const fixedMissingAssets: Array<{
    target: string;
    tag: string;
    updated_episodes: number;
    replacements: number;
  }> = [];
  const fixedUnboundTags: Array<{
    tag: string;
    updated_episodes: number;
    replacements: number;
  }> = [];

  for (const m of beforeReport.missing_asset_targets) {
    const top = m.suggested_global_assets[0];
    if (!top) continue;
    const targetLower = m.target.trim().toLowerCase();
    const isExact =
      top.tag_name.replace(/^@/, "").toLowerCase() === targetLower ||
      (top.script_alias || "").trim().toLowerCase() === targetLower;
    if (!isExact) continue;

    const res = await batchFixMissingAsset(db, projectCode, {
      target: m.target,
      action: "map_asset",
      target_asset_uid: top.asset_uid,
      ensure_binding: true,
      run_check: true,
    });
    if (res.updated_episodes > 0) {
      fixedMissingAssets.push({
        target: m.target,
        tag: top.tag_name,
        updated_episodes: res.updated_episodes,
        replacements: res.total_replacements,
      });
    }
  }

  const midReport = getProjectIssuesReport(db, projectCode);
  for (const u of midReport.unbound_tag_targets) {
    if (!u.matched_global_asset) continue;
    const res = await batchFixUnboundTag(db, projectCode, {
      tag: u.tag,
      action: "add_binding",
      target_asset_uid: u.matched_global_asset.asset_uid,
      run_check: true,
    });
    if (res.updated_episodes > 0) {
      fixedUnboundTags.push({
        tag: u.tag,
        updated_episodes: res.updated_episodes,
        replacements: res.total_replacements,
      });
    }
  }

  const recheckRes = await batchRecheckProject(db, projectCode, { only_blocked: true });
  const afterReport = getProjectIssuesReport(db, projectCode);

  sseHub.broadcast("episodes:updated", { project_code: projectCode });
  return {
    ok: true,
    fixed_missing_assets: fixedMissingAssets,
    fixed_unbound_tags: fixedUnboundTags,
    rechecked_episodes: recheckRes.checked_episodes,
    before_blocked_episodes: beforeReport.summary.total_episodes_with_issues,
    after_blocked_episodes: afterReport.summary.total_episodes_with_issues,
    before_blocked_groups: beforeReport.summary.total_blocked_groups,
    after_blocked_groups: afterReport.summary.total_blocked_groups,
    remaining_issues: afterReport.summary.total_issues,
  };
}
