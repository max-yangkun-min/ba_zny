"""填后扫描：打开已应用 fill_plan 的投标文件，找出仍空白、且带 label 的占位符。

核心入口 `scan_unfilled_placeholders(doc)` → `unfilled_field_summary(...)`，供
create_bid_docx / inspect_bid_fill_requirements 判定"还差哪些字段要向用户确认"。
带 label 的空位才上报（纯下划线签字位、盖章位不报），并用 `_canonical_field_for_label`
把标签归一化成业务字段名、按字段去重。

注：模板填写所需的空位枚举由 llm_fill.enumerate_template_slots 负责（按 slot_id），
本模块只做"填完之后还剩哪些空"的扫描，不再产出关键词字段清单。
"""

from __future__ import annotations

import re
from typing import Any


# --------------------------------------------------------------------------- #
# 标签 → canonical 字段映射
# 复用 template_fill._field_for_table_label 的逻辑，并补充段落上常见的标签写法。
# --------------------------------------------------------------------------- #
def _canonical_field_for_label(raw_label: str) -> str:
    """把模板上的标签（含括号注释、表格 label）归一化到业务字段名。"""
    if not raw_label:
        return ""
    text = re.sub(r"\s+", "", raw_label).strip(" ：:|，,。；;（）()【】[]")
    if not text:
        return ""

    # —— 项目类 ——
    if "招标项目名称" in text or text == "项目名称" or "项目名称及标段" in text or text == "项目名称及标段":
        return "招标项目名称"
    if "招标项目编号" in text or text == "项目编号":
        return "招标项目编号"
    if "投标标段" in text or text == "标段":
        return "投标标段"
    if "招标人名称" in text or text == "招标人":
        return "招标人名称"

    # —— 投标人主体 ——
    if "投标人名称" in text or text in {"投标人", "单位名称", "公司名称", "企业名称"}:
        return "投标人名称"
    if "统一社会信用代码" in text:
        return "统一社会信用代码"
    if "营业执照" in text and ("号" in text or "编号" in text):
        return "统一社会信用代码"
    if "注册资本" in text or "注册资金" in text:
        return "注册资本"
    if "成立" in text and ("日期" in text or "时间" in text):
        return "成立日期"
    if "建筑业企业资质" in text and ("证书编号" in text or "证号" in text):
        return "建筑业企业资质证书编号"
    if "安全生产许可证" in text and ("编号" in text or "号" in text):
        return "安全生产许可证编号"
    if "承装" in text and ("许可证" in text or "证号" in text or "编号" in text):
        return "承装修试电力设施许可证编号"
    if "资质类别及等级" in text or "资质等级" in text or "企业资质等级" in text:
        return "资质类别及等级"
    if "开户银行" in text:
        return "开户银行"
    if "基本存款账户" in text or "基本户" in text:
        return "基本存款账户编号"
    if ("银行账号" in text or "账户号码" in text or "账号" in text) and "开户" not in text:
        return "银行账号"
    if text == "住所" or "公司住所" in text:
        return "住所"
    if "联系地址" in text or text in {"地址", "注册地址"}:
        return "地址"
    if "邮政编码" in text or text == "邮编":
        return "邮政编码"
    if "传真" in text:
        return "传真"
    if "手机号码" in text or text in {"手机", "联系电话", "联系方式", "电话"}:
        return "手机号码"

    # —— 法定代表人 ——
    if "法定代表人" in text and "身份证" in text:
        return "法定代表人身份证号"
    if "法定代表人" in text and ("姓名" in text or text == "法定代表人"):
        return "法定代表人姓名"

    # —— 委托代理人 ——
    if "委托代理人" in text and "身份证" in text:
        return "委托代理人身份证号"
    if "委托代理人" in text and ("姓名" in text or text == "委托代理人"):
        return "委托代理人姓名"

    # —— 项目负责人 ——
    if "项目负责人" in text and "注册" in text and ("编号" in text or "号" in text):
        return "项目负责人注册编号"
    if "项目负责人" in text and ("身份证" in text):
        return "项目负责人身份证号"
    if "项目负责人" in text and ("手机" in text or "电话" in text):
        return "项目负责人手机号码"
    if "项目负责人" in text and ("注册证书" in text and "有效期" in text):
        return "项目负责人注册证书有效期"
    if "项目负责人" in text and ("姓名" in text or text == "项目负责人"):
        return "项目负责人姓名"
    if "建造师" in text and "注册编号" in text:
        return "项目负责人注册编号"
    if "建造师" in text and "专业" in text:
        return "建造师专业"
    if ("安全生产考核" in text or text in {"B证编号", "安全员B证"}) and "编号" in text:
        return "安全生产考核合格证书"

    # —— 时间 / 工期 ——
    if "工期" in text and ("日历天" in text or "天数" in text or text == "工期"):
        return "工期日历天"
    if "关键节点" in text or "关键工期" in text:
        return "关键节点工期"
    if "质量标准" in text or text == "质量":
        return "质量标准"

    # —— 保证金 / 报价 ——
    if "投标保证金" in text and ("大写" in text or "金额大写" in text):
        return "投标保证金大写"
    if "投标保证金" in text:
        return "投标保证金数字"
    if "投标报价" in text and "大写" in text:
        return "投标报价大写"
    if text in {"投标总价", "报价金额", "报价", "投标报价"} or "投标报价" in text:
        return "投标报价"

    # —— 日期 ——
    if "投标日期" in text or text == "日期":
        return "投标日期"

    # —— 个人简历类（项目负责人简要情况表常见的字段）——
    if text in {"职称", "专业技术职称"}:
        return "职称"
    if "最高学历" in text or text == "学历":
        return "最高学历"

    return ""


