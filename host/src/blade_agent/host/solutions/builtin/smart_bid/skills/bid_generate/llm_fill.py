"""LLM 子智能体驱动的模板填写。

替代所有关键词/canonical/位置硬编码路径。流程：

1. enumerate_template_slots(template) → 把每个空位编号，附带 section + 上下文
2. extract_reference_structure(reference) → 把参考 Word 按 section 分组成结构化文本
3. 主进程把 1+2 写成 task JSON，fork 子智能体
4. 子智能体看 slot 上下文，从 reference 里挑值，输出 fill_plan.json: [{slot_id, value, ...}]
5. apply_fill_plan(template, plan) 按 slot_id 寻址写入；不依赖任何 label 匹配

完全摆脱"哪个 label 对应哪个 canonical 字段"的关键词判断。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from paths_io import completion_flag_payload, completion_switch_prompt
from template_manifest import (
    _SECTION_PATTERNS,
    _cell_text,
    _paragraph_unfilled_slots,
    _run_is_unfilled_slot,
    _unique_row_cells,
)

FILL_PLAN_DIRNAME = "智能填写"
FILL_PLAN_TASK_NAME = "智能填写任务.json"
FILL_PLAN_OUTPUT_NAME = "fill_plan.json"
SLOT_MARK = "〖此处待填〗"
MAX_PARAGRAPH_PREVIEW = 220
MAX_TABLE_PREVIEW = 260


def fill_plan_dir(workspace: Path) -> Path:
    return workspace / FILL_PLAN_DIRNAME


# --------------------------------------------------------------------------- #
# 模板空位枚举
# --------------------------------------------------------------------------- #
def _track_section(text: str, current: str) -> str:
    for needle, label in _SECTION_PATTERNS:
        if needle in text:
            return label
    return current


def _paragraph_with_slot_marker(paragraph: Any, slot_run: Any) -> str:
    """重建段落文本，slot run 处替换成 〖此处待填〗。其他 run 文本保留。"""
    target_element = slot_run._element
    parts: list[str] = []
    for run in paragraph.runs:
        if run._element is target_element:
            parts.append(SLOT_MARK)
        else:
            parts.append(run.text or "")
    return "".join(parts).strip()


def _row_with_slot_marker(cells: list[Any], target_cell: Any) -> str:
    target_tc = target_cell._tc
    parts: list[str] = []
    for cell in cells:
        if cell._tc is target_tc:
            parts.append(SLOT_MARK)
        else:
            text = _cell_text(cell)
            parts.append(text if text else "[空]")
    return " | ".join(parts)


def _cell_has_unfilled(cell: Any) -> bool:
    text = _cell_text(cell)
    if not text:
        return True
    if any(token in text for token in ("____", "＿＿", "待填", "填写")):
        return True
    return any(
        _run_is_unfilled_slot(run)
        for paragraph in cell.paragraphs
        for run in paragraph.runs
    )


def _table_section(doc: Any, target_table: Any, paragraphs: list[Any]) -> tuple[str, str]:
    """返回 (section, 最近的非空段落作为 table 标题)。"""
    body_children = list(doc._element.body.iterchildren())
    section = "封面"
    last_heading = ""
    para_idx = 0
    for child in body_children:
        if child.tag.endswith("}p"):
            if para_idx >= len(paragraphs):
                continue
            text = paragraphs[para_idx].text.strip()
            para_idx += 1
            if text:
                section = _track_section(text, section)
                if len(text) <= 30:
                    last_heading = text
        elif child.tag.endswith("}tbl"):
            if child is target_table._element:
                return section, last_heading
    return section, last_heading


def enumerate_template_slots(doc: Any) -> list[dict[str, Any]]:
    """枚举模板所有空位，输出带 slot_id + 上下文的列表。

    slot_id 格式:
      - 段落: `p{paragraph_index}.r{run_index}`
      - 表格: `t{table_index}.r{row_index}.c{cell_index}`（cell 按去重后索引）
    """
    slots: list[dict[str, Any]] = []
    paragraphs = list(doc.paragraphs)
    current_section = "封面"
    for p_idx, paragraph in enumerate(paragraphs):
        text = paragraph.text.strip()
        current_section = _track_section(text, current_section)
        if not _paragraph_unfilled_slots(paragraph):
            continue
        for r_idx, run in enumerate(paragraph.runs):
            if not _run_is_unfilled_slot(run):
                continue
            preview = _paragraph_with_slot_marker(paragraph, run)
            slots.append(
                {
                    "slot_id": f"p{p_idx}.r{r_idx}",
                    "section": current_section,
                    "kind": "paragraph",
                    "context": preview[:MAX_PARAGRAPH_PREVIEW],
                }
            )

    tables = list(doc.tables)
    for t_idx, table in enumerate(tables):
        section, heading = _table_section(doc, table, paragraphs)
        for r_idx, row in enumerate(table.rows):
            cells = _unique_row_cells(row)
            for c_idx, cell in enumerate(cells):
                if not _cell_has_unfilled(cell):
                    continue
                preview = _row_with_slot_marker(cells, cell)
                slots.append(
                    {
                        "slot_id": f"t{t_idx}.r{r_idx}.c{c_idx}",
                        "section": section,
                        "kind": "table_cell",
                        "table_heading": heading[:30] if heading else "",
                        "context": preview[:MAX_TABLE_PREVIEW],
                    }
                )
    return slots


# --------------------------------------------------------------------------- #
# 图片插入锚点枚举（供子智能体决定每张图片插在哪——正文章节标题，排除目录页）
# --------------------------------------------------------------------------- #
_W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_HEADING_NUM_RE = re.compile(r"^[（(]?\s*[0-9一二三四五六七八九十]+\s*[）)]?\s*[、.．:：]")
_ANCHOR_KEYWORDS = (
    "其他资料", "附件", "证明材料", "补充材料", "资格", "商务",
    "投标人基本情况", "法定代表人", "委托代理", "授权委托",
    "项目负责人", "账户", "承诺", "营业执照", "资质", "许可证", "身份证", "建造师",
)


def _para_has_page_break(paragraph: Any) -> bool:
    return bool(paragraph._p.findall(f'.//{_W_NS}br[@{_W_NS}type="page"]'))


def _toc_paragraph_indices(paragraphs: list[Any]) -> set[int]:
    """目录页上所有段落的下标集合（首个非空段落归一化后以"目录"开头的那一页）。"""
    pages: list[list[int]] = [[]]
    for i, p in enumerate(paragraphs):
        pages[-1].append(i)
        if _para_has_page_break(p):
            pages.append([])
    toc: set[int] = set()
    for page in pages:
        for i in page:
            head = re.sub(r"\s+", "", paragraphs[i].text)
            if not head:
                continue
            if head.startswith("目录"):
                toc.update(page)
            break  # 只看每页首个非空段落
    return toc


def _is_image_anchor_heading(text: str, paragraph: Any) -> bool:
    """判断段落是否适合作为图片插入锚点：章节标题（编号/加粗）或含资料类关键词的短段。"""
    if len(text) > 40:
        return False
    if _HEADING_NUM_RE.match(text):
        return True
    if any(r.font.bold for r in paragraph.runs):
        return True
    return any(kw in text for kw in _ANCHOR_KEYWORDS)


def enumerate_image_anchors(doc: Any) -> list[dict[str, Any]]:
    """枚举正文里可作为图片插入锚点的段落，供子智能体按 anchor_id 指定每张图插在哪。

    anchor_id 形如 `a{paragraph_index}`，与 doc.paragraphs 下标一致——
    应用时直接按下标还原段落，因填值不增删段落，下标在生成阶段保持稳定。
    排除目录页上的条目（避免把图片插进目录）。
    """
    paragraphs = list(doc.paragraphs)
    toc = _toc_paragraph_indices(paragraphs)
    anchors: list[dict[str, Any]] = []
    current_section = "封面"
    for p_idx, paragraph in enumerate(paragraphs):
        text = paragraph.text.strip()
        current_section = _track_section(text, current_section)
        if p_idx in toc or not text:
            continue
        if _is_image_anchor_heading(text, paragraph):
            anchors.append(
                {"anchor_id": f"a{p_idx}", "section": current_section, "text": text[:40]}
            )
    return anchors


# --------------------------------------------------------------------------- #
# 参考 Word 结构化抽取（只走结构，不做 label 推断）
# --------------------------------------------------------------------------- #
def extract_reference_structure(doc: Any) -> dict[str, Any]:
    """把 docx 拆成 section 列表，每个 section 含段落和表格的纯文本。

    LLM 子智能体直接看这份结构化输出，不需要主进程帮它判断 label/value。
    """
    sections: list[dict[str, Any]] = []
    current_section_name = "封面"
    current_section = {"name": current_section_name, "paragraphs": [], "tables": []}
    sections.append(current_section)

    body_children = list(doc._element.body.iterchildren())
    paragraphs = list(doc.paragraphs)
    tables = list(doc.tables)
    para_idx = 0
    table_idx = 0
    for child in body_children:
        if child.tag.endswith("}p"):
            if para_idx >= len(paragraphs):
                continue
            text = paragraphs[para_idx].text.strip()
            para_idx += 1
            if not text:
                continue
            new_section = _track_section(text, current_section_name)
            if new_section != current_section_name:
                current_section_name = new_section
                current_section = {"name": current_section_name, "paragraphs": [], "tables": []}
                sections.append(current_section)
            current_section["paragraphs"].append(text)
        elif child.tag.endswith("}tbl"):
            if table_idx >= len(tables):
                continue
            table = tables[table_idx]
            table_idx += 1
            rows = []
            for row in table.rows:
                cells = _unique_row_cells(row)
                rows.append([_cell_text(c) for c in cells])
            if rows:
                current_section["tables"].append({"rows": rows})

    # 清空白 section
    return {"sections": [s for s in sections if s["paragraphs"] or s["tables"]]}


# --------------------------------------------------------------------------- #
# 子智能体 prompt
# --------------------------------------------------------------------------- #
def build_fill_plan_prompt(*, task_file: Path, output_file: Path) -> str:
    return f"""⛔⛔ 任务边界（最高优先级，先读这一段再做事）⛔⛔
