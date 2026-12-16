"""跨集/多组状态节点树连续性校验工具（continuity.json）。

用法：
    python scripts/continuity_check.py continuity.json [--changed 节点ID]
"""
import argparse
import copy
import json
import math
import re
from pathlib import Path


def validate(data):
    errors, warnings, seen = [], [], {}
    if not isinstance(data, dict):
        return ["根节点须为 JSON 对象"], [], {}
    sources, nodes = data.get("sources"), data.get("nodes")
    if not isinstance(sources, dict) or not isinstance(nodes, list) or not nodes:
        return ["需包含 sources 对象与非空 nodes 数组"], [], {}

    def source_ok(ref):
        return isinstance(ref, str) and isinstance(sources.get(ref), str) and bool(sources[ref].strip())

    for n in nodes:
        if not isinstance(n, dict):
            errors.append("节点须为对象")
            continue
        ident = n.get("id")
        if not isinstance(ident, str) or not ident or ident in seen:
            errors.append("节点缺少 id 或 id 重复")
            continue

        def err(msg):
            errors.append(f"{ident}: {msg}")

        for key in ("scene_id", "story_time", "timeline", "episode"):
            if not isinstance(n.get(key), str) or not n[key].strip():
                err(f"缺少 {key}")
        parent = n.get("parent")
        if parent is not None and (not isinstance(parent, str) or parent not in seen):
            err("parent 节点不存在或顺序滞后")
            continue
        p = seen.get(parent)
        transition = n.get("transition")
        if transition not in ("continuous", "ellipsis", "flashback", "return"):
            err("transition 类型无效")
        if p and p.get("timeline") != n.get("timeline") and transition not in ("flashback", "return"):
            err("跨时间线切换须使用 flashback 或 return")
        entry, final, events = n.get("entry"), n.get("exit"), n.get("events")
        if not isinstance(entry, dict) or not isinstance(final, dict) or not isinstance(events, list):
            err("需包含 entry、exit 对象及 events 数组")
            continue
        if not entry or not final:
            err("entry 或 exit 状态为空")
        if not p and not source_ok(n.get("source")):
            err("起始根节点需绑定有效 source")
        state = copy.deepcopy(p["exit"] if p else entry)
        in_shot = False
        for e in events:
            if not isinstance(e, dict):
                err("event 须为对象")
                continue
            phase = e.get("phase")
            if phase not in ("bridge", "shot"):
                err("event phase 须为 bridge 或 shot")
                continue
            if phase == "bridge" and in_shot:
                err("bridge 事件不能出现在 shot 事件之后")
            if phase == "bridge" and not p:
                err("根节点不支持 bridge 事件，请直接写入 entry")
            if phase == "shot" and not in_shot:
                if state != entry:
                    err("entry 状态与父节点 exit 叠加 bridge 事件后的状态不一致")
                in_shot = True
            key = e.get("key")
            if not isinstance(key, str) or not key:
                err("event 缺少 key")
                continue
            if not source_ok(e.get("source")):
                err("event source 未在 sources 中登记")
            if e.get("basis") not in ("script", "design", "observed"):
                err("basis 须为 script、design 或 observed")
            if not isinstance(e.get("action"), str) or not e["action"].strip():
                err("event 缺少 action 描述")
            if "before" not in e or "after" not in e:
                err("event 缺少 before 或 after")
                continue
            if state.get(key) != e["before"]:
                err(f"{key}: before 值与当前累积状态不符")
            state[key] = copy.deepcopy(e["after"])
        if not in_shot and state != entry:
            err("entry 状态与父节点 exit 叠加 bridge 事件后的状态不一致")
        if state != final:
            err("exit 状态与事件重放结果不一致")
        if n.get("status") not in ("planned", "accepted"):
            err("status 须为 planned 或 accepted")
        if n.get("status") == "accepted":
            m = n.get("media", {})
            if not isinstance(m, dict):
                m = {}
            if not all(isinstance(m.get(k), str) and m[k].strip() for k in ("path", "reviewer")):
                err("accepted 状态需提供 media.path 与 media.reviewer")
            if not re.fullmatch("[0-9a-fA-F]{64}", str(m.get("sha256", ""))):
                err("accepted 状态需提供 64 位 media.sha256")
            fps = m.get("fps")
            frames = [m.get(k) for k in ("in_frame", "out_frame", "exit_frame")]
            if not (
                type(fps) in (int, float)
                and math.isfinite(fps)
                and fps > 0
                and all(type(v) is int for v in frames)
                and 0 <= frames[0] <= frames[2] < frames[1]
            ):
                err("media 帧区间或 fps 无效")
        for field, value in final.items():
            if value is None or value == "unknown":
                warnings.append(f"{ident}: 字段 {field} 尚待确认")
        seen[ident] = n
    return errors, warnings, seen


def descendants(nodes, changed):
    affected = {changed}
    while True:
        new = {key for key, n in nodes.items() if n.get("parent") in affected}
        if new <= affected:
            return sorted(affected - {changed})
        affected |= new


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--changed", help="指定发生变更的节点 ID，输出受影响的下游节点清单")
    args = parser.parse_args()
    try:
        data = json.loads(args.ledger.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as ex:
        print(json.dumps({"errors": [str(ex)]}, ensure_ascii=False))
        return 2
    errors, warnings, nodes = validate(data)
    if args.changed and args.changed not in nodes:
        errors.append("指定的 changed 节点不存在")
    print(
        json.dumps(
            {
                "errors": errors,
                "warnings": warnings,
                "affected_descendants": descendants(nodes, args.changed) if args.changed in nodes else [],
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
