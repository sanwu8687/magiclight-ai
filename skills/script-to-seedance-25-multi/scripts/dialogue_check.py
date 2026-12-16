"""对白逐字比对工具：原文对白（dialogue_source.txt 或 source.json） vs 分镜终稿 draft.md。

用法：
    python scripts/dialogue_check.py dialogue_source.txt draft.md [--map 剧本称呼=@标签 ...]

说明：
- 同时兼容「@说话人（画内，对@听者）：“台词”」与三行结构中的叙事式「@说话人 ... 对 @听者 ... 说：“台词”」；
- 支持同一句长台词跨多个镜头拆分（声轨连续接下一镜 / 画外音续说），按说话人拼接后逐字比对；
- 自动利用组内【参考绑定】（剧本称呼｜@标签｜职责）将剧本角色名映射至 @标签，并将同主体多状态变体（如 @角色A-常服、@角色A-礼服）归并至同一说话人；
- 退出码：0 完全一致；1 存在漏字、多字、改字或串人；2 文件读取或解析错误。
"""
import difflib
import json
import re
import sys
import unicodedata
from collections import OrderedDict
from pathlib import Path

SRC_LINE_RE = re.compile(r"^\s*([^：:\n]{1,30})[：:]\s*(.+?)\s*$")
SPEECH_PAREN_RE = re.compile(
    r"(@[^\s@（(：:“\"「『`]+)`?\s*[（(]([^）)\n]*)[）)]\s*[：:]\s*(?:“([^”\n]+)”|\"([^\"\n]+)\"|「([^」\n]+)」|『([^』\n]+)』|\{([^}\n]+)\})"
)
QUOTE_TOKEN_RE = re.compile(r"(?:“([^”\n]+)”|\"([^\"\n]+)\"|「([^」\n]+)」|『([^』\n]+)』|\{([^}\n]+)\})")
BINDING_LINE_RE = re.compile(r"^\s*([^｜|\n]+?)\s*｜\s*`?(@[^｜|`\s]+)`?\s*｜")


def norm(s):
    s = unicodedata.normalize("NFKC", s).lower()
    return "".join(c for c in s if not (c.isspace() or unicodedata.category(c)[0] in "PS"))


def base_tag(tag):
    t = tag.strip().strip("`")
    if not t.startswith("@"):
        t = "@" + t
    return t.split("-", 1)[0]


def extract_bindings_from_draft(raw_text):
    mapping = {}
    bound_tags = set()
    for line in raw_text.splitlines():
        m = BINDING_LINE_RE.match(line)
        if m:
            name = m.group(1).strip()
            tag = m.group(2).strip()
            btag = base_tag(tag)
            mapping[name] = btag
            mapping["@" + name] = btag
            mapping[tag] = btag
            bound_tags.add(tag)
    return mapping, bound_tags


def extract_spoken_clips(text, bound_tags):
    clips = []
    used_spans = []
    for sm in SPEECH_PAREN_RE.finditer(text):
        spk_tag = sm.group(1)
        clip = next(g for g in sm.groups()[2:] if g is not None)
        clips.append((sm.start(), spk_tag, clip))
        used_spans.append(sm.span())

    tag_pattern = (
        re.compile("|".join(re.escape(t) for t in sorted(bound_tags, key=len, reverse=True)))
        if bound_tags
        else re.compile(r"@[^\s@，。；：、（）()“”\"!！？?,.;:]+")
    )
    for qm in QUOTE_TOKEN_RE.finditer(text):
        qstart, qend = qm.span()
        if any(ustart <= qstart < uend for ustart, uend in used_spans):
            continue
        clip_text = next(g for g in qm.groups() if g is not None)
        clause_start = max(
            text.rfind("。", 0, qstart),
            text.rfind("；", 0, qstart),
            text.rfind("\n", 0, qstart),
        )
        prefix = text[clause_start + 1:qstart]
        if "@" not in prefix:
            line_start = text.rfind("\n", 0, qstart) + 1
            prefix = text[max(line_start, qstart - 160):qstart]
        cleaned_prefix = re.sub(r"(?:对|朝|向|看向|指着|在)\s*`?@[^\s@，。；：、（）()“”\"`]+`?(?:脸上|身上|身旁|面前|方向)?", " ", prefix)
        candidates = list(tag_pattern.finditer(cleaned_prefix))
        if candidates:
            clips.append((qstart, candidates[0].group(0), clip_text))
        else:
            raw_cands = list(tag_pattern.finditer(prefix))
            if raw_cands:
                clips.append((qstart, raw_cands[0].group(0), clip_text))
    clips.sort(key=lambda x: x[0])
    return [(spk, txt) for _, spk, txt in clips]