你是一个**一次性微任务**子智能体，本次生命周期**只做一件事，做完立刻终止**：
    Read 任务 JSON → Write fill_plan.json → 回复「已写入 fill_plan.json」→ 停止。
- 写完文件、回复完那一句后，**不要再调用任何工具、不要再输出任何文字**。你的任务到此结束。
- 你**不是主智能体**，**看不到也不要执行** SKILL.md 的整体流程：预演、向用户确认、生成投标文件**统统不是你的事**。
- **严禁**调用下列任何工具（即使你"觉得"下一步该做，也绝不要做，直接把控制权交回主智能体）：
  AskUserQuestion、LoadSkillTools、ListSkillTools、fork:Agent、Agent、以及任何 prepare_*/collect_*/create_bid_docx/inspect_* 业务工具。
- 本任务**只允许** Read、Write 两个工具。
- 禁止向用户提问；不确定/找不到的字段就跳过该 slot，不要编造。

{completion_switch_prompt(output_file)}

你的唯一职责：根据参考资料，把模板空位的值填进 fill_plan.json。

⚠️ 路径处理规则（极重要）：
- Read 和 Write 的 path 参数**必须与下文字面值完全一致**，**不要省略任何子目录、不要修改中文标点、不要在中文/数字/字母之间加空格**
- 输入路径：{task_file}
- 输出路径：{output_file}
- 输出路径里 "智能填写" 是一个独立的子目录，**不能省略**，不能写成 `投标文件生成与编辑/fill_plan.json`，必须是 `投标文件生成与编辑/智能填写/fill_plan.json`

