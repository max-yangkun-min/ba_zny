"""把 webfonts.json 里声明的字体做成沙盒里可直接取用的网页字体。

在沙盒镜像构建期跑一次，产物落在 /opt/blade/fonts：

    /opt/blade/fonts/MANIFEST.md          智能体挑字体读这份
    /opt/blade/fonts/<家族>/font-face.css @font-face 声明，用相对路径引同目录的 woff2
    /opt/blade/fonts/<家族>/*.woff2       子集化后的字体
    /opt/blade/fonts/<家族>/LICENSE.txt   版权声明（从字体文件里读出来的，不会跟字体对不上）
    /opt/blade/fonts/<家族>/OFL.txt       许可证全文

智能体的用法是把整个家族目录拷进项目，所以这个目录必须自包含：font-face.css 用相对
路径，许可证也放在目录里。任何一样放到上一级，拷过去就会缺——而且页面照样渲染，
只是字体悄悄没生效，许可也悄悄少了一份。

    python3 build_webfonts.py webfonts.json /opt/blade/fonts

汉字子集按 GB2312 取，覆盖现代中文文本的绝大部分。落在外面的生僻字和繁体字会回退到
系统字体，页面不会坏，但那几个字的样子会变——这是拿体积换来的，MANIFEST 里对智能体讲明了。
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

DOWNLOAD_RETRIES = 3
LATIN_PUNCTUATION = "‐‑‒–—―‘’‚“”„†‡•…‰′″‹›⁄€₹₽©®™←↑→↓↔−×÷±≈≠≤≥∞°"
CJK_PUNCTUATION = (
    "　、。〃〈〉《》「」『』【】〔〕〖〗！？，．：；‘’“”…—－·"
    "×÷±≈≠≤≥∞°％‰￥＄€£№§¶←↑→↓↔■□▲△▼▽●○◆◇★☆✓✗"
)


def latin_chars() -> str:
    """ASCII + Latin-1 + Latin Extended-A，够拼写西欧语言和常见符号。"""
    ascii_and_latin1 = "".join(chr(c) for c in range(0x20, 0x7F))
    ascii_and_latin1 += "".join(chr(c) for c in range(0xA0, 0x180))
    return ascii_and_latin1 + LATIN_PUNCTUATION


def gb2312_chars(level_one_only: bool) -> str:
    """枚举 GB2312 双字节编码得到汉字表，不依赖任何外部字表文件。

    一级字库（0xB0-0xD7 区）3755 个常用字按拼音排序，二级字库（0xD8-0xF7 区）
    3008 个次常用字按部首排序。
    """
    chars: list[str] = []
    for high in range(0xB0, 0xF8):
        if level_one_only and high > 0xD7:
            break
        for low in range(0xA1, 0xFF):
            try:
                chars.append(bytes([high, low]).decode("gb2312"))
            except UnicodeDecodeError:
                continue
    return "".join(chars)


def charset_text(name: str) -> str:
    if name == "latin":
        return latin_chars()
    if name in ("full", "display"):
        return (
            gb2312_chars(level_one_only=name == "display")
            + latin_chars()
            + CJK_PUNCTUATION
        )
    raise SystemExit(f"webfonts.json 用了未知的字符集 {name!r}")


def download(url: str, sha256: str, cache: Path) -> Path:
    """下载并校验。同一个 URL 只下一次——压缩包常被同家族的多个字重共用。"""
    target = cache / hashlib.sha256(url.encode()).hexdigest()
    if target.is_file() and file_digest(target) == sha256:
        return target

    last_error: Exception | None = None
    for attempt in range(1, DOWNLOAD_RETRIES + 1):
        try:
            with urllib.request.urlopen(url, timeout=120) as response:
                target.write_bytes(response.read())
            break
        except Exception as error:  # noqa: BLE001 - 网络问题原样报出来就够
            last_error = error
            print(f"  下载失败（第 {attempt} 次）：{error}", flush=True)
    else:
        raise SystemExit(f"下载 {url} 失败：{last_error}")

    actual = file_digest(target)
    if actual != sha256:
        raise SystemExit(
            f"{url} 的校验和对不上。\n  期望 {sha256}\n  实际 {actual}\n"
            "上游动过文件，或者 URL 钉的是滚动分支。核对后更新 webfonts.json。"
        )
    return target


def file_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def subset(source: Path, output: Path, text: str, workdir: Path) -> None:
    text_file = workdir / "chars.txt"
    text_file.write_text(text, encoding="utf-8")
    subprocess.run(
        [
            sys.executable,
            "-m",
            "fontTools.subset",
            str(source),
            f"--text-file={text_file}",
            "--layout-features=*",
            "--flavor=woff2",
            f"--output-file={output}",
        ],
        check=True,
    )


def font_copyright(path: Path) -> tuple[str, str]:
    from fontTools.ttLib import TTFont

    name_table = TTFont(path)["name"]
    notice = name_table.getDebugName(0) or ""
    license_description = name_table.getDebugName(13) or ""
    return notice.strip(), license_description.strip()


def write_font_face_css(family: dict, family_dir: Path) -> None:
    blocks = [
        "/* 由 build_webfonts.py 生成。整个目录拷进项目后用相对路径 @import 即可。 */",
        f"/* {family['name']} —— {family['role']}。CSS 里写 font-family: '{family['family']}' */",
    ]
    for face in family["faces"]:
        blocks.append(
            "@font-face {\n"
            f"  font-family: '{family['family']}';\n"
            f"  font-style: {face['style']};\n"
            f"  font-weight: {face['weight']};\n"
            "  font-display: swap;\n"
            f"  src: url('./{face['file']}') format('woff2');\n"
            "}"
        )
    family_dir.joinpath("font-face.css").write_text(
        "\n\n".join(blocks) + "\n", encoding="utf-8"
    )


def write_license(
    family: dict, family_dir: Path, notice: str, description: str, ofl_text: str
) -> None:
    """版权声明和 OFL 全文都写进家族目录，让这个目录本身就是可分发单元。

    OFL 1.1 要求每份再分发的字体都带上版权声明和许可全文。智能体只会 `cp -r`
    一个家族目录进项目，所以许可不能放在上一级——那样拷过去就只剩一个指向不存在
    文件的说明，而且不会有任何报错。
    """
    lines = [
        f"{family['name']}（{family['family']}）",
        "",
        notice,
        "",
        description,
        "",
        "同目录的 OFL.txt 是许可证全文。这份字体是子集化后的版本，",
        "随应用一起分发时，请把本文件和 OFL.txt 一起保留。",
    ]
    family_dir.joinpath("LICENSE.txt").write_text(
        "\n".join(lines) + "\n", encoding="utf-8"
    )
    family_dir.joinpath("OFL.txt").write_text(ofl_text, encoding="utf-8")


def display_name(family: dict) -> str:
    """西文字体的中文名就是它的 CSS 名，重复写两遍只是噪音。"""
    if family["name"] == family["family"]:
        return f"`{family['family']}`"
    return f"{family['name']} `{family['family']}`"


def weights_text(faces: list[dict]) -> str:
    """可变字体的 `100 900` 是一个区间，不标出来会被当成两个字重。"""
    return "、".join(
        f"{face['weight'].replace(' ', '–')}（可变）"
        if " " in face["weight"]
        else face["weight"]
        for face in faces
    )


def write_manifest(spec: dict, out_dir: Path, sizes: dict[str, int]) -> None:
    charsets = spec["charsets"]
    families = spec["families"]
    chinese = [f for f in families if f["charset"] != "latin"]
    latin = [f for f in families if f["charset"] == "latin"]

    lines = [
        "# 沙盒自带的网页字体",
        "",
        "交付环境是断网的，网页不能引在线字体，也不能引任何 CDN。这里的字体拷进项目、",
        "随应用一起打包，就能在离线环境里正常显示。",
        "",
        "## 怎么用",
        "",
        "把要用的家族目录整个拷进项目的静态资源目录，再引它自带的 CSS。",
        "**用到的每个字体都要拷、都要引**，漏一个就是悄悄回退：",
        "",
        "```bash",
        "# 先建目标目录：public/fonts 不存在时，第一条 cp 会把家族目录的内容直接摊在",
        "# public/fonts 下（变成 public/fonts/font-face.css），后面的家族反而正常嵌套，",
        "# 结果只有第一个字体失效，页面照样渲染。",
        "mkdir -p public/fonts",
        "cp -r /opt/blade/fonts/dm-sans public/fonts/",
        "cp -r /opt/blade/fonts/noto-sans-sc public/fonts/",
        "cp -r /opt/blade/fonts/smiley-sans public/fonts/",
        "```",
        "",
        "```css",
        '@import url("/fonts/dm-sans/font-face.css");',
        '@import url("/fonts/noto-sans-sc/font-face.css");',
        '@import url("/fonts/smiley-sans/font-face.css");',
        "",
        "/* 西文字体写在中文字体前面，见下方说明 */",
        "body { font-family: 'DM Sans', 'Noto Sans SC', sans-serif; }",
        "h1   { font-family: 'Smiley Sans', 'Noto Sans SC', sans-serif; }",
        "```",
        "",
        "`font-face.css` 用的是相对路径，所以只要整个目录一起拷就不会断。**别只拷 woff2**，",
        "也别把 CSS 里的路径改成绝对路径——路径写错时页面照样渲染，只是字体悄悄没生效。",
        "",
        "### 中西混排：西文字体必须排在中文字体前面",
        "",
        "浏览器是逐个字符往后找字体的：第一个有这个字形的字体就赢了。中文字体自带一套",
        "拉丁字形，所以 `font-family: 'Noto Sans SC', 'DM Sans'` 里的 DM Sans 永远轮不到——",
        "英文和数字会用思源黑体自带的拉丁形，配出来的西文字体等于没生效，而且不会有任何报错。",
        "",
        "正确顺序是**西文在前、中文在后**：西文字符命中前面的西文字体，汉字在西文字体里找不到，",
        "自然落到后面的中文字体。",
        "",
        "## 挑字体",
        "",
        "别默认用第一个。先想清楚这个应用是什么调性，再从下面挑——正文一个、标题一个，",
        "通常就够了。整页只有一种黑体是最容易被认出来的「默认样子」。",
        "",
        "| 目录 | 字体 | 定位 | 调性 |",
        "| --- | --- | --- | --- |",
    ]
    for family in families:
        lines.append(
            f"| `{family['id']}` | {display_name(family)} "
            f"| {family['role']} | {family['personality'].split('。')[0]} |"
        )

    for title, group in (("中文字体", chinese), ("西文字体", latin)):
        lines += ["", f"## {title}", ""]
        for family in group:
            total_kb = sum(sizes[face["file"]] for face in family["faces"]) // 1024
            lines += [
                f"### {family['name']}　`{family['id']}`",
                "",
                f"- CSS 里写：`font-family: '{family['family']}'`",
                f"- 字重：{weights_text(family['faces'])}",
                f"- 调性：{family['personality']}",
                f"- 适合：{family['use_for']}",
                f"- 别用在：{family['avoid']}",
                f"- 搭配：{family['pairs_with']}",
                f"- 收录范围：{charsets[family['charset']]}（共 {total_kb} KB）",
                "",
            ]

    lines += [
        "## 两件会静默出错的事",
        "",
        "- 中文字体只收了 GB2312 范围内的汉字。生僻字、繁体字、少数民族文字会回退到系统字体，",
        "  页面不会报错，只是那几个字长得不一样。人名和地名多的应用要留意。",
        "- 得意黑只收了常用 3755 字，只能做标题。拿它排正文，缺字会比别的字体明显得多。",
        "",
        "许可证：全部为 SIL Open Font License 1.1。每个家族目录里都自带 `LICENSE.txt`",
        "（版权声明）和 `OFL.txt`（许可全文）——OFL 要求再分发时带上它们，而整个目录拷走",
        "就已经带上了，不用额外操作，也不要在打包时把这两个文件排除掉。",
    ]
    out_dir.joinpath("MANIFEST.md").write_text(
        "\n".join(lines) + "\n", encoding="utf-8"
    )


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit("用法：build_webfonts.py <webfonts.json> <输出目录>")
    spec = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        workdir = Path(tmp)
        cache = workdir / "cache"
        cache.mkdir()

        license_spec = spec["license_file"]
        ofl_text = download(
            license_spec["url"], license_spec["sha256"], cache
        ).read_text(encoding="utf-8")

        sizes: dict[str, int] = {}
        for family in spec["families"]:
            family_dir = out_dir / family["id"]
            family_dir.mkdir(parents=True, exist_ok=True)
            text = charset_text(family["charset"])
            notice = description = ""

            for face in family["faces"]:
                print(f"[webfonts] {family['id']} / {face['file']}", flush=True)
                archive = download(face["url"], face["sha256"], cache)
                source = archive
                if member := face.get("member"):
                    source = workdir / member
                    with zipfile.ZipFile(archive) as zf:
                        source.write_bytes(zf.read(member))
                if not notice:
                    notice, description = font_copyright(source)
                output = family_dir / face["file"]
                subset(source, output, text, workdir)
                sizes[face["file"]] = output.stat().st_size

            write_font_face_css(family, family_dir)
            write_license(family, family_dir, notice, description, ofl_text)

        write_manifest(spec, out_dir, sizes)

    total = sum(sizes.values()) / 1048576
    print(f"[webfonts] 完成，{len(spec['families'])} 个家族，合计 {total:.1f} MB")


if __name__ == "__main__":
    main()
