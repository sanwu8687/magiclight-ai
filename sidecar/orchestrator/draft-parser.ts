import { computeStringMd5 } from "./fingerprint.js";
import type { AssetRow, ContextSignal, GroupBinding, ParsedShot } from "./types.js";

export interface ParsedGroup {
  gid: string;
  orderIndex: number;
  seconds: number;
  aspect: string;
  bindings: GroupBinding[];
  shots: ParsedShot[];
  promptClean: string;
  hGroup: string;
}

export interface ParseDraftResult {
  groups: ParsedGroup[];
  signals: ContextSignal[];
}

const SECTION_HEADERS: Record<string, string> = {
  "【画面风格与环境】": "画面风格与环境",
  "【参考绑定】": "参考绑定",
  "【参考】": "参考绑定",
  "【本场空间站位】": "本场空间站位",
  "【场景锚点与开场】": "本场空间站位",
  "【空间与开场】": "本场空间站位",
  "【人物声音】": "人物声音",
  "【逐镜画面与声音】": "逐镜画面与声音",
  "【结束状态】": "结束状态",
};

const GROUP_HEADER_RE = /^【(G[1-9][0-9]*)｜([0-9]+(?:\.[0-9]+)?)秒｜([1-9][0-9]*:[1-9][0-9]*)】$/;
const FENCE_RE = /^(`{3,}|~{3,})(.*)$/;
const SHOT_HEADER_RE =
  /^镜头([1-9][0-9]*)\s*(?:〔([0-9]+(?:\.[0-9]+)?)[–\-]([0-9]+(?:\.[0-9]+)?)秒〕|[（(](?:时间[：:\s]*)?([0-9]+(?:\.[0-9]+)?)[–\-]([0-9]+(?:\.[0-9]+)?)s?[）)])[：:\s]*(.*)$/;
const QUOTE_RE = /(?:“([^”\n]+)”|"([^"\n]+)"|「([^」\n]+)」|『([^』\n]+)』)/g;
const MISSING_ASSET_RE = /\[MISSING_ASSET:\s*([^\]]+)\]/g;

interface RawBlock {
  lineNo: number;
  headline: string;
  lines: string[];
}

function extractGroupBlocks(text: string): RawBlock[] {
  const fenced: RawBlock[] = [];
  const plain: RawBlock[] = [];
  let fence: string | null = null;
  let current: RawBlock | null = null;

  const rawLines = text.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx].trim();
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const suffix = fenceMatch[2];
      if (fence === null) {
        fence = marker;
        current = null;
        continue;
      }
      if (marker[0] === fence[0] && marker.length >= fence.length && !suffix) {
        fence = null;
        current = null;
        continue;
      }
    }
    if (/^【G[1-9][0-9]*｜/.test(line)) {
      current = { lineNo: idx + 1, headline: line, lines: [] };
      if (fence) fenced.push(current);
      else plain.push(current);
    } else if (current !== null) {
      current.lines.push(line);
    }
  }

  return fenced.length > 0 ? fenced : plain;
}

function normalizeTag(tag: string): string {
  const clean = tag.trim().replace(/^`|`$/g, "");
  return clean.startsWith("@") ? clean : `@${clean}`;
}

export function parseDraftMarkdown(
  draftText: string,
  capacity: number,
  manifestAssets: AssetRow[] = [],
  softMaxAssets = 8,
): ParseDraftResult {
  const signals: ContextSignal[] = [];
  const groups: ParsedGroup[] = [];

  const totalMissingCounts = new Map<string, number>();
  for (const m of draftText.matchAll(MISSING_ASSET_RE)) {
    const target = m[1]?.trim();
    if (target) {
      totalMissingCounts.set(target, (totalMissingCounts.get(target) ?? 0) + 1);
    }
  }

  const blocks = extractGroupBlocks(draftText);
  if (blocks.length === 0) {
    for (const [target, count] of totalMissingCounts) {
      signals.push({
        code: "ERR_MISSING_ASSET_TAG",
        level: "error",
        target,
        msg:
          count > 1
            ? `分镜师检测到剧本存在缺失资产：[MISSING_ASSET: ${target}]（共 ${count} 处）`
            : `分镜师检测到剧本存在缺失资产：[MISSING_ASSET: ${target}]`,
      });
    }
    signals.push({
      code: "ERR_NO_GROUPS",
      level: "error",
      msg: "未在 draft.md 中解析到任何【G1｜秒｜画幅】生成组代码块",
    });
    return { groups, signals };
  }

  const inBlockMissingCounts = new Map<string, number>();

  const assetByTag = new Map<string, AssetRow>();
  for (const a of manifestAssets) {
    const norm = normalizeTag(a.tag_name);
    if (!assetByTag.has(norm) || a.episode_id !== null) {
      assetByTag.set(norm, a);
    }
  }

  const seenGids = new Set<string>();

  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx];
    const headMatch = GROUP_HEADER_RE.exec(block.headline);
    if (!headMatch) {
      signals.push({
        code: "ERR_GROUP_HEADER",
        level: "error",
        msg: `第 ${block.lineNo} 行组头格式错误：${block.headline}`,
      });
      continue;
    }

    const gid = headMatch[1];
    const seconds = Number(headMatch[2]);
    const aspect = headMatch[3];

    if (seenGids.has(gid)) {
      signals.push({
        code: "ERR_DUPLICATE_GID",
        level: "error",
        group: gid,
        msg: `${gid} 组号重复`,
      });
    }
    seenGids.add(gid);

    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > capacity) {
      signals.push({
        code: "ERR_CAPACITY_EXCEEDED",
        level: "error",
        group: gid,
        msg: `${gid} 时长 ${seconds}s 超出当前容量上限 ${capacity}s`,
      });
    }

    const sections: Record<string, string[]> = {};
    let currentSection: string | null = null;
    for (const ln of block.lines) {
      if (ln in SECTION_HEADERS) {
        currentSection = SECTION_HEADERS[ln];
        if (!sections[currentSection]) sections[currentSection] = [];
      } else if (ln && !ln.startsWith("```") && !ln.startsWith("~~~")) {
        if (currentSection) {
          sections[currentSection].push(ln);
        }
      }
    }

    // Parse bindings
    const bindings: GroupBinding[] = [];
    const bindingLines = sections["参考绑定"] ?? [];
    if (!(bindingLines.length === 1 && bindingLines[0] === "无参考")) {
      for (const ln of bindingLines) {
        if ((ln.startsWith("（") || ln.startsWith("(")) && (ln.endsWith("）") || ln.endsWith(")"))) {
          continue;
        }
        const fields = ln.split("｜").map((s) => s.trim().replace(/^`|`$/g, ""));
        if (fields.length !== 3 || fields.some((f) => !f)) {
          signals.push({
            code: "ERR_BINDING_FORMAT",
            level: "error",
            group: gid,
            msg: `${gid}【参考绑定】需为「剧本称呼｜@参考图去后缀｜作用」三列：${ln}`,
          });
          continue;
        }
        const [name, rawTag, duty] = fields;
        const tag = normalizeTag(rawTag);
        const matched = assetByTag.get(tag);
        const missing =
          manifestAssets.length > 0 && (!matched || matched.status === "MISSING");
        if (missing) {
          signals.push({
            code: "ERR_UNBOUND_ASSET",
            level: "error",
            group: gid,
            target: tag,
            msg: `${gid} 引用的资产 ${tag} 在本集资产清单中缺失或未就绪`,
          });
        }
        bindings.push({
          name,
          tag,
          duty,
          file: matched?.rel_path ?? undefined,
          asset_uid: matched?.asset_uid,
          file_md5: matched?.file_md5 ?? null,
          missing,
        });
      }
    }

    if (bindings.length > softMaxAssets) {
      signals.push({
        code: "WARN_ASSET_SOFT_LIMIT",
        level: "warn",
        group: gid,
        msg: `${gid} 绑定参考图共 ${bindings.length} 张，超过建议软上限 ${softMaxAssets} 张（Seedance 2.5 硬件上限为 30 张）`,
      });
    }

    // Parse shots
    const shots: ParsedShot[] = [];
    const shotLines = sections["逐镜画面与声音"] ?? [];
    for (const ln of shotLines) {
      const sm = SHOT_HEADER_RE.exec(ln);
      if (sm) {
        const num = Number(sm[1]);
        const start = Number(sm[2] ?? sm[4]);
        const end = Number(sm[3] ?? sm[5]);
        shots.push({
          num,
          start,
          end,
          position: "",
          camera: "",
          performance: "",
          lines: [],
        });
        const inlineDesc = (sm[6] ?? "").trim();
        if (inlineDesc) {
          shots[shots.length - 1].performance = inlineDesc;
        }
      } else if (shots.length > 0) {
        const cur = shots[shots.length - 1];
        if (ln.startsWith("镜头位置：") || ln.startsWith("镜头位置:")) {
          cur.position = ln.replace(/^镜头位置[：:]/, "").trim();
        } else if (ln.startsWith("运镜：") || ln.startsWith("运镜:")) {
          cur.camera = ln.replace(/^运镜[：:]/, "").trim();
        } else if (ln.startsWith("表演：") || ln.startsWith("表演:")) {
          cur.performance = ln.replace(/^表演[：:]/, "").trim();
          for (const qm of cur.performance.matchAll(QUOTE_RE)) {
            const spoken = qm[1] ?? qm[2] ?? qm[3] ?? qm[4];
            if (spoken) cur.lines.push(spoken);
          }
        } else {
          cur.performance = cur.performance ? `${cur.performance}\n${ln}` : ln;
          for (const qm of ln.matchAll(QUOTE_RE)) {
            const spoken = qm[1] ?? qm[2] ?? qm[3] ?? qm[4];
            if (spoken) cur.lines.push(spoken);
          }
        }
      }
    }

    const promptClean = [block.headline, ...block.lines].join("\n").trim();

    const groupMissingCounts = new Map<string, number>();
    for (const m of promptClean.matchAll(MISSING_ASSET_RE)) {
      const target = m[1]?.trim();
      if (target) {
        groupMissingCounts.set(target, (groupMissingCounts.get(target) ?? 0) + 1);
        inBlockMissingCounts.set(target, (inBlockMissingCounts.get(target) ?? 0) + 1);
      }
    }
    for (const [target, count] of groupMissingCounts) {
      signals.push({
        code: "ERR_MISSING_ASSET_TAG",
        level: "error",
        group: gid,
        target,
        msg:
          count > 1
            ? `${gid} 存在缺失资产：[MISSING_ASSET: ${target}]（共 ${count} 处）`
            : `${gid} 存在缺失资产：[MISSING_ASSET: ${target}]`,
      });
    }

    groups.push({
      gid,
      orderIndex: bIdx + 1,
      seconds,
      aspect,
      bindings,
      shots,
      promptClean,
      hGroup: computeStringMd5(promptClean),
    });
  }

  for (const [target, totalCount] of totalMissingCounts) {
    const orphanCount = totalCount - (inBlockMissingCounts.get(target) ?? 0);
    if (orphanCount > 0) {
      signals.push({
        code: "ERR_MISSING_ASSET_TAG",
        level: "error",
        target,
        msg:
          orphanCount > 1
            ? `分镜师检测到剧本存在缺失资产：[MISSING_ASSET: ${target}]（组外共 ${orphanCount} 处）`
            : `分镜师检测到剧本存在缺失资产：[MISSING_ASSET: ${target}]`,
      });
    }
  }

  return { groups, signals };
}

