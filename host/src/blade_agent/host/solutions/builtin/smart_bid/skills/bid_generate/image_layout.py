"""资质图片插入到投标 docx 模板。

默认规则：除非模板明确标出某张图片的插入位置，否则所有证照附件统一追加到
"其他资料/附件"部分的末尾，并按 附件一、附件二… 顺延编号。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from docx_io import (
    _insert_like_paragraph_after,
    _insert_picture_after,
    _template_body_paragraph,
)
from image_insights import title_from_insight

_NUM_PREFIX_RE = re.compile(r"^[（(]?\s*[0-9一二三四五六七八九十百零]+\s*[）)]?\s*[、.．:：]?\s*")


# --------------------------------------------------------------------------- #
# 图片显示名 / 标题
# --------------------------------------------------------------------------- #
def _clean_qualification_image_name(image: Path) -> str:
    """Keep the business description but remove source-file serial/page numbers."""
    title = image.stem.strip()
    original = title
    title = re.sub(r"^\s*\d+(?:[.．]\d+)*[.．、\s_-]*", "", title)
    title = re.sub(r"[_\-\s]+0?\d{1,3}(?:[（(]\d+[）)])?$", "", title)
    title = re.sub(r"\s*[（(]\d+[）)]$", "", title)
    title = re.sub(r"\s+", " ", title)
    title = title.strip(" .．、_-")
    return title or original


# --------------------------------------------------------------------------- #
# "其他资料/附件"分区定位 + 附件编号
# --------------------------------------------------------------------------- #
def _cn_num(n: int) -> str:
    digits = "零一二三四五六七八九"
    if n <= 10:
        return "十" if n == 10 else digits[n]
    if n < 20:
        return "十" + (digits[n % 10] if n % 10 else "")
    if n < 100:
        return digits[n // 10] + "十" + ("" if n % 10 == 0 else digits[n % 10])
    return str(n)


def _cn_to_int(text: str) -> int:
    text = text.strip()
    if text.isdigit():
        return int(text)
    digits = {c: i for i, c in enumerate("零一二三四五六七八九")}
    if text == "十":
        return 10
    if text.startswith("十"):
        return 10 + digits.get(text[1:], 0)
    if "十" in text:
        left, _, right = text.partition("十")
        return digits.get(left, 0) * 10 + (digits.get(right, 0) if right else 0)
    return digits.get(text, 0)


def _attachment_start_number(doc: Any) -> int:
    """扫描模板已有"附件X"，返回下一个顺延编号（没有则从 1 开始）。"""
    mx = 0
    for p in doc.paragraphs:
        m = re.match(r"^\s*附件\s*([0-9一二三四五六七八九十百零]+)", p.text.strip())
        if m:
            mx = max(mx, _cn_to_int(m.group(1)))
    return mx + 1


def _find_appendix_anchor(doc: Any) -> Any | None:
    """定位"其他资料/附件"分区的末尾段落，作为附件追加锚点（取最后一个匹配分区）。

    匹配：去前导编号后以"其他资料/附件/补充材料/证明材料"开头，或含"本部分附"说明。
    返回该分区里最后一段（说明段优先）；找不到返回 None（调用方退化为文末）。
    """
    paras = doc.paragraphs
    section_idx = None
    for i, p in enumerate(paras):
        core = _NUM_PREFIX_RE.sub("", p.text.strip())
        if (
            core.startswith(("其他资料", "附件", "补充材料", "证明材料"))
            or "本部分附" in p.text
        ):
            section_idx = i
    if section_idx is None:
        return None
    # 从该分区标题往后，取到下一个新章节标题前的最后一段（含说明段）
    last = section_idx
    for j in range(section_idx + 1, len(paras)):
        t = paras[j].text.strip()
        if not t:
            continue
        core = _NUM_PREFIX_RE.sub("", t)
        is_new_section = _NUM_PREFIX_RE.match(t) and not core.startswith(
            ("其他资料", "附件", "补充材料", "证明材料")
        )
        if is_new_section:
            break
        last = j
    return paras[last]


# --------------------------------------------------------------------------- #
# 主流程：按章节插入图片
# --------------------------------------------------------------------------- #


# --------------------------------------------------------------------------- #
# 按子智能体 image_plan 插图（图片→锚点段落由 LLM 决定，代码只负责内联插入）
# --------------------------------------------------------------------------- #
def apply_image_plan(
    doc: Any,
    image_plan: list[dict[str, str]],
    images: list[Path],
    *,
    width: Any,
    image_insights: dict[str, Any] | None = None,
) -> tuple[int, list[str], dict[str, str], list[dict[str, str]]]:
    """图片插入：

    - image_plan（[{filename, after_anchor_id}]）= 模板里**明确标出插入位置**的图片，插到指定锚点后；
    - **其余图片（默认情况）统一追加到"其他资料/附件"分区末尾，按 附件一、附件二… 顺延编号**。

    每张图独立成段，不与文字混排。anchor_id 形如 `a{paragraph_index}`，与 doc.paragraphs 下标一致。
    """
    body_like = _template_body_paragraph(doc)
    paragraphs = list(doc.paragraphs)
    by_name: dict[str, Path] = {}
    for img in images:
        by_name.setdefault(img.name, img)
        by_name.setdefault(img.stem, img)

    inserted = 0
    titles: list[str] = []
    sections: dict[str, str] = {}
    placed: set[str] = set()
    chains: dict[int, Any] = {}  # 同锚点多图链式接续

    def _title_for(img: Path) -> str:
        return title_from_insight(img, image_insights or {}) or _clean_qualification_image_name(img)

    for item in image_plan or []:
        fn = str(item.get("filename", "")).strip()
        aid = str(item.get("after_anchor_id", "")).strip()
        img = by_name.get(fn) or by_name.get(Path(fn).name) or by_name.get(Path(fn).stem)
        match = re.match(r"a(\d+)$", aid)
        if img is None or not img.exists() or match is None:
            continue
        idx = int(match.group(1))
        if idx < 0 or idx >= len(paragraphs):
            continue
        anchor = paragraphs[idx]
        akey = id(anchor._p)
        cursor = chains.get(akey, anchor)
        title = _title_for(img)
        try:
            title_p = _insert_like_paragraph_after(cursor, f"附件：{title}", body_like)
            pic_p = _insert_picture_after(title_p, img, width=width, like=body_like)
            chains[akey] = pic_p
            inserted += 1
            titles.append(f"附件：{title}")
            sections[title] = "llm_anchor"
            placed.add(img.name)
        except Exception:
            chains[akey] = _insert_like_paragraph_after(
                cursor, f"图片插入失败，请人工检查：{img}", body_like
            )
            placed.add(img.name)

    # 默认：plan 未覆盖的图片 → 统一追加到"其他资料/附件"分区末尾，按 附件N 顺延编号
    uncertain: list[dict[str, str]] = []
    unplaced = [img for img in sorted(images) if img.name not in placed and img.exists()]
    if unplaced:
        cursor = _find_appendix_anchor(doc)
        if cursor is None:
            end = doc.paragraphs[-1] if doc.paragraphs else doc.add_paragraph()
            cursor = _insert_like_paragraph_after(end, "其他资料（附件）", body_like)
        no = _attachment_start_number(doc)
        for img in unplaced:
            title = _title_for(img)
            label = f"附件{_cn_num(no)}：{title}"
            try:
                title_p = _insert_like_paragraph_after(cursor, label, body_like)
                cursor = _insert_picture_after(title_p, img, width=width, like=body_like)
                inserted += 1
                titles.append(label)
                sections[title] = "appended"
                no += 1
            except Exception:
                uncertain.append(
                    {"path": str(img), "name": title, "reason": "图片插入失败，请人工检查"}
                )
    return inserted, titles, sections, uncertain