# --------------------------------------------------------------------------- #
# 模板扫描
# --------------------------------------------------------------------------- #
_PAREN_HINT_RE = re.compile(r"[（(]([^（）()]{2,30})[）)]")
_LABEL_COLON_RE = re.compile(r"^([一-鿿（）()A-Za-z0-9·\-/&\s]{2,30}?)\s*[：:]")
_SECTION_PATTERNS: tuple[tuple[str, str], ...] = (
    ("法定代表人资格证明书", "法定代表人资格证明书"),
    ("授权委托书", "授权委托书"),
    ("项目负责人承诺函", "项目负责人承诺函"),
    ("项目负责人简要情况", "项目负责人简要情况表"),
    ("投标人基本情况表", "投标人基本情况表"),
    ("一、投标函", "投标函"),
    ("投标函附录", "投标函附录"),
    ("商务文件", "商务文件"),
    ("资格文件", "资格文件"),
)


def _looks_like_business_label(text: str) -> bool:
    if not text or len(text) > 30:
        return False
    if re.search(r"[a-zA-Z]{3,}", text):
        return False
    # 至少两个汉字
    hanzi = re.findall(r"[一-鿿]", text)
    if len(hanzi) < 2:
        return False
    if re.search(r"[（）()]", text):
        return False
    # 排除明显的指令性文字
    for stopword in ("以下", "下列", "如下", "见附", "另附", "粘贴", "复印件", "盖章", "签字", "公章", "请", "应", "需"):
        if stopword in text:
            return False
    return True


def _unique_row_cells(row: Any) -> list[Any]:
    cells: list[Any] = []
    seen: set[int] = set()
    for cell in row.cells:
        marker = id(cell._tc)
        if marker in seen:
            continue
        seen.add(marker)
        cells.append(cell)
    return cells


def _cell_text(cell: Any) -> str:
    return "\n".join(p.text for p in cell.paragraphs).strip()


def _infer_table_section(doc: Any, table: Any) -> str:
    body_children = list(doc._element.body.iterchildren())
    target_element = table._element
    cursor_section = "封面"
    for child in body_children:
        if child.tag.endswith("}p"):
            text = "".join(node.text or "" for node in child.iter() if node.tag.endswith("}t")).strip()
            for needle, label in _SECTION_PATTERNS:
                if needle in text:
                    cursor_section = label
                    break
        elif child is target_element:
            return cursor_section
    return cursor_section


# --------------------------------------------------------------------------- #
# 顶层入口
# --------------------------------------------------------------------------- #


_HINT_PLACEHOLDER_RE = re.compile(r"^\s*[（(]([^（）()]{1,20})[)）]\s*$")
# 括号里是动作指令（"盖章"/"签字"/"盖单位公章"等）→ 不是字段提示，禁止当未填位置识别
_INSTRUCTION_HINTS: tuple[str, ...] = (
    "盖章", "签字", "签名", "公章", "盖名字章", "落款", "印章", "盖单位",
    "复印件", "粘贴", "贴", "附后", "见附", "本页",
)
_SLOT_BLANK_CHARS = frozenset("_＿  　")


