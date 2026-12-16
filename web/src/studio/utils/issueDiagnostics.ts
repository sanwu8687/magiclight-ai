import type {
  ContextSignal,
  IssueCategory,
  StudioAsset,
  StudioDrawGroup,
} from "../types";

export interface IssueLineMatch {
  lineNo: number;
  text: string;
  startOffset: number;
  endOffset: number;
  token?: string;
}

export type InlineQuickAction =
  | {
      kind: "apply_text";
      label: string;
      tone?: "primary" | "amber" | "danger";
      nextText: string;
      summary: string;
    }
  | {
      kind: "open_retime";
      label: string;
    }
  | {
      kind: "open_batch_modal";
      label: string;
      tab: "missing_assets" | "all_issues" | "find_replace";
      filter?: string;
    }
  | {
      kind: "ai_regen";
      label: string;
    };

export interface GroupIssueDiagnosis {
  id: string;
  category: IssueCategory;
  categoryLabel: string;
  rawMsg: string;
  rootCause: string;
  fixGuide: string;
  matchedLines: IssueLineMatch[];
  quickActions: InlineQuickAction[];
}

const CATEGORY_LABELS: Record<IssueCategory, string> = {
  MISSING_ASSET: "缺失资产",
  UNBOUND_TAG: "未登记标签",
  DIALOGUE: "对白核对",
  TIMING: "时长/语速",
  PSEUDO_CUT: "伪切镜",
  BINDING_RANGE: "镜号区间",
  OTHER: "格式/规范",
};

interface TextLineInfo {
  lineNo: number;
  text: string;
  startOffset: number;
  endOffset: number;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeTag(tag: string): string {
  const clean = tag.trim().replace(/^`|`$/g, "");
  return clean.startsWith("@") ? clean : `@${clean}`;
}

function computeLinesWithOffsets(text: string): TextLineInfo[] {
  const lines: TextLineInfo[] = [];
  let lineNo = 1;
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || text[i] === "\n") {
      const end = i > start && text[i - 1] === "\r" ? i - 1 : i;
      lines.push({
        lineNo,
        text: text.slice(start, end),
        startOffset: start,
        endOffset: end,
      });
      lineNo += 1;
      start = i + 1;
    }
  }
  return lines;
}

function findMatchingLines(
  lines: TextLineInfo[],
  predicate: (line: TextLineInfo, section: string | null, shotNum: number | null) => {
    matched: boolean;
    token?: string;
    tokenIndex?: number;
  },
  limit = 6,
): IssueLineMatch[] {
  const out: IssueLineMatch[] = [];
  let section: string | null = null;
  let shotNum: number | null = null;

  for (const ln of lines) {
    const trimmed = ln.text.trim();
    if (/^【[^】]+】$/.test(trimmed) && !/^【G\d+｜/.test(trimmed)) {
      section = trimmed;
      shotNum = null;
    } else {
      const sm = /^镜头(\d+)/.exec(trimmed);
      if (sm) {
        shotNum = Number(sm[1]);
      }
    }

    const res = predicate(ln, section, shotNum);
    if (res.matched) {
      let startOffset = ln.startOffset;
      let endOffset = ln.endOffset;
      if (res.token && typeof res.tokenIndex === "number" && res.tokenIndex >= 0) {
        startOffset = ln.startOffset + res.tokenIndex;
        endOffset = startOffset + res.token.length;
      }
      out.push({
        lineNo: ln.lineNo,
        text: trimmed.slice(0, 90),
        startOffset,
        endOffset,
        token: res.token,
      });
      if (out.length >= limit) break;
    }
  }
  return out;
}

