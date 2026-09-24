"""Build (or verify) the serif subset used by the two hero titles.

Serif is a focus marker, not a style — only the two首页 hero titles use it
(见仓库根 DESIGN.md §3). Shipping a full Chinese serif face (~24MB) for a few
dozen glyphs makes no sense, so this script subsets Noto Serif SC down to
exactly the characters those titles use, and can verify the shipped subset
still covers them.

That verification is the point. The title text lives in .tsx files; the glyphs
live in a .woff2. Change a title without regenerating, and the browser silently
falls back to sans-serif. Nothing errors, nothing logs — the heading just
quietly stops being serif. `--check` turns that into a hard failure.

    uv run python scripts/build_serif_subset.py --check   # CI / local_check
    uv run python scripts/build_serif_subset.py           # regenerate

Regenerating needs network access (it downloads the upstream font) and
fonttools, both of which are only needed when the title copy changes.

Adding a third serif element means adding a source below. Before you do:
DESIGN.md says serif belongs to hero titles only — a third one usually means
the rule is being bent, not that the script needs extending.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_SRC = REPO_ROOT / "web/apps/web/src"
SUBSET_PATH = REPO_ROOT / "web/apps/web/public/fonts/notoserifsc-hero.woff2"
FONT_URL = "https://github.com/google/fonts/raw/main/ofl/notoserifsc/NotoSerifSC%5Bwght%5D.ttf"

# The factory hero is a single JSX literal, marked so the copy isn't hardcoded here.
TITLE_MARKER = "data-serif-title"

# The assistant greeting rotates by time of day, so its copy can't live in JSX
# text — all four variants sit in one array the script reads whole. Miss one and
# only that time window loses its serif, which is exactly the kind of bug that
# never shows up in review.
GREETING_ARRAY = re.compile(
    r"const GREETING_MESSAGES\s*=\s*\[(?P<body>.*?)\]", re.DOTALL
)

SOURCES: tuple[tuple[str, Path, re.Pattern[str]], ...] = (
    (
        "软件工厂首页",
        WEB_SRC / "components/studio/app-dev/SoftwareFactoryTemplateCenter.tsx",
        re.compile(rf"{TITLE_MARKER}[^>]*>\s*(?P<text>[^<]+?)\s*<", re.MULTILINE),
    ),
    (
        "智能助手首页问候语",
        WEB_SRC / "components/home/GreetingHeader.tsx",
        GREETING_ARRAY,
    ),
)

STRING_LITERAL = re.compile(r'"([^"]*)"')


def read_title_texts() -> list[tuple[str, str]]:
    """Pull every serif-rendered string straight out of the components."""
    found: list[tuple[str, str]] = []
    for label, path, pattern in SOURCES:
        match = pattern.search(path.read_text(encoding="utf-8"))
        if not match:
            raise SystemExit(
                f"在 {path} 里找不到 {label} 的衬线文案。\n"
                f"衬线文案必须保持脚本能扫到的形式（{TITLE_MARKER} 标记，"
                f"或 GREETING_MESSAGES 数组），否则字体子集会漏字形。"
            )
        if "body" in match.groupdict():
            found += [(label, s) for s in STRING_LITERAL.findall(match.group("body"))]
        else:
            found.append((label, match.group("text")))
    return found


def glyphs_in_subset(path: Path) -> set[str]:
    """Read the characters the shipped subset actually covers."""
    try:
        from fontTools.ttLib import TTFont
    except ImportError:
        raise SystemExit(
            "需要 fonttools。用 uv 跑：\n"
            "  uv run --with 'fonttools[woff]' --with brotli "
            "python scripts/build_serif_subset.py --check"
        ) from None

    with TTFont(path) as font:
        return {chr(code) for code in font.getBestCmap()}


def check() -> int:
    titles = read_title_texts()
    if not SUBSET_PATH.exists():
        print(f"缺少子集字体：{SUBSET_PATH}", file=sys.stderr)
        return 1

    covered = glyphs_in_subset(SUBSET_PATH)
    failed = False
    for label, text in titles:
        missing = sorted(set(text) - covered)
        if missing:
            failed = True
            print(
                f"{label}「{text}」用到的字形不在子集里：{''.join(missing)}",
                file=sys.stderr,
            )
    if failed:
        print(
            "标题文案改过但没重新生成字体。浏览器会安静地退回无衬线，不会报错。\n"
            "跑一次重新生成：uv run python scripts/build_serif_subset.py",
            file=sys.stderr,
        )
        return 1

    print(
        f"衬线子集覆盖 {len(titles)} 条标题文案（{SUBSET_PATH.stat().st_size} 字节）："
        + "、".join(f"「{text}」" for _, text in titles)
    )
    return 0


def build() -> int:
    titles = read_title_texts()
    title = "".join(text for _, text in titles)
    for label, text in titles:
        print(f"{label}：{text}")
    print(f"共 {len(set(title))} 个不重复字形")

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        source_font = tmp_dir / "NotoSerifSC.ttf"
        instance_font = tmp_dir / "NotoSerifSC-400.ttf"

        print("下载 Noto Serif SC…")
        subprocess.run(
            ["curl", "-sL", "-o", str(source_font), FONT_URL], check=True
        )

        # Pin the variable weight axis to 400. Manus renders its hero title at
        # Regular, and Chinese serif at heavier weights turns muddy where the
        # strokes cross.
        print("固定字重到 400…")
        subprocess.run(
            [
                sys.executable, "-m", "fontTools.varLib.instancer",
                str(source_font), "wght=400", "-o", str(instance_font),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )

        print("子集化…")
        subprocess.run(
            [
                sys.executable, "-m", "fontTools.subset",
                str(instance_font),
                f"--text={title}",
                f"--output-file={SUBSET_PATH}",
                "--flavor=woff2",
                "--no-hinting",
                "--desubroutinize",
                "--layout-features=",
            ],
            check=True,
            stdout=subprocess.DEVNULL,
        )

    print(f"已生成 {SUBSET_PATH}（{SUBSET_PATH.stat().st_size} 字节）")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="只校验现有子集是否覆盖当前标题文案，不重新生成",
    )
    args = parser.parse_args()
    return check() if args.check else build()


if __name__ == "__main__":
    raise SystemExit(main())