def _looks_like_hint_placeholder(text: str) -> tuple[bool, str, str]:
    """识别 `（姓名）` / `（招标项目名称）` 这类"提示该填什么"的占位符。

    返回 (is_hint, raw_hint, canonical_field)。指令型如"（盖章）"返回 False。
    """
    text = (text or "").strip()
    match = _HINT_PLACEHOLDER_RE.match(text)
    if not match:
        return False, "", ""
    hint = match.group(1).strip()
    if any(stop in hint for stop in _INSTRUCTION_HINTS):
        return False, "", ""
    canonical = _canonical_field_for_label(hint)
    if canonical:
        return True, hint, canonical
    if _looks_like_business_label(hint):
        return True, hint, ""
    return False, "", ""


def _run_is_hint_placeholder(run: Any) -> bool:
    """run 文本整体是 `（项目名称）` 这类提示占位 —— 不要求带下划线。

    模板里大量"投标文件格式"的占位是**未加下划线的中文括号提示**，过去因为先卡
    `_run_is_field_slot`（只认下划线/纯下划线）而整体漏检，导致 enumerate 出 0 个 slot。
    这里直接按文本判定，不再依赖下划线样式。
    """
    is_hint, _, _ = _looks_like_hint_placeholder(run.text or "")
    return is_hint


def _run_is_unfilled_slot(run: Any) -> bool:
    """run 是占位符且仍未填值（下划线/全角下划线/空格，或 `（xxx）` 提示文字）。"""
    from docx_io import _run_is_field_slot

    text = run.text or ""
    # ① 带下划线样式 / 纯下划线占位
    if _run_is_field_slot(run):
        if not text:
            return True
        if set(text) <= _SLOT_BLANK_CHARS:
            return True
    # ② 中文括号提示式占位（`（项目名称）` 等），即使未加下划线也算未填空位
    if _run_is_hint_placeholder(run):
        return True
    return False


def _paragraph_unfilled_slots(paragraph: Any) -> list[Any]:
    return [run for run in paragraph.runs if _run_is_unfilled_slot(run)]


def _cell_is_unfilled(cell: Any) -> bool:
    text = _cell_text(cell)
    if not text:
        return True
    if any(token in text for token in ("____", "＿＿", "待填", "填写")):
        return True
    return any(_paragraph_unfilled_slots(paragraph) for paragraph in cell.paragraphs)


def _prefix_label_already_has_value(text: str, label: str) -> bool:
    """段落前缀 label 后面已经有值时，不再因后续其它 slot 误报当前字段。

    典型模板：`电话：13665935816传真：`。段落仍有空位/冒号残留，
    但“电话”本身已经有值，不能把“传真”的空位算作“手机号码”未填。
    """
    if not text or not label:
        return False
    match = re.match(rf"^\s*{re.escape(label)}\s*[：:]\s*(.+)$", text)
    if not match:
        return False
    rest = match.group(1).strip()
    if not rest:
        return False
    # 下一个中文 label 之前已有数字/汉字/字母，即视为当前 label 已填。
    before_next_label = re.split(r"[一-鿿A-Za-z0-9\s]{1,12}[：:]", rest, maxsplit=1)[0].strip()
    sample = before_next_label or rest
    if set(sample) <= _SLOT_BLANK_CHARS:
        return False
    if _looks_like_hint_placeholder(sample)[0]:
        return False
    return bool(re.search(r"[\u4e00-\u9fffA-Za-z0-9]", sample))


