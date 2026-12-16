"""Seedance 提示词终稿纯客观技术校验器（支持【本场空间站位】与逐镜「镜头位置 / 运镜 / 表演」三行结构，向下兼容单段式）。

职责边界：只核对纯客观技术正确性（栏目完整性、时码连续累加、参考绑定列位、多状态变体区间、跨组依赖词、面部致崩词与原文对白逐字一致性），把运镜动静配比与镜头长短创作权 100% 留给导演与分镜师。

用法：
    python scripts/submit_check.py draft.md --capacity 30 [--source dialogue_source.txt] [--assets 素材目录或清单]

退出码：0 通过，1 存在客观技术错误（errors），2 输入读取或参数错误。
"""
import argparse
import difflib
import json
import re
import unicodedata
from collections import OrderedDict
from decimal import Decimal, InvalidOperation
from pathlib import Path

REQUIRED_SECTIONS = (
    "画面风格与环境",
    "参考绑定",
    "本场空间站位",
    "人物声音",
    "逐镜画面与声音",
)
ENDING_SECTION = "结束状态"
SECTION_HEADERS = {
    "【画面风格与环境】": "画面风格与环境",
    "【参考绑定】": "参考绑定",
    "【参考】": "参考绑定",
    "【本场空间站位】": "本场空间站位",
    "【场景锚点与开场】": "本场空间站位",
    "【空间与开场】": "本场空间站位",
    "【人物声音】": "人物声音",
    "【逐镜画面与声音】": "逐镜画面与声音",
    "【结束状态】": ENDING_SECTION,
}

GROUP_HEADER_RE = re.compile(r"^【(G[1-9][0-9]*)｜([0-9]+(?:\.[0-9]+)?)秒｜([1-9][0-9]*:[1-9][0-9]*)】$")
FENCE_RE = re.compile(r"^(`{3,}|~{3,})(.*)$")
SHOT_HEADER_RE = re.compile(
    r"^镜头([1-9][0-9]*)\s*(?:〔([0-9]+(?:\.[0-9]+)?)[–\-]([0-9]+(?:\.[0-9]+)?)秒〕|[（(](?:时间[：:\s]*)?([0-9]+(?:\.[0-9]+)?)[–\-]([0-9]+(?:\.[0-9]+)?)s?[）)])[：:\s]*(.*)$"
)
CAMERA_INLINE_RE = re.compile(r"^【([^】·\s][^】·]*)·([^】·\s][^】]*)】(.*)$", re.S)

RANGE_RE = re.compile(
    r"(?:镜头?|S)\s*(\d+)\s*(?:[–\-—~～至到]\s*(?:镜头?|S)?\s*(\d+)|(起|之后|以后|后))?"
)
TAG_MENTION_RE = re.compile(
    r"`(@[^`\n]+)`|(@[^\s`@｜，。！？、：；（）【】《》“”‘’「」『』!?;:,()<>\"\[\]{}]+)"
)
EXTERNAL_CONTEXT_RE = re.compile(r"沿用上一组|同上一组|同前组|同上组|位置同前")

# 兼容两种对白格式：
# 格式A：@说话人（画内，对@听者）：“台词”
# 格式B：@说话人 ... 对 @听者 ... 说：“台词” 或 {台词}
SPEECH_PAREN_RE = re.compile(
    r"(@[^\s@（(：:“\"「『`]+)`?\s*[（(]([^）)\n]*)[）)]\s*[：:]\s*(?:“([^”\n]+)”|\"([^\"\n]+)\"|「([^」\n]+)」|『([^』\n]+)』|\{([^}\n]+)\})"
)
QUOTE_TOKEN_RE = re.compile(r"(?:“([^”\n]+)”|\"([^\"\n]+)\"|「([^」\n]+)」|『([^』\n]+)』|\{([^}\n]+)\})")