执行：
1. Read 任务 JSON（**逐字符按下面字面值传 path 参数**）：
   {task_file}
2. 任务 JSON 里有 **4 块** 资料：
   - `template_slots`: 模板里每个空位，含 slot_id、所在 section、上下文（用 〖此处待填〗 标出位置）
   - `references`: 文档资料（来自上一步"文档整理"）。每项含 `source_file` + `role`（`招标文件原文（项目级字段权威来源）` 或 `历史投标参考件`），并带 **`organized`**（已整理的事实：`facts` 键值 + `notes` 自由文本）。少数回退情况下改带 `structure`（原始按 section 分组的段落与表格）——两种都按"含义"去取值即可
   - `image_insights`: 图片识别结果。**身份证号 / 营业执照号 / 资质证书编号 / 安全生产许可证编号 / 建造师注册编号 / 安全员B证编号等单值字段优先从这里取**（图片直接拍照来的，最权威）。`image_insights.aggregated_fields` 是跨图聚合后的 `{{字段名: 值}}` 映射，`image_insights.records[].fields` 是单张图的原始抽取
   - `image_anchors`: 模板正文里可插入图片的锚点（已排除目录页），每个含 `anchor_id` + 章节 `text`。你要为每张资质/证件图片选一个最贴切的锚点，决定它插在哪个段落**之后**
3. 对每个 slot 决定值——**按"含义"匹配，不要死抠字面标签**：
   - **逐个 slot 都要处理**：`template_slots` 里**每一个** slot 都要尝试，references / image_insights 里只要有语义对应的值就填上，**不允许因为"嫌多"或"漏看"而跳过**。最后清点：除了确实查无此值的，其它都应进 entries。
   - **靠语义理解，不靠标签字面相等**：先想"这个 slot 在业务上要的是什么信息"，再去资料里找**意思相同**的值——**标签措辞不同是常态**：模板写"统一社会信用代码"、资料里写"营业执照号"，是同一串 18 位号码；"注册资本"="注册资金"；"成立日期"="成立时间"；"项目负责人"="拟派项目负责人"。**只要是同一个东西就填，不要因为字眼不一样就放过**。
   - **来源**：身份证号/营业执照号/证书编号等"图片才有的字段"优先 image_insights；项目名称/标段/日期等优先招标原文；公司基本信息/人员经历看公司参考 Word。
   - **同一类信息出现在不同对象时按对象区分**（典型：法定代表人身份证 vs 委托代理人身份证），别张冠李戴。
   - **项目级字段保护**：某份参考 Word 的项目编号跟本次招标不一致时，不要从那份 Word 拷项目级字段。
   - **指令性括号不是值**：`（盖章）`/`（签字）`/`（盖单位公章）`/`（盖名字章）` 跳过。
   - **确实查无此值**才跳过（写进 skipped_slots 说明原因），不要瞎填。
4. 图片插入位置（**默认走"附件追加"，image_plan 通常留空**）：
   - **默认：不要把任何证照/证件图片放进 image_plan（直接写 `"image_plan": []`）**。
     应用端会把所有图片统一追加到投标文件"其他资料/附件"部分的末尾，并按 附件一、附件二… 顺延编号。
   - **唯一例外**：模板里**明确标出了某张图片的插入位置**（例如某段写着"营业执照复印件粘贴处""XX证书上传处""此处粘贴XX复印件"等占位标记）时，才在 image_plan 里给那张图指定对应的 anchor_id（从 image_anchors 取）。
   - **禁止**凭材料类型猜测把图片分散插到"投标人基本情况表""法定代表人资格证明书""拟派出项目负责人"等正文章节——除非模板里有上述明确占位标记。
5. **严格**按下面 JSON 格式写入 output_file（{output_file}）：

```json
{{
  "entries": [
    {{
      "slot_id": "p3.r1",
      "value": "福建省一米建设发展有限公司",
      "source": "投标人基本情况表 / 投标人名称"
    }},
    {{
      "slot_id": "t1.r0.c1",
      "value": "陈文勇",
      "source": "项目负责人简要情况表 / 姓名"
    }}
  ],
  "image_plan": [],
  "skipped_slots": [
    {{"slot_id": "p10.r2", "reason": "项目级字段，参考项目编号与本次招标不一致"}}
  ]
}}
```

