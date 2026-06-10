"""字段抽取与汇总。

负责把多种来源的字段（招标文件、参考 Word、图片识别 Markdown、用户手动输入）
归一化、合并为可填写 docx 模板的统一字段字典。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from image_insights import load_image_insights
from paths_io import _skill_workspace

KNOWN_COMPANY_NAME_PATTERN = re.compile(r"[一-龥]{2,}(?:公司|集团|企业|中心|事务所)")

FIELD_ALIASES = {
    "project_name": "招标项目名称",
    "bid_project_name": "招标项目名称",
    "project_no": "招标项目编号",
    "project_number": "招标项目编号",
    "bid_sections": "投标标段",
    "bid_section": "投标标段",
    "section": "投标标段",
    "bid_date": "投标日期",
    "date": "投标日期",
    "bid_amount": "投标报价",
    "price": "投标报价",
    "bid_price": "投标报价",
    "bid_deposit": "投标保证金大写",
    "bid_deposit_amount": "投标保证金数字",
    "project_manager": "项目负责人姓名",
    "manager": "项目负责人姓名",
    "project_manager_name": "项目负责人姓名",
    "project_manager_license": "项目负责人注册编号",
    "project_manager_registration": "项目负责人注册编号",
    "manager_registration": "项目负责人注册编号",
    "manager_license": "项目负责人注册编号",
    "project_manager_id": "项目负责人身份证号",
    "legal_representative": "法定代表人姓名",
    "legal_representative_name": "法定代表人姓名",
    "legal_id": "法定代表人身份证号",
    "legal_representative_id": "法定代表人身份证号",
    "agent": "委托代理人姓名",
    "agent_name": "委托代理人姓名",
    "agent_id": "委托代理人身份证号",
    "contact_person": "委托代理人姓名",
    "contact_name": "委托代理人姓名",
    "contact_phone": "手机号码",
    "phone": "手机号码",
    "mobile": "手机号码",
    "bidder_name": "投标人名称",
    "company_name": "投标人名称",
    "company_address": "地址",
    "fax_number": "传真",
    "duration": "工期日历天",
    "quality_standard": "质量标准",
}

_PLACEHOLDER_FIELD_VALUES = frozenset({
    "待确认",
    "不确定",
    "未识别",
    "无",
    "空",
    "暂无",
    "未提供",
    "待补充",
    "待提供",
    "需确认",
    "/",
    "<值或空>",
    "<空>",
})


# --------------------------------------------------------------------------- #
# 输入参数归一化
# --------------------------------------------------------------------------- #
def _coerce_json_arg(value: Any) -> Any:
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text[0] in "[{":
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                return value
    return value


def _coerce_str_list(value: Any) -> list[str]:
    value = _coerce_json_arg(value)
    if value is None:
        return []
    if isinstance(value, (list, tuple, set)):
        return [str(item) for item in value if str(item).strip()]
    if isinstance(value, str):
        parts = [line.strip() for line in re.split(r"[\n\r]+", value) if line.strip()]
        if len(parts) > 1:
            return parts
        return [value.strip()] if value.strip() else []
    return [str(value)] if str(value).strip() else []


def _coerce_str_dict(value: Any) -> dict[str, str]:
    value = _coerce_json_arg(value)
    if value is None:
        return {}
    if not isinstance(value, dict):
        return {}
    return {str(key): str(item) for key, item in value.items() if _is_meaningful_field_value(item)}


def _is_meaningful_field_value(value: Any) -> bool:
    text = str(value).strip()
    if not text:
        return False
    compact = re.sub(r"\s+", "", text)
    bare = re.sub(r"^[（(]+|[）)]+$", "", compact)
    return bare not in _PLACEHOLDER_FIELD_VALUES


def _normalize_field_keys(fields: dict[str, str]) -> dict[str, str]:
    normalized: dict[str, str] = {}
    for key, value in fields.items():
        if not _is_meaningful_field_value(value):
            continue
        normalized[key] = value
        alias = FIELD_ALIASES.get(key)
        if alias and not normalized.get(alias):
            normalized[alias] = value
    if normalized.get("法定代表人姓名") and not normalized.get("法定代表人或委托代理人"):
        normalized["法定代表人或委托代理人"] = normalized["法定代表人姓名"]
    if normalized.get("委托代理人姓名"):
        normalized["法定代表人或委托代理人"] = normalized["委托代理人姓名"]
    return normalized


# --------------------------------------------------------------------------- #
# 基础正则工具
# --------------------------------------------------------------------------- #


def _compact_value(value: str) -> str:
    return re.sub(r"\s+", "", value).strip(" ：:|，,。；;")


# --------------------------------------------------------------------------- #
# 公司名字段抽取（兜底，仅基于图片文件名）
# --------------------------------------------------------------------------- #
def _extract_tender_fields(_tender_file: Path | None) -> dict[str, str]:
    """已废弃：招标文件字段抽取统一由 fill_plan 子智能体处理。

    保留空 stub 仅为兼容 _collect_field_sources 的 4 来源结构；
    实际值（招标项目名称/编号/招标人名称等）由 LLM 在填写时从招标文件原文匹配。
    """
    return {}


def _extract_company_fields(images: list[Path]) -> dict[str, str]:
    combined = " ".join(image.stem for image in images)
    company_name = ""
    for match in KNOWN_COMPANY_NAME_PATTERN.finditer(combined):
        value = match.group(0)
        if len(value) > len(company_name):
            company_name = value
    return {
        "投标人名称": company_name,
    }


# --------------------------------------------------------------------------- #
# 参考 Word 字段抽取
# --------------------------------------------------------------------------- #
def _collect_reference_docx(session_dir: Path, tender_file: Path | None) -> list[Path]:
    upload_dir = session_dir / "上传文件"
    roots = [upload_dir] if upload_dir.is_dir() else [session_dir]
    result: list[Path] = []
    seen: set[Path] = set()
    excluded = {tender_file.resolve()} if tender_file and tender_file.exists() else set()
    for root in roots:
        for path in sorted(root.rglob("*.docx")):
            resolved = path.resolve()
            name = path.name
            if resolved in seen or resolved in excluded:
                continue
            if "招标文件" in name:
                continue
            if "投标文件" not in str(path) and "资格文件" not in name and "商务文件" not in name:
                continue
            result.append(resolved)
            seen.add(resolved)
    return result[:12]


def _extract_image_insight_fields(session_dir: Path) -> dict[str, str]:
    workspace = _skill_workspace(session_dir)
    loaded = load_image_insights(workspace)
    return {str(key): str(value) for key, value in loaded.get("fields", {}).items() if str(value).strip()}


# --------------------------------------------------------------------------- #
# 顶层字段汇总
#
# 填值主路径是 fill_plan（prepare_template_fill_plan + 子智能体看原文输出 fill_plan.json，
# 由 create_bid_docx 按 slot_id 寻址写入）。本模块 _build_bid_fields 只产出一个轻量
# fields dict，供 create_bid_docx / inspect_bid_fill_requirements 两处使用：
#   1. fill_plan 之后的兜底填充 _auto_fill_bid_letter（只填仍空的 slot，含用户确认的 manual 值）
#   2. 输出文件命名 _resolve_output_filename
# fields 来源：招标文件（已废弃空 stub）/ 图片识别 / 公司名兜底 / 用户 manual。
# 多源对同一字段给出不同值时，关键字段（CONFLICT_PROMPT_FIELDS）留空交给填后扫描兜底询问，
# 不在兜底里瞎猜；非关键字段静默取最长值。
# --------------------------------------------------------------------------- #

# 关键字段：多源值不一致时留空（不在兜底填充里瞎猜），交给填后扫描统一询问用户。
# 非关键字段（注册资本/资质类别/职称/最高学历 等）冲突时静默取最长值。
CONFLICT_PROMPT_FIELDS = frozenset({
    "投标人名称",
    "项目负责人姓名",
    "项目负责人身份证号",
    "项目负责人注册编号",
    "项目负责人手机号码",
    "法定代表人姓名",
    "法定代表人身份证号",
    "委托代理人姓名",
    "委托代理人身份证号",
    "招标项目名称",
    "招标项目编号",
    "投标标段",
    "投标日期",
    "招标人名称",
    "手机号码",
    "地址",
    "邮政编码",
    "传真",
    "统一社会信用代码",
    "建筑业企业资质证书编号",
    "安全生产许可证编号",
    "工期日历天",
    "质量标准",
    "投标保证金数字",
    "投标报价",
})


def _collect_field_sources(
    *,
    session_dir: Path,
    tender_file: Path | None,
    images: list[Path],
    manual_fields: dict[str, str],
) -> dict[str, dict[str, str]]:
    """聚合每个字段在各来源的值。

    返回 { field_name: { source_name: value } }。
    来源：招标文件正则 / 图片识别 / 公司名兜底 / 用户已确认（manual）。
    参考 Word 的内容已经在 fill_plan 子智能体里直接消化，不再走 fields dict。
    """
    sources_by_name: dict[str, dict[str, str]] = {
        "tender": _extract_tender_fields(tender_file),
        "image_insights": _extract_image_insight_fields(session_dir),
        "company": _extract_company_fields(images),
        "manual": _normalize_field_keys({str(k): str(v) for k, v in manual_fields.items() if str(v).strip()}),
    }

    sources_per_field: dict[str, dict[str, str]] = {}
    for src_name, src_fields in sources_by_name.items():
        for key, value in src_fields.items():
            if not _is_meaningful_field_value(value):
                continue
            sources_per_field.setdefault(str(key), {})[src_name] = str(value)
    return sources_per_field


def _build_bid_fields(
    *,
    session_dir: Path,
    tender_file: Path | None,
    images: list[Path],
    manual_fields: dict[str, str],
) -> dict[str, str]:
    """合并各来源字段为轻量 fields dict，供 fill_plan 之后的兜底填充 + 输出文件命名。

    合并规则：
    - manual_fields（用户确认）永远赢
    - 其他来源 compact 一致时：取最长那个值
    - 其他来源 compact 不一致时：关键字段（CONFLICT_PROMPT_FIELDS）留空，不在兜底里瞎猜，
      交给 create_bid_docx 落盘后扫描统一询问用户；非关键字段静默取最长值
    """
    sources_per_field = _collect_field_sources(
        session_dir=session_dir,
        tender_file=tender_file,
        images=images,
        manual_fields=manual_fields,
    )

    fields: dict[str, str] = {}
    for field, sources in sources_per_field.items():
        if "manual" in sources:
            fields[field] = sources["manual"]
            continue
        groups: dict[str, list[tuple[str, str]]] = {}
        for src, value in sources.items():
            groups.setdefault(_compact_value(value), []).append((src, value))
        if len(groups) == 1:
            _, best_val = max(next(iter(groups.values())), key=lambda item: len(item[1]))
            fields[field] = best_val
            continue
        # 多源不一致：关键字段留空交给填后扫描询问，非关键字段静默取最长
        if field not in CONFLICT_PROMPT_FIELDS:
            best_group = max(groups.values(), key=lambda items: (len(items), max(len(v) for _, v in items)))
            _, best_val = max(best_group, key=lambda item: len(item[1]))
            fields[field] = best_val

    if fields.get("关键节点工期") in {"如果有", "/"}:
        fields["关键节点工期"] = "无"
    return fields


# --------------------------------------------------------------------------- #
# 字段读取小工具（被 template_fill 使用）
# --------------------------------------------------------------------------- #
def _field_value(fields: dict[str, str], key: str) -> str:
    value = fields.get(key, "")
    return value.strip() if isinstance(value, str) else str(value).strip()


def _first_field_value(fields: dict[str, str], keys: tuple[str, ...]) -> str:
    for key in keys:
        value = _field_value(fields, key)
        if value:
            return value
    return ""


def _project_label(fields: dict[str, str]) -> str:
    project_name = _field_value(fields, "招标项目名称")
    bid_section = _field_value(fields, "投标标段")
    return f"{project_name}{bid_section}" if project_name else bid_section


# --------------------------------------------------------------------------- #
# 金额数字转中文大写（公开函数，供 template_fill 使用）
# --------------------------------------------------------------------------- #
def money_to_chinese(value: str | int | float) -> str:
    """将金额数字转换为中文大写格式，如 123456.78 → 壹拾贰万叁仟肆佰伍拾陆元柒角捌分。"""
    _DIGITS = "零壹贰叁肆伍陆柒捌玖"
    _SECTION_UNITS = ["", "拾", "佰", "仟"]
    _BIG_UNITS = {1: "万", 2: "亿", 3: "兆"}

    s = str(value).strip().replace(",", "").replace("，", "")
    if not s:
        return ""
    try:
        num = float(s)
    except (ValueError, TypeError):
        return ""
    if num < 0:
        return "负" + money_to_chinese(-num)

    integer_part = int(num)
    # 保留两位小数
    decimal_str = f"{num - integer_part:.2f}"[2:]  # "78"
    jiao = int(decimal_str[0]) if len(decimal_str) > 0 else 0
    fen = int(decimal_str[1]) if len(decimal_str) > 1 else 0

    # 整数部分转大写
    int_str = str(integer_part)
    if int_str == "0":
        result = "零元"
    else:
        parts: list[str] = []
        # 按4位分组，从右到左
        reversed_str = int_str[::-1]
        groups = [reversed_str[i:i+4][::-1] for i in range(0, len(reversed_str), 4)]
        zero_between = False
        for gi, group in enumerate(groups):
            group_val = int(group)
            if group_val == 0:
                zero_between = True
                continue
            section = ""
            g_len = len(group)
            inner_zero = False
            for idx, ch in enumerate(group):
                d = int(ch)
                unit_idx = g_len - 1 - idx
                if d == 0:
                    inner_zero = bool(section)
                    continue
                if inner_zero:
                    section += "零"
                    inner_zero = False
                section += _DIGITS[d] + _SECTION_UNITS[unit_idx]
            if zero_between and parts:
                parts.append("零")
            zero_between = False
            parts.append(section + _BIG_UNITS.get(gi, ""))
        parts.reverse()
        result = "".join(parts) + "元"

    # 小数部分
    if jiao == 0 and fen == 0:
        result += "整"
    else:
        if jiao == 0:
            if integer_part > 0:
                result += "零"
        else:
            result += _DIGITS[jiao] + "角"
        if fen > 0:
            result += _DIGITS[fen] + "分"

    return result
