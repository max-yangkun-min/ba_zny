"""Build (or verify) the serif subset used by the software factory hero title.

The factory hero title is the only serif element in the product, so shipping a
full Chinese serif face (~24MB) for seven glyphs makes no sense. This script
subsets Noto Serif SC down to exactly the characters that title uses — about
2KB — and can also verify that the shipped subset still covers the title.

That verification is the point. The title text lives in a .tsx file; the glyphs
live in a .woff2. Change the title without regenerating, and the browser
silently falls back to sans-serif. Nothing errors, nothing logs — the heading
just quietly stops being serif. `--check` turns that into a hard failure.

    uv run python scripts/build_serif_subset.py --check   # CI / local_check
    uv run python scripts/build_serif_subset.py           # regenerate

Regenerating needs network access (it downloads the upstream font) and
fonttools, both of which are only needed when the title text changes.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TITLE_SOURCE = REPO_ROOT / "web/apps/web/src/components/studio/app-dev/AppDevPage.tsx"
SUBSET_PATH = REPO_ROOT / "web/apps/web/public/fonts/notoserifsc-hero.woff2"
FONT_URL = "https://github.com/google/fonts/raw/main/ofl/notoserifsc/NotoSerifSC%5Bwght%5D.ttf"

# The hero title is wrapped in this marker so the script can find it without
# hardcoding the copy. Keep the marker on the element that carries the serif.
TITLE_MARKER = "data-serif-title"
TITLE_PATTERN = re.compile(
    rf"{TITLE_MARKER}[^>]*>\s*(?P<text>[^<]+?)\s*<", re.MULTILINE
)


def read_title_text() -> str:
    """Pull the hero title copy straight out of the component."""
    source = TITLE_SOURCE.read_text(encoding="utf-8")
    match = TITLE_PATTERN.search(source)
    if not match:
        raise SystemExit(
            f"找不到带 {TITLE_MARKER} 标记的标题元素：{TITLE_SOURCE}\n"
            f"衬线标题必须带这个标记，否则脚本无法知道要生成哪些字形。"
        )
    return match.group("text")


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
    title = read_title_text()
    if not SUBSET_PATH.exists():
        print(f"缺少子集字体：{SUBSET_PATH}", file=sys.stderr)
        return 1

    missing = sorted(set(title) - glyphs_in_subset(SUBSET_PATH))
    if missing:
        print(
            f"衬线标题「{title}」用到的字形不在子集里：{''.join(missing)}\n"
            f"标题文案改过但没重新生成字体。浏览器会安静地退回无衬线，不会报错。\n"
            f"跑一次重新生成：uv run python scripts/build_serif_subset.py",
            file=sys.stderr,
        )
        return 1

    print(f"衬线子集覆盖标题「{title}」（{SUBSET_PATH.stat().st_size} 字节）")
    return 0


def build() -> int:
    title = read_title_text()
    print(f"标题文案：{title}（{len(set(title))} 个不重复字形）")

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