function buildBindingLine(asset: StudioAsset, aliasOverride?: string): string {
  const normTag = normalizeTag(asset.tag_name);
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

function insertBindingIntoPrompt(
  promptText: string,
  tag: string,
  bindingLine: string,
): string {
  const normTag = normalizeTag(tag);
  const eol = promptText.includes("\r\n") ? "\r\n" : "\n";
  const lines = promptText.split(/\r?\n/);

  let headerIdx = -1;
  let endIdx = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === "【参考绑定】" || trimmed === "【参考】") {
      headerIdx = i;
      continue;
    }
    if (headerIdx >= 0 && /^【[^】]+】$/.test(trimmed)) {
      endIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return promptText;

  let noRefIdx = -1;
  let lastNonEmpty = headerIdx;
  for (let i = headerIdx + 1; i < endIdx; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    lastNonEmpty = i;
    if (trimmed === "无参考") noRefIdx = i;
    const cols = trimmed.split("｜").map((c) => c.trim().replace(/^`|`$/g, ""));
    if (cols.length >= 2 && normalizeTag(cols[1]) === normTag) {
      return promptText; // Already bound
    }
  }

  if (noRefIdx >= 0) {
    lines[noRefIdx] = bindingLine;
  } else {
    lines.splice(lastNonEmpty + 1, 0, bindingLine);
  }
  return lines.join(eol);
}

function stripAtTagOutsideBindings(promptText: string, tag: string): string {
  const normTag = normalizeTag(tag);
  const bare = normTag.replace(/^@/, "");
  const re = new RegExp(`\`?${escapeRegExp(normTag)}\`?(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`, "g");
  const eol = promptText.includes("\r\n") ? "\r\n" : "\n";
  const lines = promptText.split(/\r?\n/);
  let inBindings = false;

  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed === "【参考绑定】" || trimmed === "【参考】") {
      inBindings = true;
      return line;
    }
    if (/^【[^】]+】$/.test(trimmed)) {
      inBindings = false;
      return line;
    }
    if (inBindings) return line;
    return line.replace(re, bare);
  });
  return updated.join(eol);
}

function stripMissingMarkerInPrompt(promptText: string, target: string): string {
  const esc = escapeRegExp(target.trim());
  let text = promptText;
  text = text.replace(new RegExp(`^[^\\n｜]*｜\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*｜[^\\n]*\\r?\\n?`, "gm"), "");
  text = text.replace(/(【参考(?:绑定)?】\r?\n)(?=(?:【[^】]+】|```|~~~|$))/g, "$1无参考\n");
  text = text.replace(new RegExp(`[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[）)]`, "g"), "");
  text = text.replace(new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]\\s*[，,、]\\s*`, "g"), "");
  text = text.replace(new RegExp(`[，,、]\\s*\\[MISSING_ASSET:\\s*${esc}\\]`, "g"), "");
  text = text.replace(new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]`, "g"), target.trim());
  return text;
}

function mapMissingMarkerInPrompt(
  promptText: string,
  target: string,
  asset: StudioAsset,
): string {
  const esc = escapeRegExp(target.trim());
  const normTag = normalizeTag(asset.tag_name);
  const trailingSpacer = (match: string, offset: number, full: string): string => {
    const nextChar = full[offset + match.length] || "";
    return /[A-Za-z0-9_\u4e00-\u9fff]/.test(nextChar) ? " " : "";
  };

  let text = promptText;
  text = text.replace(
    new RegExp(`${esc}\\s*[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[）)]`, "g"),
    (match, ...rest) => `${normTag}${trailingSpacer(match, Number(rest[rest.length - 2]), String(rest[rest.length - 1]))}`,
  );
  text = text.replace(
    new RegExp(`${esc}\\s*[（(]\\s*\\[MISSING_ASSET:\\s*${esc}\\]\\s*[，,、]\\s*`, "g"),
    `${normTag}（`,
  );
  text = text.replace(
    new RegExp(`([（(][^）)\\n]*?)${esc}\\s*[，,、]\\s*\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
    (match, prefix, ...rest) => `${prefix}${normTag}${trailingSpacer(match, Number(rest[rest.length - 2]), String(rest[rest.length - 1]))}`,
  );
  text = text.replace(
    new RegExp(`\\[MISSING_ASSET:\\s*${esc}\\]`, "g"),
    (match, ...rest) => `${normTag}${trailingSpacer(match, Number(rest[rest.length - 2]), String(rest[rest.length - 1]))}`,
  );

  return insertBindingIntoPrompt(text, normTag, buildBindingLine(asset, target.trim()));
}

export function classifyIssueMessage(msg: string, explicitCategory?: IssueCategory): IssueCategory {
  if (explicitCategory) return explicitCategory;
  if (/\[MISSING_ASSET:\s*([^\]]+)\]/.test(msg)) return "MISSING_ASSET";
  if (msg.includes("生效镜号区间") || msg.includes("区间重叠")) return "BINDING_RANGE";
  if (
    /未在【参考绑定】登记的标签\s+@/.test(msg) ||
    /标签\s+@[^\s]+\s+与已知图片文件名不匹配/.test(msg) ||
    /引用的资产\s+@[^\s]+\s+在本集资产清单中缺失/.test(msg)
  ) {
    return "UNBOUND_TAG";
  }
  if (msg.includes("对白核对") || msg.includes("对白源文件")) return "DIALOGUE";
  if (msg.includes("伪切镜")) return "PSEUDO_CUT";
  if (/语速需约|容量上限|时码|组长/.test(msg)) return "TIMING";
  return "OTHER";
}