def scan_unfilled_placeholders(doc: Any) -> list[dict[str, Any]]:
    """打开已填写的 docx，列出仍空着的占位符（带可识别 label 的才上报）。

    主智能体根据此列表向用户提问，再用新值重调 create_bid_docx。
    无 label 的纯下划线段落（签字位/盖章位等）不上报，避免噪声。

    返回值按 (canonical, section, kind) 去重，保留每个位置的 detail；
    需要按字段 dedup 取一次提问的，用 unfilled_field_summary() 帮助函数。
    """
    remaining: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str]] = set()

    def _push(*, section: str, label: str, canonical: str, kind: str, preview: str) -> None:
        key = (canonical or label, section, kind)
        if key in seen_keys:
            return
        seen_keys.add(key)
        remaining.append(
            {
                "section": section,
                "label": label,
                "canonical_field": canonical,
                "kind": kind,
                "preview": preview,
            }
        )

    # —— 段落级 ——
    current_section = "封面"
    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        for needle, label in _SECTION_PATTERNS:
            if needle in text:
                current_section = label
                break
        unfilled_runs = _paragraph_unfilled_slots(paragraph)
        if not unfilled_runs:
            continue
        # 推断 label：先 `标签：` 前缀，再括号注释，最后看 slot 自身是不是 `（xxx）` 提示
        label = ""
        canonical = ""
        prefix_match = _LABEL_COLON_RE.match(text)
        if prefix_match:
            label = prefix_match.group(1).strip()
            canonical = _canonical_field_for_label(label)
            if canonical and _prefix_label_already_has_value(text, label):
                continue
        if not canonical:
            for paren_match in _PAREN_HINT_RE.finditer(text):
                hint = paren_match.group(1).strip()
                hint_canonical = _canonical_field_for_label(hint)
                if hint_canonical:
                    label = hint
                    canonical = hint_canonical
                    break
        if not canonical:
            for run in unfilled_runs:
                is_hint, hint_text, hint_canonical = _looks_like_hint_placeholder(run.text or "")
                if is_hint and hint_canonical:
                    label = hint_text
                    canonical = hint_canonical
                    break
        if not canonical:
            continue  # 无 label → 视为签字/盖章位等，不上报
        _push(
            section=current_section,
            label=label,
            canonical=canonical,
            kind="paragraph_slot",
            preview=text[:80],
        )

    # —— 表格级 ——
    for table_index, table in enumerate(doc.tables):
        section = _infer_table_section(doc, table)
        for row in table.rows:
            cells = _unique_row_cells(row)
            cell_texts = [_cell_text(cell) for cell in cells]
            for index, cell in enumerate(cells):
                label_text = cell_texts[index]
                if not label_text:
                    continue
                # label 候选
                label_candidate = label_text
                if "：" in label_text or ":" in label_text:
                    label_candidate = re.split(r"[：:]", label_text, 1)[0].strip()
                if len(label_candidate) > 30 or not label_candidate:
                    continue
                canonical = _canonical_field_for_label(label_candidate)
                if not canonical:
                    continue  # 不在 canonical 映射里的不上报，避免误报"工程概况"这种业绩行
                # 只检查紧邻右侧的值单元格。
                #
                # 原实现会向右扫 3 格；在“传 真 | 0595... | 网 址 | 空”
                # 这种一行多组 label/value 的表格中，会越过已填写的传真值，
                # 把后面的“网址”空格误判成“传真未填”。
                if index + 1 >= len(cells):
                    continue
                value_cell = cells[index + 1]
                if not _cell_is_unfilled(value_cell):
                    continue
                _push(
                    section=section,
                    label=label_candidate,
                    canonical=canonical,
                    kind="table_label",
                    preview=" | ".join(cell_texts[:6])[:120],
                )

    return remaining


def unfilled_field_summary(remaining: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """把 scan_unfilled_placeholders 的结果按 canonical_field 折叠到"一字段一项"。

    同一字段在多个段落/表格都空着时，仅返回一个待确认项，含全部位置列表。
    """
    by_field: dict[str, dict[str, Any]] = {}
    for item in remaining:
        key = item.get("canonical_field") or item.get("label") or ""
        if not key:
            continue
        entry = by_field.setdefault(
            key,
            {
                "field": key,
                "kind": "post_fill_missing",
                "occurrences": [],
            },
        )
        entry["occurrences"].append(
            {
                "section": item.get("section", ""),
                "label": item.get("label", ""),
                "kind": item.get("kind", ""),
                "preview": item.get("preview", ""),
            }
        )
    summary: list[dict[str, Any]] = []
    for entry in by_field.values():
        sections = sorted({occ["section"] for occ in entry["occurrences"] if occ["section"]})
        section_hint = "、".join(sections) if sections else "投标文件"
        entry["question"] = f"模板中 {section_hint} 的'{entry['field']}'仍空白，请提供。"
        summary.append(entry)
    return summary