export interface RetimedShotRange {
  num: number;
  start: number;
  end: number;
  duration: number;
}

function formatRetimedSeconds(val: number): string {
  const rounded = Math.round(val * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function retimeGroupPrompt(
  promptText: string,
  shotDurations: number[],
): {
  promptText: string;
  totalSeconds: number;
  ranges: RetimedShotRange[];
} {
  const lines = promptText.split(/\r?\n/);
  const ranges: RetimedShotRange[] = [];
  let shotIdx = 0;
  let cursor = 0;

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    const sm = SHOT_HEADER_RE.exec(trimmed);
    if (!sm) return line;

    const shotNum = Number(sm[1]);
    const origStart = Number(sm[2] ?? sm[4]);
    const origEnd = Number(sm[3] ?? sm[5]);
    const origDur = Math.max(0.5, Math.round((origEnd - origStart) * 10) / 10);
    const req = shotDurations[shotIdx];
    const dur =
      typeof req === "number" && Number.isFinite(req) && req > 0
        ? Math.round(req * 10) / 10
        : origDur;

    const start = Math.round(cursor * 10) / 10;
    const end = Math.round((cursor + dur) * 10) / 10;
    cursor = end;
    shotIdx += 1;

    ranges.push({ num: shotNum, start, end, duration: dur });
    const inlineDesc = (sm[6] ?? "").trim();
    const header = `镜头${shotNum}〔${formatRetimedSeconds(start)}–${formatRetimedSeconds(end)}秒〕：`;
    return inlineDesc ? `${header}${inlineDesc}` : header;
  });

  if (ranges.length === 0) {
    throw new Error("未在提示词中找到可调时的 镜头N〔start–end秒〕 行");
  }

  const totalSeconds = Math.round(cursor * 10) / 10;
  for (let i = 0; i < updatedLines.length; i += 1) {
    const hm = GROUP_HEADER_RE.exec(updatedLines[i].trim());
    if (hm) {
      updatedLines[i] = `【${hm[1]}｜${formatRetimedSeconds(totalSeconds)}秒｜${hm[3]}】`;
      break;
    }
  }

  return {
    promptText: updatedLines.join("\n"),
    totalSeconds,
    ranges,
  };
}