export function describeIssueRootCauseAndFix(
  msg: string,
  explicitCategory?: IssueCategory,
): {
  category: IssueCategory;
  categoryLabel: string;
  rootCause: string;
  fixGuide: string;
} {
  const category = classifyIssueMessage(msg, explicitCategory);
  const categoryLabel = CATEGORY_LABELS[category];

  if (category === "MISSING_ASSET") {
    const target = /\[MISSING_ASSET:\s*([^\]]+)\]/.exec(msg)?.[1]?.trim() || "该资产";
    return {
      category,
      categoryLabel,
      rootCause: `本集资产白名单中没有「${target}」的参考图，分镜师按规输出了阻塞标记 [MISSING_ASSET: ${target}]。`,
      fixGuide: `方案①：若全本资产库已有对应人物/场景图，在批改中心将「${target}」一键映射到该 @标签 并补登【参考绑定】；方案②：若该角色无需参考图（如背影/路人），可一键去除标记转为纯文本。`,
    };
  }

  if (category === "UNBOUND_TAG") {
    const tagMatch =
      /(?:未在【参考绑定】登记的标签|引用的资产|标签)\s+(@[^\s，。；：、（）()【】]+)/.exec(msg)?.[1] ||
      "@标签";
    const isFileMismatch = msg.includes("与已知图片文件名不匹配");
    return {
      category,
      categoryLabel,
      rootCause: isFileMismatch
        ? `【参考绑定】中登记的 ${tagMatch} 在本集已绑定的图片文件名里找不到对应参考图（常见于漏绑或名字写错）。`
        : `正文/栏目中引用了 ${tagMatch}，但本组【参考绑定】列表里遗漏登记该标签，提交即梦时无法把 ${tagMatch} 映射成参考图节点。`,
      fixGuide: isFileMismatch
        ? `请到「1. 立项与资产」将对应参考图映射给本集，或在【参考绑定】中改为本集已有资产名；如无需绑定图，可去掉 ${tagMatch} 的 @ 符号改为纯文本。`
        : `方案①：若该角色/场景已有参考图，在【参考绑定】补一行「称呼｜${tagMatch}｜本组作用」；方案②：若本组无需此图（或仅作纯文字提及），将正文中的 ${tagMatch} 去掉 @ 符号即可。`,
    };
  }

  if (category === "PSEUDO_CUT") {
    return {
      category,
      categoryLabel,
      rootCause: `单条「镜头N」的描写中同时包含了“前X秒…后Y秒…”两段不同景别或时间跳切，会导致 Seedance 画面切镜混乱或抽搐。`,
      fixGuide: `将这一个镜头拆分为两个独立的连续镜头（更新「镜头N〔a–b秒〕」和「镜头N+1〔b–c秒〕」，并各写独立的三行「镜头位置 / 运镜 / 表演」），或改用「AI 定向修复本组」自动拆分。`,
    };
  }

  if (category === "BINDING_RANGE") {
    const tagMatch = /(@[^\s，。；：、（）()【】]+)/.exec(msg)?.[1] || "多状态变体";
    return {
      category,
      categoryLabel,
      rootCause: msg.includes("超出")
        ? `${tagMatch} 在【参考绑定】的职责描述里限定了生效镜号区间（如“镜头1–2”），但后续镜号的正文仍然引用了它。`
        : `同组同时绑定了同一角色/场景的多个造型变体，必须给每个变体标注互不重叠的生效镜号区间（如“（镜头1–2）”与“（镜头3–5）”）。`,
      fixGuide: `方案①：扩大【参考绑定】中 ${tagMatch} 末尾的（镜头X–Y）区间使其覆盖实际引用镜号；方案②：将超出镜号里的 ${tagMatch} 改为该镜对应的正确状态标签或普通称呼；也可点击「AI 定向修复本组」。`,
    };
  }

  if (category === "TIMING") {
    if (msg.includes("语速需约")) {
      return {
        category,
        categoryLabel,
        rootCause: `该镜头分配的秒数过短，按正常语速无法说完引号内的全部台词（会导致音画不同步或吞词）。`,
        fixGuide: `点击「去波纹调时」一键按语速补齐该镜头秒数，后续镜头与组总长会自动顺延；若总长超上限，可微调其他无对白镜头的秒数。`,
      };
    }
    return {
      category,
      categoryLabel,
      rootCause: `组头声明的总时长、单镜起止时码衔接或容量上限（15s/30s）未对齐，导致时间轴校验不通过。`,
      fixGuide: `打开「调时」工具确认各镜时长与组总长连续衔接（从 0 秒起算且不超过容量上限），或直接调整组头与末镜时码保持一致。`,
    };
  }

  if (category === "DIALOGUE") {
    return {
      category,
      categoryLabel,
      rootCause: `校验脚本比对原文对白与分镜引号台词时发现差异：可能是漏翻/错字、把拟声词（如“哒、哒、哒”）放进了双引号、或双语剧本中的「注：/说明：」被误抽成说话人。`,
      fixGuide: `先点击「全剧重新体检」或「重新体检本集」（系统已屏蔽双语剧本误抽）；若仍有报错，请核对本集引号内台词是否与剧本逐字一致，并把拟声词的双引号改为普通文字。`,
    };
  }

  if (msg.includes("禁用词")) {
    const word = /禁用词「([^」]+)」/.exec(msg)?.[1] || "禁用词";
    return {
      category,
      categoryLabel,
      rootCause: `出现了易导致 Seedance 面部崩坏的极端词「${word}」。`,
      fixGuide: `将「${word}」替换为具体、克制的微表情动作描写（如眼神聚焦、眼底泛泪、咬紧下颌、肩线绷直），或点「AI 定向修复本组」。`,
    };
  }

  if (msg.includes("跨组依赖词")) {
    return {
      category,
      categoryLabel,
      rootCause: `本组包含“沿用上一组 / 同上一组 / 位置同前”等相对指代，但即梦每组提示词都是独立抽卡的，无法读取上一组文本。`,
      fixGuide: `把空间站位、光影环境和人物朝向写全写具体，删除“同上一组”等依赖词，或点「AI 定向修复本组」。`,
    };
  }

  return {
    category,
    categoryLabel,
    rootCause: `该组提示词未满足 Seedance 技术规范：${msg}`,
    fixGuide: `请对照上方具体提示定位对应段落并补全格式（如五段栏目顺序、三行「镜头位置 / 运镜 / 表演」结构或三列参考绑定），也可点击「AI 定向修复本组」自动修正。`,
  };
}