PSEUDO_CUT_RE = re.compile(r"前\s*[\d.]+\s*秒.*?后\s*[\d.]+\s*秒")
DISTORT_RE = re.compile(
    r"五官扭曲|五官变形|五官移位|五官错位|面部扭曲|面容扭曲|脸部变形|双眼暴突|眼球凸出|眼珠凸出|眼球爆出|眼珠暴突"
    r"|瞳孔放大到极致|瞳孔放大到极限|目眦欲裂|表情狰狞扭曲|嘴角裂到耳根"
)
HAN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
WORD_RE = re.compile(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*")
ASSET_FILE_RE = re.compile(r"([^\s｜|`\"'()（）【】、，,]+\.(?:png|jpe?g|webp))", re.I)
SRC_LINE_RE = re.compile(r"^\s*([^：:\n]{1,30})[：:]\s*(.+?)\s*$")


def norm_text(s):
    s = unicodedata.normalize("NFKC", s).lower()
    return "".join(c for c in s if not (c.isspace() or unicodedata.category(c)[0] in "PS"))


def base_tag(tag):
    t = tag.strip().strip("`")
    if not t.startswith("@"):
        t = "@" + t
    return t.split("-", 1)[0]


def speech_duration(text):
    zh = len(HAN_RE.findall(text))
    en = len(WORD_RE.findall(text))
    return zh / 4.5 + en / 3.2, zh / 4.0 + en / 2.8, zh, en


def parse_ranges(text, shot_count):
    out = set()
    for m in RANGE_RE.finditer(text):
        start = int(m.group(1))
        if m.group(2):
            end = int(m.group(2))
        elif m.group(3):
            end = shot_count
        else:
            end = start
        if 1 <= start <= end <= shot_count:
            out.update(range(start, end + 1))
    return out if out else None


def extract_asset_stems(assets_arg=None):
    stems = set()
    if not assets_arg:
        return stems
    p = Path(assets_arg)
    if p.is_dir():
        for f in p.iterdir():
            if f.is_file() and f.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp"):
                stems.add(f.stem)
    elif p.is_file():
        content = p.read_text(encoding="utf-8-sig")
        if p.suffix.lower() == ".json":
            data = json.loads(content)
            for item in data.get("assets", []):
                if isinstance(item, dict):
                    if item.get("filename"):
                        stems.add(Path(item["filename"]).stem)
                    elif item.get("tag", "").startswith("@"):
                        stems.add(item["tag"][1:])
        else:
            for m in ASSET_FILE_RE.finditer(content):
                stems.add(Path(m.group(1)).stem)
    else:
        for item in str(assets_arg).split(","):
            item = item.strip()
            if item:
                stems.add(Path(item).stem)
    return stems


def extract_group_blocks(text):
    fenced, plain = [], []
    fence = None
    current = None
    for number, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        fence_match = FENCE_RE.fullmatch(line)
        if fence_match:
            marker, suffix = fence_match.groups()
            if fence is None:
                fence = marker
                current = None
                continue
            if marker[0] == fence[0] and len(marker) >= len(fence) and not suffix:
                fence = None
                current = None
                continue
        if re.match(r"^【G[1-9][0-9]*｜", line):
            current = []
            blocks = fenced if fence else plain
            blocks.append((number, line, current))
        elif current is not None:
            current.append(line)
    return fenced or plain


def parse_sections(lines, gid, errors):
    sections = {}
    seen = []
    current = None
    for line in lines:
        if line in SECTION_HEADERS:
            current = SECTION_HEADERS[line]
            seen.append(current)
            sections.setdefault(current, [])
        elif line and not line.startswith(("```", "~~~")):
            if current is None:
                errors.append(f"{gid}：首个栏目前有未归属内容")
            else:
                sections[current].append(line)
    expected = list(REQUIRED_SECTIONS)
    if ENDING_SECTION in seen:
        expected.append(ENDING_SECTION)
    if seen != expected:
        errors.append(f"{gid}：栏目顺序或结构不完整，应依次为 {' → '.join(f'【{s}】' for s in expected)}")
    for name in seen:
        if not sections.get(name):
            errors.append(f"{gid}：栏目【{name}】内容为空")
    return sections


def parse_shots(lines, gid, errors):
    shots = []
    for line in lines:
        m = SHOT_HEADER_RE.fullmatch(line)
        if m:
            num = m.group(1)
            start = m.group(2) or m.group(4)
            end = m.group(3) or m.group(5)
            desc = m.group(6) or ""
            try:
                shots.append((int(num), Decimal(start), Decimal(end), [desc.strip()] if desc.strip() else []))
            except InvalidOperation:
                errors.append(f"{gid} 镜头{num}：时码数值格式错误")
        elif re.match(r"^镜头[0-9]+", line) or not shots:
            errors.append(f"{gid}：逐镜格式错误（应以「镜头1〔0–2.5秒〕：」开头）：{line[:35]}")
        else:
            shots[-1][3].append(line)
    return shots


def check_bindings(lines, gid, shot_count, real_stems, errors):
    bindings = {}
    name_to_tags = OrderedDict()
    if lines == ["无参考"]:
        return bindings, name_to_tags

    for line in lines:
        if line.startswith(("（", "(")) and line.endswith(("）", ")")):
            continue
        fields = [f.strip().strip("`") for f in line.split("｜")]
        if len(fields) != 3 or not all(fields):
            errors.append(f"{gid}：【参考绑定】须严格按「剧本称呼｜@参考图原文件名去后缀｜本组作用」三列书写：{line}")
            continue
        name, tag, duty = fields
        if name.startswith("@") or not tag.startswith("@") or len(tag) < 2:
            errors.append(f"{gid}：【参考绑定】列位颠倒或缺少 @ 前缀（第一列写剧本称呼，第二列写 @参考图原文件名去后缀）：{line}")
            continue
        if tag in bindings:
            errors.append(f"{gid}：重复绑定标签 {tag}")
            continue
        stem = tag[1:]
        if real_stems and stem not in real_stems:
            errors.append(f"{gid}：标签 {tag} 与已知图片文件名不匹配（可用原文件名去后缀：{sorted(real_stems)}）")

        active_window = parse_ranges(duty, shot_count)
        bindings[tag] = {"name": name, "duty": duty, "active": active_window}
        base_entity = name.split("（", 1)[0].split("(", 1)[0].strip()
        name_to_tags.setdefault(base_entity, []).append(tag)

    families = OrderedDict()
    for tag, info in bindings.items():
        key = info["name"].split("（", 1)[0].split("(", 1)[0].strip()
        families.setdefault(key, []).append(tag)
    for tag in bindings:
        prefix = tag.split("-", 1)[0]
        by_prefix = [t for t in bindings if t.split("-", 1)[0] == prefix]
        if len(by_prefix) > 1:
            families.setdefault(prefix, by_prefix)

    checked_sets = set()
    for fam_tags in families.values():
        unique_tags = tuple(dict.fromkeys(fam_tags))
        if len(unique_tags) < 2 or unique_tags in checked_sets:
            continue
        checked_sets.add(unique_tags)
        used_shots = set()
        for t in unique_tags:
            act = bindings[t]["active"]
            if act is None:
                errors.append(
                    f"{gid}：同组多状态变体 {t}（与 {'、'.join(x for x in unique_tags if x != t)} 共存）须在职责末尾注明生效镜号区间，如（镜头1–2）"
                )
            else:
                overlap = sorted(used_shots & act)
                if overlap:
                    errors.append(f"{gid}：同一主体的状态变体 {t} 在镜头 {overlap} 发生区间重叠")
                used_shots.update(act)

    return bindings, name_to_tags


def extract_spoken_clips_from_shot(full_desc, bound_tags):
    """提取单镜内的 (说话人@标签, 台词文本) 列表，兼容括号式与叙事式（对@某人…说：“…”）。"""
    clips = []
    # 先尝试标准括号式：@说话人（画内...）：“台词”
    used_spans = []
    for sm in SPEECH_PAREN_RE.finditer(full_desc):
        spk_tag = sm.group(1)
        clip = next(g for g in sm.groups()[2:] if g is not None)
        clips.append((spk_tag, clip))
        used_spans.append(sm.span())

    # 再扫描未被括号式覆盖的引号台词（如“@乔治 俯视地面，用…语气对 @索菲 说：“…””）
    tag_pattern = (
        re.compile("|".join(re.escape(t) for t in sorted(bound_tags, key=len, reverse=True)))
        if bound_tags
        else re.compile(r"@[^\s@，。；：、（）()“”\"!！？?,.;:]+")
    )
    for qm in QUOTE_TOKEN_RE.finditer(full_desc):
        qstart, qend = qm.span()
        if any(ustart <= qstart < uend for ustart, uend in used_spans):
            continue
        clip_text = next(g for g in qm.groups() if g is not None)
        # 取引号前紧邻的最后一句（从最近的句号/分号/换行起算，若太短则回溯到前一句）
        clause_start = max(
            full_desc.rfind("。", 0, qstart),
            full_desc.rfind("；", 0, qstart),
            full_desc.rfind("\n", 0, qstart),
        )
        prefix = full_desc[clause_start + 1:qstart]
        if "@" not in prefix:
            prefix = full_desc[max(0, qstart - 140):qstart]
        # 去掉“对 @某人”、“朝 @某人”、“向 @某人”中的听者标签
        cleaned_prefix = re.sub(r"(?:对|朝|向|看向|指着|在)\s*`?@[^\s@，。；：、（）()“”\"`]+`?(?:脸上|身上|身旁|面前|方向)?", " ", prefix)
        candidates = list(tag_pattern.finditer(cleaned_prefix))
        if candidates:
            spk_tag = candidates[0].group(0)
            clips.append((spk_tag, clip_text))
        else:
            raw_cands = list(tag_pattern.finditer(prefix))
            if raw_cands:
                clips.append((raw_cands[0].group(0), clip_text))
    return clips


def check_dialogue_against_source(source_path, all_spoken_clips, global_name_to_base_tag, errors):
    raw = source_path.read_text(encoding="utf-8-sig")
    src_by_speaker = OrderedDict()

    if source_path.suffix.lower() == ".json":
        data = json.loads(raw)
        for u in data.get("utterances", []):
            spk = u.get("speaker", "").strip()
            txt = u.get("text", "").strip()
            tag_key = global_name_to_base_tag.get(spk, base_tag(spk))
            src_by_speaker.setdefault(tag_key, []).append(txt)
    else:
        for ln in raw.splitlines():
            if not ln.strip() or ln.lstrip().startswith("#"):
                continue
            m = SRC_LINE_RE.match(ln)
            if not m:
                errors.append(f"对白源文件行格式错误（应为「剧本称呼：原文台词」）：{ln}")
                continue
            spk = m.group(1).strip()
            txt = m.group(2).strip().strip("“”\"「」『』{}")
            tag_key = global_name_to_base_tag.get(spk, base_tag(spk))
            src_by_speaker.setdefault(tag_key, []).append(txt)

    draft_by_speaker = OrderedDict()
    for spk_tag, clip_text in all_spoken_clips:
        draft_by_speaker.setdefault(base_tag(spk_tag), []).append(clip_text)

    for who in sorted(set(src_by_speaker) | set(draft_by_speaker)):
        src_stream = norm_text("".join(src_by_speaker.get(who, [])))
        prm_stream = norm_text("".join(draft_by_speaker.get(who, [])))
        if who not in draft_by_speaker and src_stream:
            errors.append(f"对白核对：{who} 在原文中有台词，但分镜终稿中缺失")
        elif who not in src_by_speaker and prm_stream:
            errors.append(f"对白核对：分镜终稿中出现了 {who} 的台词，但对白源文件中无此角色发声")
        elif src_stream != prm_stream:
            sm = difflib.SequenceMatcher(None, src_stream, prm_stream, autojunk=False)
            for op, i1, i2, j1, j2 in sm.get_opcodes():
                if op != "equal":
                    s_ctx = src_stream[max(0, i1 - 6):i2 + 6]
                    p_ctx = prm_stream[max(0, j1 - 6):j2 + 6]
                    errors.append(f"对白核对：{who} 台词字面不一致（{op}）——原文「{s_ctx}」 vs 终稿「{p_ctx}」")
                    break


def check_draft(text, capacity, assets_arg=None, source_path=None):
    errors, warnings, groups_summary = [], [], []
    real_stems = extract_asset_stems(assets_arg)
    blocks = extract_group_blocks(text)
    if not blocks:
        errors.append("未找到任何生成组，组头须为「【G1｜实际秒数秒｜画幅】」")
        return {"errors": errors, "warnings": warnings, "groups": groups_summary}

    seen_gids = set()
    all_spoken_clips = []
    global_name_to_base_tag = {}

    for line_no, headline, lines in blocks:
        m_head = GROUP_HEADER_RE.fullmatch(headline)
        if not m_head:
            errors.append(f"第 {line_no} 行组头格式错误（应为【G1｜实际秒数秒｜9:16】）：{headline}")
            continue
        gid, raw_dur, aspect = m_head.groups()
        if gid in seen_gids:
            errors.append(f"{gid}：组号重复")
        seen_gids.add(gid)

        duration = Decimal(raw_dur)
        if duration <= 0 or duration > Decimal(str(capacity)):
            errors.append(f"{gid}：实际组长 {duration} 秒超出所选 {capacity} 秒容量上限（或非正数）")

        sections = parse_sections(lines, gid, errors)
        shots = parse_shots(sections.get("逐镜画面与声音", []), gid, errors)
        bindings, name_to_tags = check_bindings(
            sections.get("参考绑定", []), gid, len(shots), real_stems, errors
        )
        for nm, tlist in name_to_tags.items():
            if tlist:
                global_name_to_base_tag[nm] = base_tag(tlist[0])
                global_name_to_base_tag["@" + nm] = base_tag(tlist[0])

        bound_tag_re = (
            re.compile("|".join(re.escape(t) for t in sorted(bindings, key=len, reverse=True)))
            if bindings
            else None
        )

        def scan_tags_in_text(content_str, loc_label, shot_num=None):
            used_tags = set()
            if bound_tag_re:
                for bm in bound_tag_re.finditer(content_str):
                    used_tags.add(bm.group(0))
                remainder = bound_tag_re.sub(" ", content_str)
            else:
                remainder = content_str
            for tm in TAG_MENTION_RE.finditer(remainder):
                unknown_tag = tm.group(1) or tm.group(2)
                errors.append(f"{loc_label}：使用了本组未在【参考绑定】登记的标签 {unknown_tag}")
            if shot_num is not None:
                for ut in used_tags:
                    act = bindings[ut]["active"]
                    if act is not None and shot_num not in act:
                        errors.append(f"{loc_label}：标签 {ut} 超出其在【参考绑定】声明的生效镜号区间")

        for sec_name in ("画面风格与环境", "本场空间站位", "人物声音", ENDING_SECTION):
            sec_text = "\n".join(sections.get(sec_name, []))
            if EXTERNAL_CONTEXT_RE.search(sec_text):
                errors.append(f"{gid}【{sec_name}】：包含“同上一组/位置同前”等跨组依赖词，每组须独立写清状态")
            scan_tags_in_text(sec_text, f"{gid}【{sec_name}】")

        prev_end = Decimal(0)
        shot_lengths = []

        for idx, (snum, start, end, parts) in enumerate(shots, start=1):
            loc = f"{gid}-镜头{snum}"
            if snum != idx:
                errors.append(f"{loc}：镜号须从 1 连续递增")
            if start != prev_end:
                errors.append(f"{loc}：起始时码 {start} 秒未与上一镜结束时码 {prev_end} 秒无缝衔接")
            if end <= start:
                errors.append(f"{loc}：结束时码须大于起始时码")
            prev_end = end
            length = float(end - start)
            shot_lengths.append(length)

            full_desc = "\n".join(parts).strip()
            if not full_desc:
                errors.append(f"{loc}：镜头内容为空")
                continue

            # 支持两种镜头结构：
            # 1. 三行式（镜头位置：... / 运镜：... / 表演：...）
            # 2. 单段式（【景别·运镜】...）
            has_three_lines = (
                "镜头位置" in full_desc and "运镜" in full_desc and "表演" in full_desc
            )
            has_inline_cam = bool(CAMERA_INLINE_RE.match(parts[0])) if parts else False
            if not has_three_lines and not has_inline_cam:
                errors.append(
                    f"{loc}：未识别到「镜头位置 / 运镜 / 表演」三行结构或句首「【景别·运镜】」"
                )

            if EXTERNAL_CONTEXT_RE.search(full_desc):
                errors.append(f"{loc}：包含“同上一组/位置同前”等跨组依赖词")

            unquoted = QUOTE_TOKEN_RE.sub("", full_desc)
            if PSEUDO_CUT_RE.search(unquoted):
                errors.append(f"{loc}：单镜内出现“前X秒…后Y秒…”跨时段伪切镜，请按一镜一机位拆为独立镜头")

            m_dist = DISTORT_RE.search(full_desc)
            if m_dist:
                errors.append(
                    f"{loc}：包含易致面部崩坏的禁用词「{m_dist.group(0)}」，请改用眼神、泪膜、眉头、下颌与身体重心描写"
                )

            scan_tags_in_text(unquoted, loc, shot_num=snum)

            spoken_in_shot = extract_spoken_clips_from_shot(full_desc, bindings.keys())
            all_spoken_clips.extend(spoken_in_shot)

            if spoken_in_shot:
                fast_sec = sum(speech_duration(c)[0] for _, c in spoken_in_shot)
                if length < fast_sec * 0.72:
                    errors.append(
                        f"{loc}：台词按较快语速需约 {fast_sec:.1f} 秒，但镜长仅 {length:g} 秒，无法说完；请适度留足发声时间或用“声轨连续接下一镜”跨镜延展"
                    )

        if shots and prev_end != duration:
            errors.append(f"{gid}：末镜结束时码 {prev_end} 秒与组头声明组长 {duration} 秒不一致")

        avg_len = round(sum(shot_lengths) / len(shot_lengths), 2) if shot_lengths else 0.0
        groups_summary.append({
            "id": gid,
            "seconds": float(duration),
            "aspect": aspect,
            "shots": len(shots),
            "avg_shot_seconds": avg_len,
        })

    if source_path is not None:
        check_dialogue_against_source(source_path, all_spoken_clips, global_name_to_base_tag, errors)

    return {"errors": errors, "warnings": warnings, "groups": groups_summary}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("draft", type=Path, help="分镜终稿 draft.md 路径")
    parser.add_argument("--capacity", "--max-duration", dest="capacity", type=float, default=30.0,
                        help="单组容量上限秒数（默认 30，可选 15）")
    parser.add_argument("--source", type=Path, help="可选：原文对白文件（dialogue_source.txt 或 source.json）")
    parser.add_argument("--assets", help="可选：真实素材图片目录、清单文件或逗号分隔的文件名列表")
    parser.add_argument("--strict-contract", action="store_true", help="兼容标志")
    args = parser.parse_args()

    if args.capacity <= 0:
        print(json.dumps({"input_error": "容量上限必须为正数"}, ensure_ascii=False))
        return 2
    try:
        text = args.draft.read_text(encoding="utf-8-sig")
        if args.source is not None and not args.source.exists():
            raise FileNotFoundError(f"未找到对白源文件：{args.source}")
        report = check_draft(text, args.capacity, args.assets, args.source)
    except Exception as exc:
        print(json.dumps({"input_error": str(exc)}, ensure_ascii=False, indent=2))
        return 2

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