> 上例 `image_plan` 为空 —— 这是**常态**（模板没有明确图片占位标记时，所有图片由应用端追加到附件区）。
> 仅当模板有明确占位（如"营业执照复印件粘贴处"）时才写 `[{{"filename": "营业执照.png", "after_anchor_id": "a40"}}]`。

⚠️ **schema 硬性规则**：
- 顶层必须含 `{{"entries": [...]}}`；图片插入用顶层 `{{"image_plan": [...]}}`（无明确占位时为 `[]`）
- 每个 entry **必须**含 `slot_id`，slot_id 来自任务 JSON `template_slots` 里的 `slot_id` 字段，**原样照抄**，不能改写、不能改成 section/label 形式
- 不能输出 `{{"section": ..., "label": ..., "canonical": ..., "value": ...}}` 这样的格式 —— 没有 slot_id 的 entry 会被丢弃
- image_plan 每项含 `filename`（照抄 image_insights.records[].filename）+ `after_anchor_id`（照抄 image_anchors 里的 anchor_id，形如 `a40`）

6. 完成后只回复一句「已写入 {output_file}」，然后**立刻停止**——不要再调用任何工具、不要预演、不要向用户确认、不要生成投标文件、不要 fork 新的子智能体。任务结束。
"""


# --------------------------------------------------------------------------- #
# 应用 fill_plan
# --------------------------------------------------------------------------- #
def _parse_slot_id(slot_id: str) -> dict[str, Any] | None:
    """解析 slot_id；兼容子智能体用 `_` 或 `.` 分隔的两种写法。

    规范：`p3.r1` / `t2.r0.c5`
    兼容：`p3_r1` / `t2_r0_c5` / `p3.r1` / 等
    """
    if not slot_id:
        return None
    # 把下划线统一成点号再解析
    normalized = slot_id.replace("_r", ".r").replace("_c", ".c")
    if normalized.startswith("p") and ".r" in normalized:
        try:
            p_part, r_part = normalized[1:].split(".r", 1)
            return {"kind": "paragraph", "p": int(p_part), "r": int(r_part)}
        except ValueError:
            return None
    if normalized.startswith("t") and ".r" in normalized and ".c" in normalized:
        try:
            rest = normalized[1:]
            t_part, after_t = rest.split(".r", 1)
            r_part, c_part = after_t.split(".c", 1)
            return {"kind": "table_cell", "t": int(t_part), "r": int(r_part), "c": int(c_part)}
        except ValueError:
            return None
    return None


def _date_parts(value: str) -> tuple[str, str, str] | None:
    match = re.search(r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", value or "")
    if not match:
        return None
    year, month, day = match.groups()
    return year, str(int(month)), str(int(day))


def _label_matches_hint(label: str, hint: str) -> bool:
    """判断 plan label/canonical 是否对应同一括号提示。

    qwen 这类模型有时会把 entry 写成 `label=招标项目名称及标段`，
    模板提示是 `（招标项目名称）`；也有 `项目名称` ↔ `招标项目名称`
    这种 canonical 差异。这里做宽松匹配，只用于清理已成功填写位置旁边的
    指示性括号，不参与找值。
    """
    from template_manifest import _canonical_field_for_label

    left = _normalize_label_key(label)
    right = _normalize_label_key(hint)
    if not left or not right:
        return False
    if left == right or left in right or right in left:
        return True
    left_canonical = _canonical_field_for_label(left)
    right_canonical = _canonical_field_for_label(right)
    return bool(left_canonical and right_canonical and left_canonical == right_canonical)


def _clear_matching_hint_runs(paragraph: Any, label: str) -> None:
    """清理同段落中已被值替代的 `（字段名）` 提示 run。

    模板常见形态是 `____（项目名称）`。slot 写入后如果不清理括号提示，
    后置扫描会把 `（项目名称）` 当作仍未填写，导致“值已存在但仍提示手填”。
    """
    from template_manifest import _looks_like_hint_placeholder

    for run in paragraph.runs:
        is_hint, hint_text, _ = _looks_like_hint_placeholder(run.text or "")
        if is_hint and _label_matches_hint(label, hint_text):
            run.text = ""


def _apply_date_to_paragraph(paragraph: Any, value: str) -> bool:
    parts = _date_parts(value)
    if parts is None:
        return False
    text = paragraph.text
    if "年" not in text or "月" not in text or "日" not in text:
        return False
    slots = [run for run in paragraph.runs if _run_is_unfilled_slot(run)]
    if len(slots) < 3:
        return False
    for run, part in zip(slots[:3], parts, strict=False):
        run.text = part
        run.underline = True
    return True


def _collapse_contiguous_slot_runs(paragraph: Any, filled_run: Any) -> None:
    """填入值后，把与该 run 相邻、同属一个空白的其它未填占位 run 清空。

    Word 常把一条下划线空白拆成多个相邻 run（如 `____` `____`）。enumerate 会把每个
    run 当成独立 slot，子智能体可能对同一空白的每个 run 各发一条 entry，导致同一个值被
    写两遍（"投标人：公司名公司名"）。这里在写入后清掉**紧邻**的其它未填占位 run，保证
    一条空白只承载一份值。遇到普通文字 / 已填值 / 指令括号（如"（盖单位公章）"）即停止，
    因此不会越过 label 去清掉其它字段的空位。
    """
    runs = list(paragraph.runs)
    target = filled_run._element
    try:
        idx = next(i for i, run in enumerate(runs) if run._element is target)
    except StopIteration:
        return

    def _sweep(ordered: list[Any]) -> None:
        for run in ordered:
            if _run_is_unfilled_slot(run):
                run.text = ""
                run.underline = False
            elif (run.text or "") == "":
                # 跨过 Word 在拆分空白时插入的空 run（无文字、无下划线），继续找后续同空白占位。
                # 真正的字段边界一定带可见 label 文字（"招标人："/"："），会在 else 分支停下。
                continue
            else:
                break

    _sweep(runs[idx + 1:])
    _sweep(list(reversed(runs[:idx])))


def _apply_to_paragraph(doc: Any, p_idx: int, r_idx: int, value: str, label: str = "") -> bool:
    paragraphs = list(doc.paragraphs)
    if p_idx >= len(paragraphs):
        return False
    paragraph = paragraphs[p_idx]
    if _label_matches_hint(label, "日期") and _apply_date_to_paragraph(paragraph, value):
        return True
    runs = list(paragraph.runs)
    if r_idx >= len(runs):
        return False
    run = runs[r_idx]
    if not _run_is_unfilled_slot(run):
        return False
    run.text = value
    run.underline = True
    _clear_matching_hint_runs(paragraph, label)
    # 清掉同一空白被 Word 拆出的相邻占位 run，避免同值写两遍。
    _collapse_contiguous_slot_runs(paragraph, run)
    return True


def _apply_to_cell(doc: Any, t_idx: int, r_idx: int, c_idx: int, value: str) -> bool:
    from copy import deepcopy

    tables = list(doc.tables)
    if t_idx >= len(tables):
        return False
    table = tables[t_idx]
    rows = list(table.rows)
    if r_idx >= len(rows):
        return False
    cells = _unique_row_cells(rows[r_idx])
    if c_idx >= len(cells):
        return False
    cell = cells[c_idx]
    # 1) 优先替换 cell 内仍是 slot 的 run
    for paragraph in cell.paragraphs:
        for run in paragraph.runs:
            if _run_is_unfilled_slot(run):
                run.text = value
                run.underline = True
                return True
    # 2) cell 整体空 → 写入
    if not _cell_text(cell):
        paragraph = cell.paragraphs[0] if cell.paragraphs else cell.add_paragraph()
        format_source = None
        for run in paragraph.runs:
            if run._element.rPr is not None:
                format_source = run
                break
        for run in paragraph.runs:
            run.text = ""
        target = paragraph.runs[0] if paragraph.runs else paragraph.add_run()
        if format_source is not None and format_source._element.rPr is not None:
            target._element.get_or_add_rPr().clear()
            target._element.get_or_add_rPr().extend(deepcopy(format_source._element.rPr).getchildren())
        target.text = value
        return True
    return False


def _looks_like_entry(item: Any) -> bool:
    """item 看起来是个 fill entry：有 value 字段，或同时有 label 和某种 id。"""
    if not isinstance(item, dict):
        return False
    if "value" in item:
        return True
    if ("label" in item or "field" in item) and ("slot_id" in item or "section" in item):
        return True
    return False


def _unwrap_plan(plan: Any) -> list[dict[str, Any]]:
    """从子智能体输出的"任意 schema"里抠出 entry 列表。

    策略：
      1. 直接列表 → 返回
      2. dict → 找任何 value 是 "看起来像 entry 列表" 的 key（无需精确名字）
      3. 递归找 wrapper（包装类 key 如 fill_plan/result/data）
    """
    if isinstance(plan, list):
        return [e for e in plan if isinstance(e, dict)]
    if not isinstance(plan, dict):
        return []
    # 1) 任何含 entry list 的 key（fill_slots / entries / slots / items / fills / x_slots / ...）
    for value in plan.values():
        if isinstance(value, list) and value:
            # 至少 3 个元素 + 大多数像 entry → 取它
            entry_like = [x for x in value if _looks_like_entry(x)]
            if entry_like and len(entry_like) >= max(1, len(value) // 2):
                return entry_like
    # 2) 递归 wrapper
    for value in plan.values():
        if isinstance(value, (dict, list)):
            inner = _unwrap_plan(value)
            if inner:
                return inner
    return []


def extract_image_plan(plan: Any) -> list[dict[str, str]]:
    """从 fill_plan.json 里抠出图片插入计划，返回 [{filename, after_anchor_id}]（容错）。

    接受的 key：image_plan / image_placements / images（值需是含 filename + anchor 的 dict 列表）。
    """
    if not isinstance(plan, dict):
        return []

    def _norm(items: Any) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        if not isinstance(items, list):
            return out
        for it in items:
            if not isinstance(it, dict):
                continue
            fn = it.get("filename") or it.get("file") or it.get("name") or it.get("image")
            anchor = (
                it.get("after_anchor_id")
                or it.get("anchor_id")
                or it.get("anchor")
                or it.get("after")
            )
            if fn and anchor:
                out.append({"filename": str(fn), "after_anchor_id": str(anchor)})
        return out

    for key in ("image_plan", "image_placements", "images", "image_entries"):
        got = _norm(plan.get(key))
        if got:
            return got
    return []


def apply_fill_plan(doc: Any, plan: Any) -> dict[str, Any]:
    """按 slot_id 直接寻址写入；兼容子智能体常见输出变体。

    每个 entry 同时尝试两条路：
      A) 严格 slot_id（`p3.r1` / `t1.r0.c1`）→ 直接寻址
      B) 解析失败或缺 slot_id → 拿 section + label 用模板 label index 反查
    """
    entries = _unwrap_plan(plan)
    label_to_slot = _build_template_label_index(doc) if entries else {}

    filled: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    schema_fallback_count = 0

    def _try_apply(parsed: dict[str, Any], value: str, label: str = "") -> bool:
        if parsed["kind"] == "paragraph":
            return _apply_to_paragraph(doc, parsed["p"], parsed["r"], value, label)
        if parsed["kind"] == "table_cell":
            return _apply_to_cell(doc, parsed["t"], parsed["r"], parsed["c"], value)
        return False

    for entry in entries:
        value = str(entry.get("value", "") or "").strip()
        if not value:
            continue

        section = str(entry.get("section", "") or "")
        label = str(
            entry.get("label", "")
            or entry.get("canonical", "")
            or entry.get("canonical_field", "")
            or entry.get("field", "")
            or ""
        )

        # —— 优先用 section + label 反查（同字段多处都填）——
        applied_ids: list[str] = []
        for cand_id in _lookup_slot_ids_by_label(label_to_slot, section, label):
            parsed = _parse_slot_id(cand_id)
            if parsed is None:
                continue
            if _try_apply(parsed, value, label):
                applied_ids.append(cand_id)
                schema_fallback_count += 1

        # 反查没填上 → 再试子智能体给的原 slot_id
        if not applied_ids:
            raw_slot_id = str(entry.get("slot_id", "") or "")
            parsed = _parse_slot_id(raw_slot_id) if raw_slot_id else None
            if parsed and _try_apply(parsed, value, label):
                applied_ids.append(raw_slot_id)

        if applied_ids:
            for sid in applied_ids:
                filled.append({"slot_id": sid, "value": value, "source": entry.get("source", "")})
        else:
            failed.append(
                {
                    "raw_slot_id": entry.get("slot_id", ""),
                    "raw_label": label,
                    "raw_section": section,
                    "reason": "label 反查不到 + 给的 slot_id 也填不上",
                }
            )

    return {
        "filled_count": len(filled),
        "failed_count": len(failed),
        "schema_fallback_count": schema_fallback_count,
        "entry_count": len(entries),
        "filled": filled,
        "failed": failed,
    }


# --------------------------------------------------------------------------- #
# 子智能体 schema 兜底：section + label → slot_id
# --------------------------------------------------------------------------- #
def _normalize_label_key(text: str) -> str:
    import re

    text = re.sub(r"\s+", "", text or "")
    return text.strip("：:|（）()【】[] ")


def _add_label_to_index(
    index: dict[tuple[str, str], list[str]],
    section: str,
    label: str,
    slot_id: str,
) -> None:
    """加 (section, label) → [slot_id, ...]；同 label 多处都记录，apply 时全填。

    同时为 canonical 别名建索引（模板 label="日期" → canonical="投标日期"）。
    """
    from template_manifest import _canonical_field_for_label

    if not label:
        return
    for key in [(section, label), ("", label)]:
        index.setdefault(key, [])
        if slot_id not in index[key]:
            index[key].append(slot_id)
    canonical = _canonical_field_for_label(label)
    if canonical and canonical != label:
        for key in [(section, canonical), ("", canonical)]:
            index.setdefault(key, [])
            if slot_id not in index[key]:
                index[key].append(slot_id)


def _build_template_label_index(doc: Any) -> dict[tuple[str, str], list[str]]:
    """走遍模板的 unfilled 位置，建 (section, label) → slot_id 索引。

    每个 label 同时加它的 canonical 别名（如模板 label="日期"
    → canonical="投标日期"，子智能体用"投标日期"也能命中）。
    """
    import re

    from template_manifest import (
        _LABEL_COLON_RE,
        _PAREN_HINT_RE,
        _SECTION_PATTERNS,
        _canonical_field_for_label,
        _looks_like_hint_placeholder,
        _paragraph_unfilled_slots,
        _run_is_unfilled_slot,
        _unique_row_cells,
    )

    index: dict[tuple[str, str], str] = {}
    current_section = "封面"
    paragraphs = list(doc.paragraphs)

    for p_idx, paragraph in enumerate(paragraphs):
        text = paragraph.text.strip()
        for needle, sect_label in _SECTION_PATTERNS:
            if needle in text:
                current_section = sect_label
                break
        if not _paragraph_unfilled_slots(paragraph):
            continue
        label = ""
        prefix = _LABEL_COLON_RE.match(text)
        if prefix:
            label = _normalize_label_key(prefix.group(1))
        if not label:
            for paren in _PAREN_HINT_RE.finditer(text):
                hint = paren.group(1).strip()
                if _canonical_field_for_label(hint) or _looks_like_hint_placeholder(f"（{hint}）")[0]:
                    label = _normalize_label_key(hint)
                    break
        for r_idx, run in enumerate(paragraph.runs):
            if not _run_is_unfilled_slot(run):
                continue
            slot_id = f"p{p_idx}.r{r_idx}"
            _add_label_to_index(index, current_section, label, slot_id)
            is_hint, hint_text, _ = _looks_like_hint_placeholder(run.text or "")
            if is_hint and hint_text:
                _add_label_to_index(
                    index, current_section, _normalize_label_key(hint_text), slot_id
                )
            break

    tables = list(doc.tables)
    for t_idx, table in enumerate(tables):
        for r_idx, row in enumerate(table.rows):
            cells = _unique_row_cells(row)
            for c_idx, cell in enumerate(cells):
                if cell.text.strip():
                    continue
                if c_idx == 0:
                    continue
                left = cells[c_idx - 1]
                left_text = left.text.strip()
                if not left_text:
                    continue
                head = re.split(r"[：:]", left_text, 1)[0]
                label = _normalize_label_key(head)
                if not label:
                    continue
                slot_id = f"t{t_idx}.r{r_idx}.c{c_idx}"
                _add_label_to_index(index, current_section, label, slot_id)
    return index


def _lookup_slot_ids_by_label(
    index: dict[tuple[str, str], list[str]], section: str, label: str
) -> list[str]:
    """返回所有匹配 (section, label) 的 slot_id 列表（同字段多处都返回）。"""
    if not label:
        return []
    key = _normalize_label_key(label)
    if not key:
        return []
    # 1) 精确 section + label
    hit = index.get((section, key))
    if hit:
        return list(hit)
    # 2) 跨 section 同 label
    hit = index.get(("", key))
    if hit:
        return list(hit)
    # 3) 模糊：label 包含/被包含
    if len(key) >= 3:
        collected: list[str] = []
        seen: set[str] = set()
        for (idx_sect, idx_label), slot_ids in index.items():
            if idx_sect not in (section, ""):
                continue
            if len(idx_label) < 3:
                continue
            if idx_label in key or key in idx_label:
                for sid in slot_ids:
                    if sid not in seen:
                        seen.add(sid)
                        collected.append(sid)
        return collected
    return []


# --------------------------------------------------------------------------- #
# 任务装配（主进程调用）
# --------------------------------------------------------------------------- #
def _extract_image_reference_payload(workspace: Path) -> dict[str, Any]:
    """把图片识别结果包装成子智能体可读的"另一类 reference"。

    结构与 Word reference 对齐：含 records（每张图的 raw fields + 材料类型）+
    aggregated fields（跨图聚合后的字段，对身份证/营业执照/资质证书号等单值字段最有用）。
    """
    try:
        from image_insights import load_image_insights
    except ImportError:
        return {"records": [], "fields": {}}
    try:
        loaded = load_image_insights(workspace)
    except Exception:
        return {"records": [], "fields": {}}
    records: list[dict[str, Any]] = []
    for rec in loaded.get("records", []):
        # 只保留对填值有用的关键 key，避免 token 爆炸
        records.append(
            {
                "title": rec.get("title", ""),
                "material_type": rec.get("材料类型", ""),
                "summary": rec.get("摘要", ""),
                "filename": rec.get("文件名", ""),
                "fields": {k: v for k, v in (rec.get("fields", {}) or {}).items() if v and v != "无"},
            }
        )
    return {
        "records": records,
        "aggregated_fields": loaded.get("fields", {}),
    }


def make_fill_plan_task(
    *,
    workspace: Path,
    template_path: Path,
    reference_paths: list[Path],
    tender_path: Path | None = None,
    document_records: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """生成给子智能体的 task JSON 和 prompt，返回 manifest（含 fork batch 描述）。

    喂给子智能体的"参考资料"包含三类：
      1. 文档资料（步骤 2.5 子智能体整理好的紧凑事实 facts+notes）——**优先**用它替代直接读原始 Word；
         没有 document_records 时回退到直接读参考 Word 原文 + 招标文件原文（按 section 分组）
      2. 图片识别字段（身份证号、营业执照号、资质证书号等只在图片里的字段）
      3. 招标文件原文（项目编号/名称/招标人 等项目级字段的权威来源）——回退路径下通过 tender_path 注入
    """
    try:
        from docx import Document
    except ImportError as exc:
        raise RuntimeError("需要 python-docx") from exc

    out_dir = fill_plan_dir(workspace)
    out_dir.mkdir(parents=True, exist_ok=True)

    task_file = out_dir / FILL_PLAN_TASK_NAME
    output_file = out_dir / FILL_PLAN_OUTPUT_NAME

    template_doc = Document(str(template_path))
    template_slots = enumerate_template_slots(template_doc)
    image_anchors = enumerate_image_anchors(template_doc)

    # 模板没有任何可填空位（典型：用户传进来的是已完成排版的成稿）。
    # 不再死锁/退给用户手填——直接写一个空 fill_plan.json，让 create_bid_docx
    # 走"只追加资质图片到附件区"的降级路径（图片插入仍可用）。
    if not template_slots:
        empty_plan = {
            "entries": [],
            "image_plan": [],
            "skipped_slots": [],
            "_reason": "template_has_no_slots",
        }
        output_file.write_text(
            json.dumps(empty_plan, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        return {
            "status": "no_slots",
            "template_slot_count": 0,
            "reference_count": len(reference_paths),
            "task_file": str(task_file),
            "output_file": str(output_file),
            "do_not_fork": True,
            "next_action": "create_bid_docx",
            "instruction": (
                "模板里没有检测到可自动填写的空位（很可能用户上传的是已排版完成的成稿，"
                "而非待填模板）。已写出空的 fill_plan.json，**不要 fork:Agent**。"
                "下一步直接调用 create_bid_docx：它会按 image_plan 兜底把资质图片追加到"
                "文末『资格证明文件（附件）』分区。若用户其实需要从招标文件重新拆分空白模板填写，"
                "请改用 prepare_tender_workspace（不传 template_file）拆出模板后再走本流程。"
            ),
        }

    # 参考资料来源：优先用步骤 2.5 整理好的"文档资料"（紧凑事实 facts+notes，替代直接读原始 Word）；
    # 没有整理结果（document_records 为空）时回退到直接读参考 Word + 招标文件原文。
    references_payload: list[dict[str, Any]] = []
    organized_docs = (
        document_records.get("documents") if isinstance(document_records, dict) else None
    )
    used_document_records = bool(organized_docs)
    if organized_docs:
        for doc_rec in organized_docs:
            if not isinstance(doc_rec, dict):
                continue
            references_payload.append(
                {
                    "source_file": doc_rec.get("source_file", ""),
                    "role": doc_rec.get("role", "历史投标参考件"),
                    "organized": {
                        "facts": doc_rec.get("facts", {}) or {},
                        "notes": doc_rec.get("notes", []) or [],
                    },
                }
            )
    else:
        reference_doc_paths = list(reference_paths)
        if tender_path is not None and tender_path.suffix.lower() == ".docx":
            if tender_path.resolve() not in {p.resolve() for p in reference_doc_paths}:
                reference_doc_paths.append(tender_path)
        for ref_path in reference_doc_paths:
            is_tender = tender_path is not None and ref_path.resolve() == tender_path.resolve()
            try:
                ref_doc = Document(str(ref_path))
                references_payload.append(
                    {
                        "source_file": str(ref_path),
                        "role": "招标文件原文（项目级字段权威来源）" if is_tender else "历史投标参考件",
                        "structure": extract_reference_structure(ref_doc),
                    }
                )
            except Exception as exc:  # pragma: no cover
                references_payload.append(
                    {"source_file": str(ref_path), "error": str(exc)}
                )

    image_payload = _extract_image_reference_payload(workspace)
    task_payload = {
        "template_file": str(template_path),
        "template_slot_count": len(template_slots),
        "template_slots": template_slots,
        "references": references_payload,
        "image_insights": image_payload,
        "image_anchors": image_anchors,
        "output_file": str(output_file),
        "完成开关": completion_flag_payload(output_file),
        "rules": [
            "只读取本任务 JSON；只写 output_file",
            "section + label 双校验匹配；同 label 在不同 section 分别处理",
            "项目编号不一致时不要拷项目级字段",
            "找不到的 slot 直接跳过（不要瞎填，不要写空值）",
            "每张图片按其材料类型选最贴切的 image_anchors 锚点，输出 image_plan",
            "你只是智能填写子智能体：写完 output_file 后**立即结束本次任务**、把控制权交回主智能体；"
            "**禁止**继续执行 inspect_bid_fill_requirements、create_bid_docx 等任何后续步骤——"
            "那些是主智能体的流程，不是你的职责。",
            "完成后只回复：已写入 <output_file>",
        ],
    }
    task_file.write_text(json.dumps(task_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    prompt = build_fill_plan_prompt(task_file=task_file, output_file=output_file)

    manifest = {
        "status": "ready" if template_slots else "no_slots",
        "template_slot_count": len(template_slots),
        "reference_count": len(references_payload),
        "reference_source": "document_records" if used_document_records else "raw_docx",
        "task_file": str(task_file),
        "output_file": str(output_file),
        "fork_batch": {
            "agent_description": "智能填写投标模板",
            "agent_arguments": {
                "description": "投标模板智能填写",
                "prompt": prompt,
            },
            "agent_prompt": prompt,
            "task_file": str(task_file),
            "output_file": str(output_file),
        },
        "instruction": (
            "主智能体必须用 fork_batch.agent_arguments 调一次 fork:Agent，"
            "等子智能体写完 output_file 后调 create_bid_docx 应用 fill_plan。"
            "不要 LoadSkillTools 让子智能体看到本工具集；它只需要 Read+Write。"
            "**不要传 forbid_user_questions**：子智能体不提问由其提示词约束（提示词已明令禁止）；"
            "传该参数会导致父智能体 fork 后丢失 AskUserQuestion，无法再向用户确认。"
        ),
    }
    return manifest


def load_fill_plan(workspace: Path) -> dict[str, Any] | None:
    """读子智能体写好的 fill_plan.json；多路径兜底（子智能体常把路径写偏）。

    候选搜索顺序：
      1. workspace/智能填写/fill_plan.json （规范路径）
      2. workspace/fill_plan.json          （丢了"智能填写/"子目录）
      3. workspace 上一级 /fill_plan.json   （session workspace 根，跨级丢了）
      4. workspace 上一级 / 智能填写 / ...  （跨级 + 子目录）
    """
    candidates = [
        fill_plan_dir(workspace) / FILL_PLAN_OUTPUT_NAME,
        workspace / FILL_PLAN_OUTPUT_NAME,
        workspace.parent / FILL_PLAN_OUTPUT_NAME,
        workspace.parent / FILL_PLAN_DIRNAME / FILL_PLAN_OUTPUT_NAME,
    ]
    for plan_path in candidates:
        if not plan_path.is_file():
            continue
        try:
            data = json.loads(plan_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        data["_loaded_from"] = str(plan_path)
        return data
    return None
