"""投标 docx 模板的高层填写逻辑。

涵盖：
- 封面字段（项目名称/标段/编号/投标人/日期）
- 投标函主段（项目、工期、关键节点、质量、保证金、报价）
- 法定代表人 / 委托代理人 / 项目负责人章节的姓名+身份证号 / 注册编号 / 联系方式
- 投标人基本情况表、项目负责人简要情况表等已知表格
- 输入模板/招标文件路径解析、输出文件名规则
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from docx_io import (
    EXTRACTED_TEMPLATE_NAME,
    _best_format_run,
    _copy_run_format,
    _extract_bid_template_from_tender,
    _paragraph_has_field_slot,
    _run_is_field_slot,
)
from fields_extract import (
    _field_value,
    _first_field_value,
    _project_label,
    money_to_chinese,
)
from fields_extract import _coerce_str_list
from template_manifest import (
    _LABEL_COLON_RE,
    _PAREN_HINT_RE,
    _canonical_field_for_label,
    _cell_is_unfilled,
    _paragraph_unfilled_slots,
    _run_is_unfilled_slot,
)
from paths_io import (
    IMAGE_EXTS,
    _content_fingerprint,
    _fuzzy_resolve_path,
    _resolve_input,
    _skill_workspace,
    _win_to_posix,
)


# --------------------------------------------------------------------------- #
# 输出路径解析（模板 / 招标文件 / 资质图片）
# --------------------------------------------------------------------------- #
def _session_search_roots(session_dir: Path) -> list[Path]:
    """会话内可作为相对路径锚点的目录，供 _resolve_input 容错匹配。

    LLM 传 tool 参数时常在中文/连字符之间插空格（如 `演示输入 - 关闭识图/招标文件 - xxx.docx`），
    这类相对路径必须先锚定到会话工作区，_resolve_input 的 fuzzy 匹配（已做去空格归一化）才能命中。
    """
    roots = [session_dir, _skill_workspace(session_dir), session_dir / "上传文件"]
    return [r for r in roots if r.exists()]


def _resolve_output_template(session_dir: Path, template_file: str) -> Path:
    prepared_dir = _skill_workspace(session_dir) / "原始资料" / "投标模板"
    if template_file:
        try:
            return _resolve_input(
                template_file, kind="template", search_roots=_session_search_roots(session_dir)
            )
        except FileNotFoundError:
            pass  # 显式路径解析失败时，回退到步骤 2 拆出来的模板
    extracted = prepared_dir / EXTRACTED_TEMPLATE_NAME
    if extracted.is_file() and extracted.stat().st_size > 0:
        return extracted
    for candidate in sorted(prepared_dir.glob("*.docx")):
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    for candidate in sorted(prepared_dir.glob("*.doc")):
        if candidate.is_file():
            return candidate
    tender = _resolve_output_tender(session_dir, "")
    if tender is None:
        raise FileNotFoundError("未找到可用招标文件，无法自动拆分投标文件模板。")
    template, _ = _extract_bid_template_from_tender(tender, prepared_dir)
    return template


def _resolve_output_tender(session_dir: Path, tender_file: str) -> Path | None:
    prepared_dir = _skill_workspace(session_dir) / "原始资料" / "招标文件"
    if tender_file:
        try:
            return _resolve_input(
                tender_file, kind="tender", search_roots=_session_search_roots(session_dir)
            )
        except FileNotFoundError:
            pass  # 显式路径解析失败时，回退到步骤 2 已复制好的招标文件
    for suffix in ("*.docx", "*.doc", "*.pdf"):
        for candidate in sorted(prepared_dir.glob(suffix)):
            if candidate.is_file() and candidate.stat().st_size > 0:
                return candidate
    # 兜底：从会话目录里按关键词自动发现招标文件；找不到返回 None。
    # （不再指向任何写死的演示盘符路径。）
    try:
        return _resolve_input("", kind="tender", search_roots=_session_search_roots(session_dir))
    except FileNotFoundError:
        return None


def _resolve_image_paths(session_dir: Path, qualification_images: Any) -> list[Path]:
    paths: list[Path] = []
    seen: set[Path] = set()
    seen_fingerprints: set[str] = set()
    for item in _coerce_str_list(qualification_images):
        candidate = _win_to_posix(item)
        if not candidate.is_absolute():
            candidate = session_dir / candidate
        candidate = _fuzzy_resolve_path(candidate, suffixes=tuple(IMAGE_EXTS)) or candidate.resolve()
        if not candidate.exists() or candidate.suffix.lower() not in IMAGE_EXTS:
            continue
        fingerprint = _content_fingerprint(candidate)
        if candidate not in seen and fingerprint not in seen_fingerprints:
            paths.append(candidate)
            seen.add(candidate)
            seen_fingerprints.add(fingerprint)
    image_dir = _skill_workspace(session_dir) / "原始资料" / "公司资质"
    if image_dir.is_dir():
        for path in sorted(image_dir.rglob("*")):
            resolved = path.resolve()
            if path.suffix.lower() not in IMAGE_EXTS:
                continue
            fingerprint = _content_fingerprint(path)
            if resolved not in seen and fingerprint not in seen_fingerprints:
                paths.append(resolved)
                seen.add(resolved)
                seen_fingerprints.add(fingerprint)
    return paths


# --------------------------------------------------------------------------- #
# Run/段落级填写原语
# --------------------------------------------------------------------------- #
def _replace_text_in_runs(paragraph: Any, replacements: dict[str, str]) -> bool:
    changed = False
    for run in paragraph.runs:
        updated = run.text
        for old, new in replacements.items():
            if old and old in updated:
                updated = updated.replace(old, new)
        if updated != run.text:
            run.text = updated
            changed = True
    return changed


def _set_paragraph_text(paragraph: Any, value: str) -> None:
    source = _best_format_run(paragraph)
    for run in paragraph.runs:
        run.text = ""
    run = paragraph.runs[0] if paragraph.runs else paragraph.add_run()
    _copy_run_format(source, run)
    run.text = value


def _set_placeholder_run(run: Any, value: str) -> None:
    run.text = value
    run.underline = True


def _clear_runs(runs: list[Any]) -> None:
    for run in runs:
        run.text = ""


def _fill_first_field_slot(paragraph: Any, value: str) -> bool:
    for run in paragraph.runs:
        if _run_is_field_slot(run):
            _set_placeholder_run(run, value)
            return True
    return False


# --------------------------------------------------------------------------- #
# 通用确认值填充：把用户确认的值落到任意"带 label 且仍空"的占位
# （段落下划线 / 表格格），按字段 canonical 匹配——覆盖所有字段，让确认循环收敛。
# --------------------------------------------------------------------------- #
# 智能体回传确认值时常给 key 加这些前缀（如"公司地址"），匹配前先剥掉。
# 注意：法定代表人/委托代理人/项目负责人 这类**有区分意义**的前缀不剥。
_CONFIRM_KEY_PREFIXES = ("公司", "投标人", "投标单位", "本公司", "我公司", "我方", "贵公司")


def _confirm_lookup(fields: dict[str, str]) -> dict[str, str]:
    """把确认值归一成 {field/canonical: value} 查找表，容忍智能体起的前缀/别名。"""
    lookup: dict[str, str] = {}
    for raw_key, value in (fields or {}).items():
        v = str(value).strip()
        if not v:
            continue
        keys = {str(raw_key)}
        stripped = str(raw_key)
        for pre in _CONFIRM_KEY_PREFIXES:
            if stripped.startswith(pre) and len(stripped) > len(pre):
                stripped = stripped[len(pre):]
                break
        keys.add(stripped)
        for k in list(keys):
            canon = _canonical_field_for_label(k)
            if canon:
                keys.add(canon)
        for k in keys:
            lookup.setdefault(k, v)
    return lookup


def _value_for_label(label: str, lookup: dict[str, str]) -> str:
    """空位 label → 确认值（先按原文，再按 canonical）。"""
    label = (label or "").strip()
    if not label:
        return ""
    if label in lookup:
        return lookup[label]
    canon = _canonical_field_for_label(label)
    if canon and canon in lookup:
        return lookup[canon]
    return ""


def _fill_remaining_labeled_slots(doc: Any, fields: dict[str, str]) -> int:
    """把确认值填进任意"带 label 且仍空"的占位（段落下划线 / 表格格）。

    只填仍空的位置（不覆盖已填值），按字段名匹配；段落取"label：____"或"（label）"提示，
    表格取空格左侧最近的非空单元格作 label。这样用户确认的值无论叫什么名字都能真正落位。
    """
    lookup = _confirm_lookup(fields)
    if not lookup:
        return 0
    filled = 0
    # —— 段落 ——
    for paragraph in doc.paragraphs:
        runs = _paragraph_unfilled_slots(paragraph)
        if not runs:
            continue
        text = paragraph.text.strip()
        value = ""
        m = _LABEL_COLON_RE.match(text)
        if m:
            value = _value_for_label(m.group(1).strip(), lookup)
        if not value:
            for pm in _PAREN_HINT_RE.finditer(text):
                value = _value_for_label(pm.group(1).strip(), lookup)
                if value:
                    break
        if value:
            _set_placeholder_run(runs[0], value)
            filled += 1
    # —— 表格 ——
    for table in doc.tables:
        for row in table.rows:
            cells = _unique_row_cells(row)
            for idx, cell in enumerate(cells):
                if not _cell_is_unfilled(cell):
                    continue
                label = ""
                for prev in range(idx - 1, -1, -1):
                    t = _cell_text(cells[prev])
                    if t:
                        label = t
                        break
                value = _value_for_label(label, lookup)
                if value and _fill_cell_value(cell, value, _format_source_from_cell(cell)):
                    filled += 1
    return filled


def _fill_date_runs(paragraph: Any, bid_date: str) -> bool:
    match = re.search(r"(\d{4})年(\d{1,2})月(\d{1,2})日", bid_date)
    if not match:
        return False
    year, month, day = match.groups()
    values = [year, f"{int(month):02d}", f"{int(day):02d}"]
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if len(underlined_runs) < 3:
        return False
    for run, value in zip(underlined_runs[:3], values, strict=False):
        _set_placeholder_run(run, value)
    return True


def _fill_project_number(paragraph: Any, project_no: str) -> bool:
    for run in paragraph.runs:
        if set(run.text) == {"_"}:
            _set_placeholder_run(run, project_no)
            return True
    return False


def _fill_cover_project_and_section(paragraph: Any, project_name: str, bid_section: str) -> bool:
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if not underlined_runs:
        return False
    _set_placeholder_run(underlined_runs[0], project_name)
    if len(underlined_runs) > 1 and bid_section:
        _set_placeholder_run(underlined_runs[1], _section_for_template(bid_section))
    return True


def _section_for_template(bid_section: str) -> str:
    return re.sub(r"标段$", "", bid_section.strip())


def _fill_tenderer_line(paragraph: Any, tenderer: str) -> bool:
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if not underlined_runs:
        return False
    _set_placeholder_run(underlined_runs[0], tenderer)
    _clear_runs(underlined_runs[1:])
    return True


def _fill_bid_letter_main_line(
    paragraph: Any,
    *,
    project_name: str,
    duration: str,
    key_milestone: str,
    quality: str,
) -> bool:
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if len(underlined_runs) < 5:
        return False
    if len(underlined_runs) >= 7:
        project_runs = underlined_runs[:3]
        duration_run = underlined_runs[4]
        milestone_run = underlined_runs[5]
        quality_run = underlined_runs[6]
    else:
        project_runs = underlined_runs[:1]
        duration_run = underlined_runs[-3]
        milestone_run = underlined_runs[-2]
        quality_run = underlined_runs[-1]
    _set_placeholder_run(project_runs[0], project_name)
    _clear_runs(project_runs[1:])
    if duration:
        _set_placeholder_run(duration_run, duration)
    if key_milestone:
        _set_placeholder_run(milestone_run, key_milestone)
    if quality:
        _set_placeholder_run(quality_run, _quality_for_template(quality))
    return True


def _fill_guarantee_line(paragraph: Any, amount_chinese: str, amount_number: str) -> bool:
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if len(underlined_runs) < 2:
        return False
    _set_placeholder_run(underlined_runs[0], _money_chinese_for_template(amount_chinese))
    _set_placeholder_run(underlined_runs[1], amount_number)
    return True


def _fill_price_paragraph(paragraph: Any, price_number: str, price_chinese: str) -> bool:
    text = paragraph.text.strip()
    if not price_number or not any(keyword in text for keyword in ("投标报价", "报价金额", "投标总价", "报价")):
        return False
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if len(underlined_runs) >= 2 and price_chinese:
        _set_placeholder_run(underlined_runs[0], _money_chinese_for_template(price_chinese))
        _set_placeholder_run(underlined_runs[1], price_number)
        return True
    if underlined_runs:
        _set_placeholder_run(underlined_runs[0], price_number)
        return True
    return False


def _fill_price_in_tables(tables: Any, price_number: str, price_chinese: str) -> int:
    count = 0
    for table in tables:
        for row in table.rows:
            for cell in row.cells:
                for paragraph in cell.paragraphs:
                    if _fill_price_paragraph(paragraph, price_number, price_chinese):
                        count += 1
    return count


def _auto_fill_bid_price(doc: Any, fields: dict[str, str]) -> int:
    price_number = _first_field_value(fields, ("投标报价", "投标报价数字", "报价金额", "报价"))
    if not price_number:
        return 0
    price_chinese = _first_field_value(fields, ("投标报价大写", "报价大写")) or money_to_chinese(price_number)
    count = 0
    for paragraph in doc.paragraphs:
        if _fill_price_paragraph(paragraph, price_number, price_chinese):
            count += 1
    count += _fill_price_in_tables(doc.tables, price_number, price_chinese)
    return count


def _fill_manager_line(paragraph: Any, manager: str, manager_license: str) -> bool:
    underlined_runs = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if not underlined_runs:
        return False
    value = f"{manager}（{manager_license}）" if manager_license else manager
    _set_placeholder_run(underlined_runs[0], value)
    _clear_runs(underlined_runs[1:])
    return True


def _quality_for_template(quality: str) -> str:
    value = quality.strip(" 。；;")
    match = re.search(r"达到\s*([^，,。；;]+?)\s*标准$", value)
    if match:
        return match.group(1).strip()
    return re.sub(r"标准$", "", value).strip()


def _money_chinese_for_template(amount_chinese: str) -> str:
    return re.sub(r"元整$", "", amount_chinese.strip())


def _safe_filename(value: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', "", value)
    cleaned = re.sub(r"\s+", "", cleaned)
    return cleaned[:120] or "投标文件"


def _resolve_output_filename(output_filename: str, fields: dict[str, str]) -> str:
    explicit_default = {"", "投标文件-填写稿.docx"}
    if output_filename not in explicit_default:
        return output_filename
    project_name = _field_value(fields, "招标项目名称")
    bid_section = _field_value(fields, "投标标段")
    if project_name:
        return f"{_safe_filename(project_name + bid_section)}.docx"
    return "投标文件.docx"


def apply_all_fills(doc: Any, fields: dict[str, str], plan: Any) -> dict[str, Any]:
    """在 doc 上套用完整填写流程（单一实现，inspect 预演与 create 落盘共用）。

    顺序：fill_plan 主填 → 投标函关键词兜底 → 通用确认值落位 → 提示残留清理。
    抽成一处可避免 inspect_bid_fill_requirements 与 create_bid_docx 两份拷贝长期漂移
    （否则两边判定口径不一致，预演说"还缺"落盘后却已填，反复问用户）。
    """
    from llm_fill import apply_fill_plan  # 延迟导入避免模块环

    apply_result = apply_fill_plan(doc, plan)
    fallback_result = _auto_fill_bid_letter(doc, fields)
    confirmed_filled = _fill_remaining_labeled_slots(doc, fields)
    residue_cleanup_count = _cleanup_known_field_residue(doc, fields)
    return {
        "apply_result": apply_result,
        "fallback_result": fallback_result,
        "confirmed_filled": confirmed_filled,
        "residue_cleanup_count": residue_cleanup_count,
    }


def _cleanup_known_field_residue(doc: Any, fields: dict[str, str]) -> int:
    """清理已知字段写入后的模板提示残留。

    LLM fill_plan 有时会把值写到相邻 run，但留下 `（投标人名称）`
    或把完整日期塞进某个日期 run，造成后置扫描误以为仍未填写。
    这里只处理已经有确定值的常见简单字段，不猜测缺失业务字段。
    """
    count = 0
    company_name = _field_value(fields, "投标人名称")
    bid_date = _field_value(fields, "投标日期")
    tenderer = _field_value(fields, "招标人名称")
    project_label = _project_label(fields)
    manager = _field_value(fields, "项目负责人姓名")
    manager_license = _field_value(fields, "项目负责人注册编号")
    manager_label = f"{manager}（{manager_license}）" if manager and manager_license else manager

    replacements = {
        "（投标人名称）": company_name,
        "（投标人名称 ）": company_name,
        "(投标人名称)": company_name,
        "（招标人名称）": tenderer,
        "(招标人名称)": tenderer,
        "（招标项目名称）": project_label,
        "（项目名称）": project_label,
        "（招标项目名称及标段）": project_label,
        "（项目名称及标段）": project_label,
        "（项目负责人姓名及其建造师注册编号）": manager_label,
    }
    replacements = {key: value for key, value in replacements.items() if value}

    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        if bid_date and text.startswith("日期") and (
            bid_date in text or re.search(r"_+|年\s*月\s*日|年.*月.*日", text)
        ):
            _set_paragraph_text(paragraph, f"日期：{bid_date}")
            count += 1
            continue
        if replacements and _replace_text_in_runs(paragraph, replacements):
            count += 1
    return count


# --------------------------------------------------------------------------- #
# 封面字段填写
# --------------------------------------------------------------------------- #
def _replace_cover_fields(doc: Any, fields: dict[str, str]) -> int:
    count = 0
    project_name = _field_value(fields, "招标项目名称")
    bid_section = _field_value(fields, "投标标段")
    project_no = _field_value(fields, "招标项目编号")
    company_name = _field_value(fields, "投标人名称")
    bid_date = _field_value(fields, "投标日期")
    for paragraph in doc.paragraphs:
        text = paragraph.text
        if project_name and "（项目名称）" in text:
            if _fill_cover_project_and_section(paragraph, project_name, bid_section):
                count += 1
        elif project_no and "招标项目编号" in text and "____" in text:
            if _fill_project_number(paragraph, project_no):
                count += 1
        elif company_name and text.strip().startswith("投标人:"):
            if _fill_first_field_slot(paragraph, company_name):
                count += 1
        elif bid_date and re.search(r"年\s+月\s+日", text):
            if _fill_date_runs(paragraph, bid_date):
                count += 1
    return count


def _fill_common_name_id_line(
    paragraph: Any,
    *,
    name: str,
    id_number: str,
) -> bool:
    if not name and not id_number:
        return False
    text = paragraph.text.strip()
    if "姓名" not in text and "身份证号码" not in text:
        return False
    # 用 _run_is_field_slot 收集（含已填 run）以保持位置稳定：第 0 个空位=姓名、第 1 个=身份证号。
    slots = [run for run in paragraph.runs if _run_is_field_slot(run)]
    if "性别" in text and "身份证号码" in text:
        # 按位置对齐写入：姓名→第 0 个空位，身份证号→第 1 个空位。
        # 缺值就**跳过该空位**（不要像旧实现那样 filter 掉空姓名后 zip 错位，把身份证号挤进姓名位）；
        # 且只填仍为空的占位（_run_is_unfilled_slot），避免覆盖 apply_fill_plan 已填对的值。
        if len(slots) < 2:
            return False
        wrote = False
        for run, value in zip(slots[:2], (name, id_number)):
            if value and _run_is_unfilled_slot(run):
                _set_placeholder_run(run, value)
                wrote = True
        return wrote
    if text.startswith("身份证号码") and id_number:
        return _fill_first_field_slot(paragraph, id_number)
    if text.startswith("姓名") and name:
        return _fill_first_field_slot(paragraph, name)
    return False


def _fill_common_date_line(paragraph: Any, bid_date: str) -> bool:
    if not bid_date:
        return False
    text = paragraph.text.strip()
    if not text.startswith("日期") and not re.fullmatch(r"年\s+月\s+日", text):
        return False
    if _fill_date_runs(paragraph, bid_date):
        return True
    return False


# --------------------------------------------------------------------------- #
# 表格填写
# --------------------------------------------------------------------------- #
def _cell_text(cell: Any) -> str:
    return "\n".join(paragraph.text for paragraph in cell.paragraphs).strip()


def _cell_accepts_value(cell: Any) -> bool:
    text = _cell_text(cell)
    return not text or any(
        keyword in text for keyword in ("____", "＿＿", "待填", "填写", "粘贴")
    ) or any(_paragraph_has_field_slot(paragraph) for paragraph in cell.paragraphs)


def _format_source_from_cell(cell: Any) -> Any | None:
    for paragraph in cell.paragraphs:
        source = _best_format_run(paragraph)
        if source is not None:
            return source
    return None


def _fill_cell_value(cell: Any, value: str, format_source: Any | None = None) -> bool:
    if not value or not _cell_accepts_value(cell):
        return False
    for paragraph in cell.paragraphs:
        if _fill_first_field_slot(paragraph, value):
            return True
    paragraph = cell.paragraphs[0] if cell.paragraphs else cell.add_paragraph()
    for run in paragraph.runs:
        run.text = ""
    run = paragraph.runs[0] if paragraph.runs else paragraph.add_run()
    _copy_run_format(format_source or _best_format_run(paragraph), run)
    run.text = value
    return True


def _field_for_table_label(label: str, fields: dict[str, str], section: str) -> str:
    text = re.sub(r"\s+", "", label)
    if "项目名称" in text or "招标项目名称" in text:
        return _project_label(fields) or _field_value(fields, "招标项目名称")
    if "招标项目编号" in text or "项目编号" in text:
        return _field_value(fields, "招标项目编号")
    if "投标人" in text or "单位名称" in text:
        return _field_value(fields, "投标人名称")
    if "项目负责人" in text and "注册" in text:
        manager = _field_value(fields, "项目负责人姓名")
        license_no = _field_value(fields, "项目负责人注册编号")
        return f"{manager}（{license_no}）" if manager and license_no else manager or license_no
    if "项目负责人" in text and "身份证" in text:
        return _field_value(fields, "项目负责人身份证号")
    if "项目负责人" in text:
        return _field_value(fields, "项目负责人姓名")
    if "法定代表人" in text and "身份证" in text:
        return _field_value(fields, "法定代表人身份证号")
    if "法定代表人" in text:
        return _first_field_value(fields, ("法定代表人姓名", "法定代表人或委托代理人"))
    if "委托代理人" in text and "身份证" in text:
        return _field_value(fields, "委托代理人身份证号")
    if "委托代理人" in text:
        return _first_field_value(fields, ("委托代理人姓名", "法定代表人或委托代理人"))
    if "身份证" in text:
        if section == "legal":
            return _field_value(fields, "法定代表人身份证号")
        if section == "authorization":
            return _field_value(fields, "委托代理人身份证号")
        if section == "manager":
            return _field_value(fields, "项目负责人身份证号")
    if "手机" in text or "联系电话" in text or "联系方式" in text:
        return _field_value(fields, "手机号码")
    if text.startswith("地址") or "联系地址" in text:
        return _field_value(fields, "地址")
    if "传真" in text:
        return _field_value(fields, "传真")
    if "邮政编码" in text or "邮编" in text:
        return _field_value(fields, "邮政编码")
    if "报价" in text or "投标总价" in text:
        return _first_field_value(fields, ("投标报价", "投标报价数字", "报价金额", "报价"))
    if "日期" in text:
        return _field_value(fields, "投标日期")
    return ""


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


def _fill_first_empty_cell_after_label(cells: list[Any], label_keywords: tuple[str, ...], value: str) -> bool:
    if not value:
        return False
    for index, cell in enumerate(cells):
        text = _cell_text(cell)
        if not any(keyword in text for keyword in label_keywords):
            continue
        for target in cells[index + 1 :]:
            if _cell_accepts_value(target):
                return _fill_cell_value(target, value, _format_source_from_cell(cell))
    return False


def _auto_fill_known_bid_tables(doc: Any, fields: dict[str, str]) -> int:
    count = 0
    address = _field_value(fields, "地址")
    postal_code = _field_value(fields, "邮政编码")
    phone = _field_value(fields, "手机号码")
    fax = _field_value(fields, "传真")
    legal_name = _first_field_value(fields, ("法定代表人姓名", "法定代表人"))
    founded = _field_value(fields, "成立日期")
    qualification = _field_value(fields, "资质类别及等级")
    license_no = _first_field_value(fields, ("统一社会信用代码", "营业执照号"))
    registered_capital = _field_value(fields, "注册资本")
    bank = _field_value(fields, "开户银行")
    account = _first_field_value(fields, ("账户号码", "银行账号", "账号"))
    manager = _field_value(fields, "项目负责人姓名")
    manager_id = _field_value(fields, "项目负责人身份证号")
    manager_license = _field_value(fields, "项目负责人注册编号")
    manager_phone = _field_value(fields, "项目负责人手机号码") or phone
    manager_cert_period = _first_field_value(fields, ("项目负责人注册证书有效期", "建造师注册证书有效期", "有效期"))
    manager_safety = _first_field_value(fields, ("安全生产考核合格证书", "项目负责人安全证书编号"))

    for table in doc.tables:
        table_text = "\n".join(_cell_text(cell) for row in table.rows for cell in _unique_row_cells(row))
        if "投标人基本情况表" in table_text or "注册地址" in table_text and "营业执照号" in table_text:
            for row in table.rows:
                cells = _unique_row_cells(row)
                row_text = "|".join(_cell_text(cell) for cell in cells)
                if "注册地址" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("注册地址",), address))
                    count += int(_fill_first_empty_cell_after_label(cells, ("邮政编码",), postal_code))
                elif "联系人" in row_text and "电" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("联系人",), _first_field_value(fields, ("委托代理人姓名", "法定代表人姓名"))))
                    count += int(_fill_first_empty_cell_after_label(cells, ("电",), phone))
                elif "传" in row_text and "网址" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("传",), fax))
                elif "组织结构" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("组织结构",), "有限责任公司"))
                elif "法定代表人" in row_text and "姓名" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("姓名",), legal_name))
                    count += int(_fill_first_empty_cell_after_label(cells, ("电话",), phone))
                elif "成立时间" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("成立时间",), founded))
                elif "企业资质等级" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("企业资质等级",), qualification))
                    count += int(_fill_first_empty_cell_after_label(cells, ("项目负责人",), manager))
                elif "营业执照号" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("营业执照号",), license_no))
                elif "注册资金" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("注册资金",), registered_capital))
                elif "开户银行" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("开户银行",), bank))
                elif "账" in row_text and "号" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("账",), account))
                elif "是否存在" in row_text:
                    count += int(_fill_first_empty_cell_after_label(cells, ("是否存在",), "不存在招标文件第2章投标须知第4.3款规定的任何一种情形（第10项除外）。"))
        if "建造师注册编号" in table_text or "注册建造师执业资格等级" in table_text:
            # 项目负责人简要情况表：label 列顺序在不同模板里会变（如 姓名｜性别｜身份证号码 vs
            # 姓名｜身份证号码｜性别 vs 姓名｜身份证号码｜职务），所以一律用 label-driven 查找，
            # 不再做 cells[1] / cells[3] 这种位置硬编码（之前的 bug：性别栏被写成身份证号）。
            for row in table.rows:
                cells = _unique_row_cells(row)
                count += int(_fill_first_empty_cell_after_label(cells, ("姓名", "姓 名"), manager))
                count += int(_fill_first_empty_cell_after_label(cells, ("身份证号码", "身份证号", "身份证"), manager_id))
                count += int(_fill_first_empty_cell_after_label(cells, ("注册建造师执业资格等级", "执业资格等级"), "贰级"))
                count += int(_fill_first_empty_cell_after_label(cells, ("建造师专业", "专业"), _field_value(fields, "建造师专业")))
                count += int(_fill_first_empty_cell_after_label(cells, ("建造师注册编号", "注册编号"), manager_license))
                count += int(_fill_first_empty_cell_after_label(cells, ("安全生产考核合格证书", "安全考核证书", "B证"), manager_safety))
                count += int(_fill_first_empty_cell_after_label(cells, ("建造师注册证书使用有效期", "有效期"), manager_cert_period))
                count += int(_fill_first_empty_cell_after_label(cells, ("手机号码", "手机", "联系电话"), manager_phone))
    return count


def _auto_fill_table_fields(doc: Any, fields: dict[str, str]) -> int:
    count = 0
    section = ""
    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        if "法定代表人资格证明书" in text:
            section = "legal"
        elif "授权委托书" in text:
            section = "authorization"
        elif "项目负责人" in text and ("承诺函" in text or "简要情况" in text):
            section = "manager"

    for table in doc.tables:
        for row in table.rows:
            cells = row.cells
            for index, cell in enumerate(cells):
                value = _field_for_table_label(_cell_text(cell), fields, section)
                if not value:
                    continue
                target = cells[index + 1] if index + 1 < len(cells) else cell
                if target is cell:
                    if any(_fill_first_field_slot(paragraph, value) for paragraph in cell.paragraphs):
                        count += 1
                elif _fill_cell_value(target, value, _format_source_from_cell(cell)):
                    count += 1
    return count


# --------------------------------------------------------------------------- #
# 通用字段（封面 + 法人 / 授权 / 项目负责人段落）
# --------------------------------------------------------------------------- #
def _auto_fill_common_template_fields(doc: Any, fields: dict[str, str]) -> int:
    count = 0
    project_label = _project_label(fields)
    company_name = _field_value(fields, "投标人名称")
    bid_date = _field_value(fields, "投标日期")
    legal_name = _first_field_value(fields, ("法定代表人姓名", "法定代表人或委托代理人"))
    legal_id = _field_value(fields, "法定代表人身份证号")
    agent_name = _first_field_value(fields, ("委托代理人姓名", "法定代表人或委托代理人"))
    agent_id = _field_value(fields, "委托代理人身份证号")
    mobile = _field_value(fields, "手机号码")
    address = _field_value(fields, "地址")
    fax = _field_value(fields, "传真")
    postal_code = _field_value(fields, "邮政编码")
    manager = _field_value(fields, "项目负责人姓名")
    manager_id = _field_value(fields, "项目负责人身份证号")
    manager_license = _field_value(fields, "项目负责人注册编号")

    count += _auto_fill_table_fields(doc, fields)
    count += _auto_fill_known_bid_tables(doc, fields)

    section = ""
    replacements = {
        "（招标项目名称及标段）": project_label,
        "（项目名称及标段）": project_label,
    }
    for paragraph in doc.paragraphs:
        text = paragraph.text.strip()
        if not text:
            continue
        if "法定代表人资格证明书" in text:
            section = "legal"
        elif "授权委托书" in text:
            section = "authorization"
        elif "项目负责人" in text and ("承诺函" in text or "简要情况" in text):
            section = "manager"
        elif text.startswith("一、投标函"):
            section = "bid_letter"

        if project_label and _paragraph_has_field_slot(paragraph) and _replace_text_in_runs(paragraph, replacements):
            count += 1
            text = paragraph.text.strip()
        if project_label and text.startswith("项目名称：") and _fill_first_field_slot(paragraph, project_label):
            count += 1
        elif company_name and (text.startswith("投标人：") or text.startswith("投标人:")):
            if _fill_first_field_slot(paragraph, company_name):
                count += 1
        elif _fill_common_date_line(paragraph, bid_date):
            count += 1
        elif section == "legal" and _fill_common_name_id_line(paragraph, name=legal_name, id_number=legal_id):
            count += 1
        elif section == "authorization" and _fill_common_name_id_line(paragraph, name=agent_name, id_number=agent_id):
            count += 1
        elif section == "manager" and _fill_common_name_id_line(paragraph, name=manager, id_number=manager_id):
            count += 1
        elif "项目负责人姓名及其建造师注册编号" in text and manager:
            if _fill_manager_line(paragraph, manager, manager_license):
                count += 1
        elif mobile and text.startswith("法定代表人或其委托代理人手机号码："):
            if _fill_first_field_slot(paragraph, mobile):
                count += 1
        elif address and text.startswith("地址："):
            if _fill_first_field_slot(paragraph, address):
                count += 1
        elif fax and text.startswith("传真："):
            if _fill_first_field_slot(paragraph, fax):
                count += 1
        elif postal_code and text.startswith("邮政编码："):
            if _fill_first_field_slot(paragraph, postal_code):
                count += 1
    return count


# --------------------------------------------------------------------------- #
# 投标函主流程
# --------------------------------------------------------------------------- #
def _find_bid_letter_range(doc: Any) -> tuple[int, int] | None:
    paragraphs = doc.paragraphs
    for index, paragraph in enumerate(paragraphs):
        if paragraph.text.strip() != "一、投标函":
            continue
        next_non_empty = [
            item.text.strip()
            for item in paragraphs[index + 1 : index + 4]
            if item.text.strip()
        ]
        following = "\n".join(next_non_empty)
        if not next_non_empty or ("招标人名称" not in following and "我方已仔细研究" not in following):
            continue
        for end in range(index + 1, len(paragraphs)):
            if paragraphs[end].text.strip().startswith("二、投标函附录"):
                return index, end
        return index, len(paragraphs)
    return None


def _auto_fill_bid_letter(doc: Any, fields: dict[str, str]) -> dict[str, Any]:
    filled = 0
    missing: list[str] = []
    filled += _replace_cover_fields(doc, fields)
    filled += _auto_fill_common_template_fields(doc, fields)
    filled += _auto_fill_bid_price(doc, fields)
    bid_range = _find_bid_letter_range(doc)
    if bid_range is None:
        return {
            "filled_count": filled,
            "missing_fields": ["投标函章节"],
            "filled_fields": [key for key, value in fields.items() if value],
        }

    start, end = bid_range
    paragraphs = doc.paragraphs[start:end]
    tenderer = _field_value(fields, "招标人名称")
    project_name = _field_value(fields, "招标项目名称")
    duration = _field_value(fields, "工期日历天")
    key_milestone = _field_value(fields, "关键节点工期")
    quality = _field_value(fields, "质量标准")
    guarantee_number = _field_value(fields, "投标保证金数字")
    guarantee_chinese = _field_value(fields, "投标保证金大写")
    manager = _field_value(fields, "项目负责人姓名")
    manager_license = _field_value(fields, "项目负责人注册编号")
    company_name = _field_value(fields, "投标人名称")
    agent_name = _field_value(fields, "法定代表人或委托代理人")
    mobile = _field_value(fields, "手机号码")
    address = _field_value(fields, "地址")
    fax = _field_value(fields, "传真")
    postal_code = _field_value(fields, "邮政编码")
    bid_date = _field_value(fields, "投标日期")

    required_values = {
        "招标人名称": tenderer,
        "招标项目名称": project_name,
        "投标标段": _field_value(fields, "投标标段"),
        "工期日历天": duration,
        "质量标准": quality,
        "投标保证金": guarantee_number,
        "项目负责人姓名": manager,
        "投标人名称": company_name,
        "投标日期": bid_date,
    }
    missing.extend(key for key, value in required_values.items() if not value)

    for paragraph in paragraphs:
        text = paragraph.text.strip()
        if tenderer and "（招标人名称）" in text:
            if _fill_tenderer_line(paragraph, tenderer):
                filled += 1
        elif "我方已仔细研究了" in text and project_name:
            if not _fill_bid_letter_main_line(
                paragraph,
                project_name=project_name,
                duration=duration,
                key_milestone=key_milestone,
                quality=quality,
            ):
                continue
            filled += 1
        elif "随同本投标函提交投标保证金" in text and guarantee_number:
            if _fill_guarantee_line(paragraph, guarantee_chinese, guarantee_number):
                filled += 1
        elif "将派出" in text and "项目负责人" in text and manager:
            if _fill_manager_line(paragraph, manager, manager_license):
                filled += 1
            if not manager_license:
                missing.append("项目负责人注册编号")
        elif company_name and text.startswith("投标人："):
            if _fill_first_field_slot(paragraph, company_name):
                filled += 1
        elif agent_name and text.startswith("法定代表人或其委托代理人："):
            if _fill_first_field_slot(paragraph, agent_name):
                filled += 1
        elif mobile and text.startswith("法定代表人或其委托代理人手机号码："):
            if _fill_first_field_slot(paragraph, mobile):
                filled += 1
        elif address and text.startswith("地址："):
            if _fill_first_field_slot(paragraph, address):
                filled += 1
        elif fax and text.startswith("传真："):
            if _fill_first_field_slot(paragraph, fax):
                filled += 1
        elif postal_code and text.startswith("邮政编码："):
            if _fill_first_field_slot(paragraph, postal_code):
                filled += 1
        elif bid_date and re.fullmatch(r"年\s+月\s+日", text):
            if _fill_date_runs(paragraph, bid_date):
                filled += 1

    return {
        "filled_count": filled,
        "missing_fields": sorted(set(missing)),
        "filled_fields": [key for key, value in fields.items() if value],
    }