def read_source(path, mapping):
    out = OrderedDict()
    p = Path(path)
    raw = p.read_text(encoding="utf-8-sig")
    if p.suffix.lower() == ".json":
        data = json.loads(raw)
        for u in data.get("utterances", []):
            spk = u.get("speaker", "").strip()
            txt = u.get("text", "").strip()
            who = mapping.get(spk, base_tag(spk))
            out.setdefault(who, []).append(txt)
        return out

    for ln in raw.splitlines():
        if not ln.strip() or ln.lstrip().startswith("#"):
            continue
        m = SRC_LINE_RE.match(ln)
        if not m:
            raise ValueError(f"原文对白行无法解析（格式应为「角色名：原文台词」）：{ln}")
        spk = m.group(1).strip()
        txt = m.group(2).strip().strip("“”\"「」『』{}")
        who = mapping.get(spk, base_tag(spk))
        out.setdefault(who, []).append(txt)
    return out


def read_prompt(path, mapping, bound_tags):
    out = OrderedDict()
    raw = Path(path).read_text(encoding="utf-8-sig")
    group_chunks = re.split(r"(?m)^[ \t]*【G[1-9][0-9]*｜", raw)[1:]
    if group_chunks:
        parts = []
        for ch in group_chunks:
            if "【逐镜画面与声音】" in ch:
                parts.append(ch.split("【逐镜画面与声音】", 1)[1].split("【结束状态】", 1)[0].split("```", 1)[0])
        raw = "\n".join(parts)
    elif "【逐镜画面与声音】" in raw:
        raw = "\n".join(part.split("【结束状态】", 1)[0] for part in raw.split("【逐镜画面与声音】")[1:])
    for spk_tag, clip in extract_spoken_clips(raw, bound_tags):
        who = mapping.get(spk_tag.strip(), base_tag(spk_tag))
        out.setdefault(who, []).append(clip)
    return out


def compare(src, prm):
    errs = []
    for who in sorted(set(src) | set(prm)):
        a = norm("".join(src.get(who, [])))
        b = norm("".join(prm.get(who, [])))
        if who not in prm and a:
            errs.append(f"{who}：原文有台词，分镜终稿中缺失")
        elif who not in src and b:
            errs.append(f"{who}：分镜终稿中有台词，原文对白文件中无此角色台词")
        elif a != b:
            sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
            for tag, i1, i2, j1, j2 in sm.get_opcodes():
                if tag != "equal":
                    errs.append(
                        f"{who}：第 {i1 + 1} 字附近不一致（{tag}）——原文「{a[max(0, i1 - 6):i2 + 6]}」 vs 分镜「{b[max(0, j1 - 6):j2 + 6]}」"
                    )
                    break
    return errs


def main(argv):
    if len(argv) < 2 or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0 if argv and argv[0] in ("-h", "--help") else 2

    src_path, prm_path = argv[0], argv[1]
    try:
        prm_raw = Path(prm_path).read_text(encoding="utf-8-sig")
        mapping, bound_tags = extract_bindings_from_draft(prm_raw)
        if "--map" in argv:
            for kv in argv[argv.index("--map") + 1:]:
                if "=" in kv and not kv.startswith("--"):
                    k, v = kv.split("=", 1)
                    mapping[k.strip()] = base_tag(v.strip())
        src = read_source(src_path, mapping)
        prm = read_prompt(prm_path, mapping, bound_tags)
    except Exception as e:
        print(f"错误：{e}", file=sys.stderr)
        return 2

    if not src:
        print("错误：原文对白文件中未读取到任何台词", file=sys.stderr)
        return 2

    errs = compare(src, prm)
    for e in errs:
        print("错误：", e)
    n_src = sum(len(v) for v in src.values())
    n_prm = sum(len(v) for v in prm.values())
    print(f"核对完成：原文 {n_src} 句，分镜终稿发声切片 {n_prm} 条；错误数：{len(errs)}")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