export function diagnoseGroupIssues(
  group: StudioDrawGroup,
  promptText: string,
  globalAssets: StudioAsset[],
  episodeAssets: StudioAsset[],
): GroupIssueDiagnosis[] {
  let msgs: string[] = [];
  if (group.status === "BLOCKED") {
    try {
      const sigs = JSON.parse(group.signals_json || "[]") as ContextSignal[];
      msgs = Array.from(new Set(sigs.filter((s) => s.level === "error").map((s) => s.msg)));
    } catch {
      msgs = [];
    }
  }
  if (msgs.length === 0 && group.dirty_reason && (group.status === "BLOCKED" || group.status === "DIRTY")) {
    msgs = [group.dirty_reason];
  }
  if (msgs.length === 0) return [];

  const lines = computeLinesWithOffsets(promptText);
  const readyEpisodeByTag = new Map<string, StudioAsset>();
  for (const a of episodeAssets) {
    if (a.status === "READY") readyEpisodeByTag.set(normalizeTag(a.tag_name), a);
  }
  const readyGlobalByTag = new Map<string, StudioAsset>();
  for (const a of globalAssets) {
    if (a.status === "READY") readyGlobalByTag.set(normalizeTag(a.tag_name), a);
  }

  return msgs.map((rawMsg, idx) => {
    const desc = describeIssueRootCauseAndFix(rawMsg);
    let matchedLines: IssueLineMatch[] = [];
    const quickActions: InlineQuickAction[] = [];

    if (desc.category === "UNBOUND_TAG") {
      const tag =
        /(?:未在【参考绑定】登记的标签|引用的资产|标签)\s+(@[^\s，。；：、（）()【】]+)/.exec(
          rawMsg,
        )?.[1] || "";
      const normTag = tag ? normalizeTag(tag) : "";
      const secMatch = /(【[^】]+】)/.exec(rawMsg)?.[1] || null;
      const shotMatch = /镜头(\d+)/.exec(rawMsg)?.[1];
      const targetShot = shotMatch ? Number(shotMatch) : null;

      if (normTag) {
        const tagRe = new RegExp(`${escapeRegExp(normTag)}(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`);
        matchedLines = findMatchingLines(lines, (ln, sec, sNum) => {
          if (secMatch && sec !== secMatch) return { matched: false };
          if (targetShot !== null && sNum !== targetShot) return { matched: false };
          const m = tagRe.exec(ln.text);
          if (!m) return { matched: false };
          return { matched: true, token: m[0], tokenIndex: m.index };
        });

        const epMatch = readyEpisodeByTag.get(normTag);
        const globalMatch = readyGlobalByTag.get(normTag);
        const isFileMismatch = rawMsg.includes("与已知图片文件名不匹配");

        if (!isFileMismatch && (epMatch || globalMatch)) {
          const asset = epMatch || globalMatch!;
          const nextText = insertBindingIntoPrompt(
            promptText,
            normTag,
            buildBindingLine(asset),
          );
          if (nextText !== promptText) {
            quickActions.push({
              kind: "apply_text",
              label: `一键补登 ${normTag} 到【参考绑定】`,
              tone: "primary",
              nextText,
              summary: `已在【参考绑定】自动补入 ${normTag}`,
            });
          }
        }

        const stripped = stripAtTagOutsideBindings(promptText, normTag);
        if (stripped !== promptText) {
          quickActions.push({
            kind: "apply_text",
            label: `去掉本组 ${normTag} 的 @ 符号`,
            tone: "amber",
            nextText: stripped,
            summary: `已将本组正文中的 ${normTag} 转为纯文本「${normTag.replace(/^@/, "")}」`,
          });
        }

        quickActions.push({
          kind: "open_batch_modal",
          label: "全剧批量处理此标签",
          tab: "missing_assets",
          filter: normTag,
        });
      }
    } else if (desc.category === "MISSING_ASSET") {
      const target = /\[MISSING_ASSET:\s*([^\]]+)\]/.exec(rawMsg)?.[1]?.trim() || "";
      if (target) {
        const re = new RegExp(`\\[MISSING_ASSET:\\s*${escapeRegExp(target)}\\]`);
        matchedLines = findMatchingLines(lines, (ln) => {
          const m = re.exec(ln.text);
          return m ? { matched: true, token: m[0], tokenIndex: m.index } : { matched: false };
        });

        const epAsset =
          readyEpisodeByTag.get(`@${target}`) ||
          episodeAssets.find((a) => a.status === "READY" && a.script_alias === target);
        if (epAsset) {
          const nextText = mapMissingMarkerInPrompt(promptText, target, epAsset);
          if (nextText !== promptText) {
            quickActions.push({
              kind: "apply_text",
              label: `一键替换为本集资产 ${epAsset.tag_name}`,
              tone: "primary",
              nextText,
              summary: `已将 [MISSING_ASSET: ${target}] 替换为 ${epAsset.tag_name} 并补登【参考绑定】`,
            });
          }
        }

        const stripped = stripMissingMarkerInPrompt(promptText, target);
        if (stripped !== promptText) {
          quickActions.push({
            kind: "apply_text",
            label: "一键去标记转纯文本",
            tone: "amber",
            nextText: stripped,
            summary: `已移除 [MISSING_ASSET: ${target}] 标记并保留角色/场景名`,
          });
        }

        quickActions.push({
          kind: "open_batch_modal",
          label: "全剧批量映射/修复",
          tab: "missing_assets",
          filter: target,
        });
      }
    } else if (desc.category === "PSEUDO_CUT") {
      const targetShot = Number(/镜头(\d+)/.exec(rawMsg)?.[1] || 0) || null;
      matchedLines = findMatchingLines(lines, (ln, _sec, sNum) => {
        if (targetShot !== null && sNum !== targetShot) return { matched: false };
        const m = /前\s*[\d.]+\s*秒.*?后\s*[\d.]+\s*秒/.exec(ln.text);
        if (m) return { matched: true, token: m[0], tokenIndex: m.index };
        if (targetShot !== null && ln.text.trim().startsWith(`镜头${targetShot}`)) {
          return { matched: true };
        }
        return { matched: false };
      });
      quickActions.push({ kind: "ai_regen", label: "AI 定向修复本组" });
    } else if (desc.category === "BINDING_RANGE") {
      const tag = /(@[^\s，。；：、（）()【】]+)/.exec(rawMsg)?.[1] || "";
      const targetShot = Number(/镜头(\d+)/.exec(rawMsg)?.[1] || 0) || null;
      if (tag) {
        const tagRe = new RegExp(`${escapeRegExp(tag)}(?![A-Za-z0-9_\\-·\\u4e00-\\u9fff])`);
        matchedLines = findMatchingLines(lines, (ln, sec, sNum) => {
          const isBindingLine = sec === "【参考绑定】" || sec === "【参考】";
          const isTargetShot = targetShot !== null && sNum === targetShot;
          if (!isBindingLine && !isTargetShot && targetShot !== null) return { matched: false };
          const m = tagRe.exec(ln.text);
          return m ? { matched: true, token: m[0], tokenIndex: m.index } : { matched: false };
        });
      }
      quickActions.push({ kind: "ai_regen", label: "AI 定向修复本组" });
    } else if (desc.category === "TIMING") {
      const targetShot = Number(/镜头(\d+)/.exec(rawMsg)?.[1] || 0) || null;
      matchedLines = findMatchingLines(lines, (ln) => {
        if (targetShot !== null && ln.text.trim().startsWith(`镜头${targetShot}`)) {
          return { matched: true };
        }
        if (targetShot === null && /^【G\d+｜/.test(ln.text.trim())) {
          return { matched: true };
        }
        return { matched: false };
      });
      quickActions.push({ kind: "open_retime", label: "打开波纹调时一键补齐" });
    } else {
      const word = /禁用词「([^」]+)」/.exec(rawMsg)?.[1];
      const targetShot = Number(/镜头(\d+)/.exec(rawMsg)?.[1] || 0) || null;
      const isCrossGroup = rawMsg.includes("跨组依赖词");

      matchedLines = findMatchingLines(lines, (ln, _sec, sNum) => {
        if (targetShot !== null && sNum !== targetShot) return { matched: false };
        if (word) {
          const i = ln.text.indexOf(word);
          return i >= 0 ? { matched: true, token: word, tokenIndex: i } : { matched: false };
        }
        if (isCrossGroup) {
          const m = /(沿用上一组|同上一组|同前组|同上组|位置同前)/.exec(ln.text);
          return m ? { matched: true, token: m[0], tokenIndex: m.index } : { matched: false };
        }
        if (targetShot !== null && ln.text.trim().startsWith(`镜头${targetShot}`)) {
          return { matched: true };
        }
        return { matched: false };
      });

      if (desc.category !== "DIALOGUE") {
        quickActions.push({ kind: "ai_regen", label: "AI 定向修复本组" });
      }
    }

    return {
      id: `${group.group_uid}_diag_${idx}`,
      category: desc.category,
      categoryLabel: desc.categoryLabel,
      rawMsg,
      rootCause: desc.rootCause,
      fixGuide: desc.fixGuide,
      matchedLines,
      quickActions,
    };
  });
}
