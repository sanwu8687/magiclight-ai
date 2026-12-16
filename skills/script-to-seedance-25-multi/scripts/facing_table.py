"""方向换算：根据机位朝向核对世界方向在画面中的投影。

用法：
    python scripts/facing_table.py 朝东北               # 输出该机位的四个方位投影
    python scripts/facing_table.py 朝东北 --world 西北  # 查某个世界朝向在画面里的方向
    python scripts/facing_table.py --all                # 打印完整八方位投影表

规则：以机位朝向为画面深处，顺时针每转 90° 依次是画面右、面朝镜头、画面左。
"""
import sys

DIRS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"]
SLOTS = [
    "面朝画面深处",
    "画面右后",
    "面朝画面右",
    "画面右前",
    "面朝镜头",
    "画面左前",
    "面朝画面左",
    "画面左后",
]


def _norm(d):
    d = d.strip().lstrip("朝向看自").strip()
    if d not in DIRS:
        raise ValueError(f"未知方向「{d}」，可选：{'、'.join(DIRS)}")
    return d


def screen_dir(cam, world):
    i, j = DIRS.index(_norm(cam)), DIRS.index(_norm(world))
    return SLOTS[(j - i) % 8]


def anchors(cam):
    cam = _norm(cam)
    i = DIRS.index(cam)
    pick = lambda k: DIRS[(i + k) % 8]
    return (
        f"朝{cam}的人＝面朝画面深处；朝{pick(2)}的人＝面朝画面右；"
        f"朝{pick(4)}的人＝面朝镜头；朝{pick(6)}的人＝面朝画面左。"
    )


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    if argv[0] == "--all":
        print("机位朝向 | " + " | ".join(SLOTS))
        for c in DIRS:
            print(f"朝{c} | " + " | ".join(DIRS[(DIRS.index(c) + k) % 8] for k in range(8)))
        return 0
    try:
        cam = _norm(argv[0])
        if "--world" in argv:
            w = argv[argv.index("--world") + 1]
            print(f"机位朝{cam}：朝{_norm(w)}的人 → {screen_dir(cam, w)}")
        else:
            print(anchors(cam))
    except (ValueError, IndexError) as e:
        print(f"错误：{e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
