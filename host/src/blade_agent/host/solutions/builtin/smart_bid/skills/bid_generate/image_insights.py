from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from paths_io import completion_flag_payload, completion_switch_prompt

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"}
IMAGE_INSIGHTS_DIRNAME = "图片识别"
IMAGE_INSIGHTS_MANIFEST = "图片识别任务.json"
IMAGE_INSIGHTS_SUMMARY = "图片识别汇总.md"
FIELD_NAMES = (
    "投标人名称",
    "统一社会信用代码",
    "营业期限",
    "注册地址",
    "地址",
    "法定代表人姓名",
    "法定代表人身份证号",
    "委托代理人姓名",
    "委托代理人身份证号",
    "项目负责人姓名",
    "项目负责人身份证号",
    "项目负责人注册编号",
    "项目负责人注册证书有效期",
    "建造师专业",
    "项目负责人安全证书编号",
    "安全生产考核合格证书",
    "证书编号",
    "资质证书编号",
    "安全生产许可证编号",
    "开户银行",
    "银行账号",
    "手机号码",
)
ALIASES = {
    "公司名称": "投标人名称",
    "单位名称": "投标人名称",
    "法人姓名": "法定代表人姓名",
    "法人身份证号": "法定代表人身份证号",
    "注册编号": "项目负责人注册编号",
    "建造师注册编号": "项目负责人注册编号",
    "注册专业": "建造师专业",
    "证书持有人": "姓名",
    "持证人": "姓名",
    "持有人": "姓名",
}
PROJECT_MANAGER_KEYWORDS = (
    "建造师",
    "注册建造师",
    "二级建造",
    "一级建造",
    "拟派出项目负责人",
    "项目负责人承诺",
    "项目负责人简要情况",
    "拟派项目负责人",
)
SAFETY_B_CERT_KEYWORDS = ("安全员", "B证", "B 证", "安全生产考核")
ID_CARD_KEYWORDS = ("身份证",)
PLACEHOLDER_TOKENS = frozenset({
    "",
    "/",
    "无",
    "空",
    "未识别",
    "不确定",
    "暂无",
    "未提供",
    "待确认",
    "待补充",
    "待提供",
    "需确认",
    "<值或空>",
    "<空>",
})


def insights_dir(workspace: Path) -> Path:
    return workspace / IMAGE_INSIGHTS_DIRNAME


# --------------------------------------------------------------------------- #
# 仅文件名模式（lite mode）：不 fork 子智能体，只按文件名归类
# --------------------------------------------------------------------------- #
# 关键词 → (材料类型, 所属部分) 映射，按优先级匹配（更具体的写前面）
_FILENAME_MATERIAL_RULES: tuple[tuple[tuple[str, ...], str, str], ...] = (
    # 项目负责人材料
    (("安全员", "B证", "B 证", "安全生产考核"), "安全员证（B证）", "资格文件其他资料"),
    (("建造师注册", "建造师证", "二级建造", "一级建造", "执业资格证"), "建造师证", "资格文件其他资料"),
    (("项目负责人", "拟派项目负责人"), "项目负责人材料", "资格文件其他资料"),
    # 八大员
    (("质量员",), "质量员证书", "资格文件其他资料"),
    (("施工员",), "施工员证书", "资格文件其他资料"),
    (("材料员",), "材料员证书", "资格文件其他资料"),
    (("机械员",), "机械员证书", "资格文件其他资料"),
    (("劳务员",), "劳务员证书", "资格文件其他资料"),
    (("资料员",), "资料员证书", "资格文件其他资料"),
    (("标准员",), "标准员证书", "资格文件其他资料"),
    # 法人 / 授权
    (("法人身份证", "法定代表人身份证"), "法定代表人身份证", "资格文件其他资料"),
    (("委托代理人身份证", "授权代理人身份证", "代理人身份证"), "委托代理人身份证", "资格文件其他资料"),
    (("法人", "法定代表人"), "法定代表人材料", "资格文件其他资料"),
    # 公司资质（"资质" 单词放后面，避免抢"建筑业企业资质证书"）
    (("营业执照",), "营业执照", "资格文件其他资料"),
    (("建筑业企业资质", "建筑业资质", "资质证书", "二级及劳务资质", "施工总承包资质", "专业承包资质"), "资质证书", "资格文件其他资料"),
    (("地基基础", "输变电", "装修装饰", "施工劳务"), "资质证书", "资格文件其他资料"),
    (("安全生产许可证", "安全许可证"), "安全生产许可证", "资格文件其他资料"),
    (("承装", "承修", "承试", "电力设施许可证"), "承装修试电力设施许可证", "资格文件其他资料"),
    (("资质",), "资质证书", "资格文件其他资料"),
    # 账户 / 财务
    (("基本户", "基本存款账户", "基本账户", "开户许可证", "开户信息", "开户行"), "开户信息", "资格文件其他资料"),
    (("社保",), "社保证明", "资格文件其他资料"),
    (("纳税", "完税"), "纳税证明", "资格文件其他资料"),
    (("银行流水",), "银行流水", "资格文件其他资料"),
    # 业绩 / 经验
    (("中标通知", "业绩证明", "类似项目"), "业绩证明", "资格文件其他资料"),
    # 职称 / 学历
    (("中级工程师", "高级工程师", "助理工程师", "工程师证", "中工", "高工"), "职称证书", "资格文件其他资料"),
    (("毕业证", "学历证"), "学历证书", "资格文件其他资料"),
    (("职称",), "职称证书", "资格文件其他资料"),
    # 商务相关
    (("投标函", "报价单", "工程量清单", "合同", "商务"), "商务材料", "商务文件其他资料"),
    # 一般身份证（无业务上下文）
    (("身份证",), "身份证", "资格文件其他资料"),
    # 证书通称
    (("许可证",), "其他许可证", "资格文件其他资料"),
    (("证书",), "其他证书", "资格文件其他资料"),
)


def classify_image_by_filename(path: Path) -> dict[str, Any]:
    """按文件名关键词归类图片，输出与子智能体识图相同结构的 record。"""
    name = path.name
    haystack = f"{name} {path.stem}".replace("（", "(").replace("）", ")")
    material_type = "其他"
    section = "不确定"
    for keywords, mt, sec in _FILENAME_MATERIAL_RULES:
        for kw in keywords:
            if kw in haystack:
                material_type = mt
                section = sec
                break
        if material_type != "其他":
            break
    # 业务标志位（与 sub-agent 路径对齐，供 _augment_*_fields 使用，虽然 lite 模式下 fields 为空）
    is_pm = any(kw in haystack for kw in ("建造师", "项目负责人", "B证", "安全员", "拟派"))
    is_legal = any(kw in haystack for kw in ("法人", "法定代表人"))
    is_safety_b = any(kw in haystack for kw in ("B证", "B 证", "安全员", "安全生产考核"))
    is_id_card = "身份证" in haystack
    # title 从 stem 直接取，去掉常见后缀编号
    title = re.sub(r"[-_\s]*\d+$", "", path.stem).strip() or material_type
    return {
        "title": title,
        "文件路径": str(path),
        "文件名": name,
        "材料类型": material_type,
        "所属部分": section,
        "建议附件标题": title,
        "识别可信度": "中" if material_type != "其他" else "低",
        "摘要": f"按文件名识别：{material_type}",
        "fields": {},
        "is_project_manager_material": is_pm,
        "is_legal_rep_material": is_legal,
        "is_safety_b_cert_material": is_safety_b,
        "is_id_card_material": is_id_card,
        "keys": sorted(image_identity(path)),
        "source_md": "",
    }


def write_lite_mode_markdown(workspace: Path, images: list[Path]) -> Path:
    """直接把 filename 分类结果写成 markdown（与子智能体输出格式兼容），不 fork。"""
    out_dir = insights_dir(workspace)
    out_dir.mkdir(parents=True, exist_ok=True)
    lines = ["# 图片识别结果 - 仅文件名模式", ""]
    for index, img in enumerate(images, start=1):
        rec = classify_image_by_filename(img)
        lines.extend(
            [
                f"## 图片 {index}",
                f"- 文件路径: {rec['文件路径']}",
                f"- 文件名: {rec['文件名']}",
                f"- 材料类型: {rec['材料类型']}",
                f"- 所属部分: {rec['所属部分']}",
                f"- 建议附件标题: {rec['建议附件标题']}",
                f"- 识别可信度: {rec['识别可信度']}",
                f"- 摘要: {rec['摘要']}",
                "- 识别字段:",  # 留空，与子智能体 schema 对齐
                "- 待确认: 无（仅按文件名分类，未读图片内容）",
                "",
            ]
        )
    out_file = out_dir / "图片识别-按文件名.md"
    out_file.write_text("\n".join(lines), encoding="utf-8")
    return out_file


def normalize_path_key(value: str) -> str:
    return re.sub(r"[\\/]+", "/", value.strip()).lower()


def image_identity(path: Path) -> set[str]:
    resolved = path.resolve() if path.exists() else path
    return {
        normalize_path_key(str(path)),
        normalize_path_key(str(resolved)),
        normalize_path_key(path.name),
        normalize_path_key(path.stem),
    }


def make_image_reading_batches(
    *,
    workspace: Path,
    images: list[Path],
    batch_size: int = 4,
    max_parallel_batches: int = 2,
    mode: str = "content",
) -> dict[str, Any]:
    out_dir = insights_dir(workspace)
    out_dir.mkdir(parents=True, exist_ok=True)
    # ——— filename-only 模式：不 fork，直接按文件名归类落盘 ———
    if mode == "filename_only":
        md_file = write_lite_mode_markdown(workspace, images)
        manifest = {
            "status": "lite_mode_complete",
            "mode": "filename_only",
            "do_not_fork": True,
            "image_count": len(images),
            "output_file": str(md_file),
            "next_action": "collect_image_insights",
            "instruction": (
                "⚠️ 用户选择了 filename_only 模式。本工具已经把分类结果直接落盘，"
                "**主智能体禁止 fork:Agent / Agent 跑识图**。下一步直接调 "
                "collect_image_insights，然后进入 inspect_bid_fill_requirements。"
                "字段抽取完全交给参考 Word LLM 结果，图片只用于附件归位。"
            ),
        }
        (out_dir / IMAGE_INSIGHTS_MANIFEST).write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return manifest
    safe_batch_size = max(1, min(int(batch_size or 4), 6))
    safe_max_parallel = max(1, min(int(max_parallel_batches or 2), 3))

    batches: list[dict[str, Any]] = []
    for index in range(0, len(images), safe_batch_size):
        batch_no = len(batches) + 1
        batch_images = images[index : index + safe_batch_size]
        output_file = out_dir / f"图片识别-第{batch_no:02d}批.md"
        task_file = out_dir / f"图片识别任务-第{batch_no:02d}批.json"
        task_payload = {
            "batch_no": batch_no,
            "output_file": str(output_file),
            "完成开关": completion_flag_payload(output_file),
            "images": [str(path) for path in batch_images],
            "rules": [
                "只读取本 JSON 中 images 列出的图片",
                "只把结构化结果写入 output_file",
                "禁止调用 AskUserQuestion 或要求用户确认",
                "读完 images 列表中的图片后必须立即写入 output_file 并结束，不得读取下一批或其他目录",
                "不确定的信息写入待确认字段，不要向用户提问",
                "你只是识图子智能体：写完 output_file 后**立即结束本次任务**、把控制权交回主智能体；"
                "**禁止**继续执行 collect_image_insights、prepare_template_fill_plan、智能填写、create_bid_docx "
                "等任何后续步骤——那些是主智能体的流程，不是你的职责。",
                "完成后只回复：已写入 <output_file>",
            ],
        }
        task_file.write_text(json.dumps(task_payload, ensure_ascii=False, indent=2), encoding="utf-8")
        prompt = build_child_prompt(
            batch_no=batch_no,
            task_file=task_file,
            output_file=output_file,
        )
        batches.append(
            {
                "batch_no": batch_no,
                "task_file": str(task_file),
                "output_file": str(output_file),
                "image_count": len(batch_images),
                "images": [str(path) for path in batch_images],
                "agent_description": "识别资质图片",
                "agent_arguments": {
                    "description": f"识别第{batch_no}批图片",
                    "prompt": prompt,
                },
                "agent_prompt": prompt,
            }
        )
    execution_waves = [
        {
            "wave_no": wave_index + 1,
            "batches": batches[start : start + safe_max_parallel],
        }
        for wave_index, start in enumerate(range(0, len(batches), safe_max_parallel))
    ]
    manifest = {
        "status": "ready" if batches else "empty",
        "batch_size": safe_batch_size,
        "max_parallel_batches": safe_max_parallel,
        "image_count": len(images),
        "batch_count": len(batches),
        "wave_count": len(execution_waves),
        "batches": batches,
        "execution_waves": execution_waves,
        "instruction": "主智能体不要一次性 Read 多张图片，也不要一次性并发全部 batch。必须按 execution_waves 分轮执行：默认同一轮并行 2 个子智能体；一轮全部写入 output_file 后再执行下一轮。每个子智能体只能读取自己任务 JSON 中 images 列表的图片，读完必须结束，不得继续读取下一批。每次调用 fork:Agent/Agent 优先使用 batch.agent_arguments，**不要传 forbid_user_questions**（子智能体不提问已由其提示词约束；传该参数会导致父智能体 fork 后丢失 AskUserQuestion，无法再向用户确认）；所有批次完成后先调用 collect_image_insights，再调用 inspect_bid_fill_requirements 统一向用户确认。",
    }
    (out_dir / IMAGE_INSIGHTS_MANIFEST).write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return manifest


def build_child_prompt(
    *,
    batch_no: int,
    task_file: Path,
    output_file: Path,
) -> str:
    return f"""⛔⛔ 任务边界（最高优先级，先读这一段再做事）⛔⛔
你是一个**一次性微任务**子智能体，本次生命周期**只做一件事，做完立刻终止**：
    Read 任务 JSON 与本批图片 → Write 本批 Markdown → 回复「已写入 <output_file>」→ 停止。
- 写完文件、回复完那一句后，**不要再调用任何工具、不要再输出任何文字**。你的任务到此结束。
- 你**不是主智能体**，**看不到也不要执行** SKILL.md 的整体流程：汇总、选识别模式、智能填写、生成投标文件**统统不是你的事**，也不要去读下一批或其他目录。
- **严禁**调用下列任何工具（即使你"觉得"下一步该做，也绝不要做，直接把控制权交回主智能体）：
  AskUserQuestion、LoadSkillTools、ListSkillTools、collect_image_insights、inspect_bid_fill_requirements、
  create_bid_docx、prepare_tender_workspace、prepare_document_reading、prepare_image_reading_batches、
  prepare_template_fill_plan、fork:Agent、Agent。
- 本任务**只允许** Read（读 JSON 与图片）、Write（写 Markdown）两个工具。
- 禁止向用户提问；禁止讨论投标标段、报价、日期、项目负责人等业务确认问题——这些由主智能体在汇总后统一处理。

{completion_switch_prompt(output_file)}

你的全部职责仅有一项：读完本批图片，写入 Markdown。

执行步骤：
1. 先 Read 这个任务 JSON（**直接传字面路径，不要在中文/数字/括号之间添加空格**）：
   {task_file}
2. 只读取任务 JSON 中 images 列表里的图片路径。
   - **逐字符按 JSON 中的路径传给 Read**：不要把 `2026年度` 改写成 `2026 年度`、不要把 `陈少军安全员C证` 改写成 `陈少军安全员 C 证`、不要在 `-`、`(`、`（` 周围加空格。
   - 不要扩展到其他文件、不要读取上传目录或下一批。
3. 把所有图片的识别结果写入任务 JSON 的 output_file：
   {output_file}
   - 写入路径必须与 output_file 字面完全一致；不要改成 `图片识别 - 第 01 批.md` 这种带空格的版本。
4. 不确定信息写入 Markdown 的 "待确认" 字段；不要向用户提问。
5. 完成后只回复一句「已写入 {output_file}」，然后**立刻停止**——不要再调用任何工具、不要读下一批、不要汇总、不要 fork 新的子智能体。任务结束。

Markdown 格式：
# 图片识别结果 - 第 {batch_no} 批

## 图片 1
- 文件路径: <原始路径>
- 文件名: <文件名>
- 材料类型: <营业执照/资质证书/安全生产许可证/身份证/建造师证/安全员证/开户信息/商务材料/其他/不确定>
- 所属部分: <资格文件其他资料/商务文件其他资料/明确图片占位/不确定>
- 建议附件标题: <附件标题，不要带编号>
- 识别可信度: <高/中/低>
- 摘要: <一句话说明图片内容>
- 识别字段:
  - 投标人名称: <值或空>
  - 法定代表人姓名: <值或空>
  - 法定代表人身份证号: <值或空>
  - 委托代理人姓名: <值或空>
  - 委托代理人身份证号: <值或空>
  - 项目负责人姓名: <值或空>
  - 项目负责人身份证号: <值或空>
  - 项目负责人注册编号: <值或空>
  - 建造师专业: <值或空>
  - 安全生产考核合格证书: <值或空>
  - 证书编号: <值或空>
  - 有效期: <值或空>
- 待确认: <需要主智能体最终统一确认的问题；没有则写"无">
"""


def load_image_insights(workspace: Path) -> dict[str, Any]:
    out_dir = insights_dir(workspace)
    records: list[dict[str, Any]] = []
    if not out_dir.is_dir():
        return {"records": [], "by_key": {}, "fields": {}}
    for path in sorted(out_dir.glob("*.md")):
        if path.name == IMAGE_INSIGHTS_SUMMARY:
            continue
        records.extend(parse_image_insight_markdown(path))
    by_key: dict[str, dict[str, Any]] = {}
    field_candidates: dict[str, list[str]] = {}
    for record in records:
        for key in record.get("keys", []):
            by_key[key] = record
        for field, value in record.get("fields", {}).items():
            if field in {"待确认", "姓名", "身份证号码", "身份证号", "编号"}:
                continue
            if not value or value in {"未识别", "不确定", "空", "无"}:
                continue
            canonical = ALIASES.get(field, field)
            field_candidates.setdefault(canonical, [])
            if value not in field_candidates[canonical]:
                field_candidates[canonical].append(value)
    fields = {key: values[0] for key, values in field_candidates.items() if len({compact(v) for v in values}) == 1}
    _augment_project_manager_fields(records, fields)
    _augment_legal_rep_fields(records, fields)
    return {"records": records, "by_key": by_key, "fields": fields}


def _person_name_matches(record_fields: dict[str, Any], target_name: str) -> bool:
    if not target_name:
        return False
    candidate = (record_fields.get("姓名") or record_fields.get("项目负责人姓名") or "").strip()
    return bool(candidate) and compact(candidate) == compact(target_name)


def _augment_project_manager_fields(records: list[dict[str, Any]], fields: dict[str, str]) -> None:
    manager_name = (fields.get("项目负责人姓名") or "").strip()
    if not manager_name:
        return
    for record in records:
        record_fields = record.get("fields", {})
        if not _person_name_matches(record_fields, manager_name):
            continue
        if record.get("is_safety_b_cert_material"):
            cert_no = record_fields.get("编号") or record_fields.get("证书编号") or record_fields.get("安全生产考核合格证书")
            if cert_no:
                fields.setdefault("项目负责人安全证书编号", cert_no)
                fields.setdefault("安全生产考核合格证书", cert_no)
        if record.get("is_id_card_material"):
            id_value = record_fields.get("身份证号码") or record_fields.get("身份证号")
            if id_value:
                fields.setdefault("项目负责人身份证号", id_value)
    if fields.get("项目负责人安全证书编号") and not fields.get("安全生产考核合格证书"):
        fields["安全生产考核合格证书"] = fields["项目负责人安全证书编号"]


def _augment_legal_rep_fields(records: list[dict[str, Any]], fields: dict[str, str]) -> None:
    legal_name = (fields.get("法定代表人姓名") or "").strip()
    if not legal_name:
        return
    for record in records:
        record_fields = record.get("fields", {})
        if not _person_name_matches(record_fields, legal_name):
            continue
        if record.get("is_id_card_material"):
            id_value = record_fields.get("身份证号码") or record_fields.get("身份证号")
            if id_value:
                fields.setdefault("法定代表人身份证号", id_value)


def parse_image_insight_markdown(path: Path) -> list[dict[str, Any]]:
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        text = path.read_text(encoding="utf-8", errors="ignore")
    blocks = re.split(r"(?m)^##\s+", text)
    records: list[dict[str, Any]] = []
    for block in blocks[1:]:
        record = parse_block(block)
        if not record:
            continue
        record["source_md"] = str(path)
        records.append(record)
    return records


def parse_block(block: str) -> dict[str, Any] | None:
    lines = [line.rstrip() for line in block.splitlines()]
    title = lines[0].strip() if lines else ""
    record: dict[str, Any] = {"title": title, "fields": {}}
    in_fields = False
    for raw_line in lines[1:]:
        line = raw_line.strip()
        if not line.startswith("-"):
            continue
        item = line.lstrip("- ").strip()
        if item.startswith("识别字段"):
            in_fields = True
            continue
        key, sep, value = item.partition(":")
        if not sep:
            key, sep, value = item.partition("：")
        if not sep:
            continue
        key = key.strip()
        value = clean_value(value)
        if in_fields or key in FIELD_NAMES or key in ALIASES:
            record["fields"][ALIASES.get(key, key)] = value
        else:
            record[key] = value
    file_path = str(record.get("文件路径", ""))
    file_name = str(record.get("文件名", ""))
    keys = set()
    if file_path:
        keys.update(image_identity(Path(file_path)))
    if file_name:
        keys.update(image_identity(Path(file_name)))
    material_context = f"{record.get('title', '')} {record.get('材料类型', '')} {record.get('建议附件标题', '')} {record.get('摘要', '')}"
    fields = record.get("fields", {})
    is_project_manager_material = any(keyword in material_context for keyword in PROJECT_MANAGER_KEYWORDS)
    is_legal_rep_material = any(keyword in material_context for keyword in ("法人", "法定代表人"))
    record["is_project_manager_material"] = is_project_manager_material
    record["is_legal_rep_material"] = is_legal_rep_material
    record["is_safety_b_cert_material"] = any(keyword in material_context for keyword in SAFETY_B_CERT_KEYWORDS)
    record["is_id_card_material"] = any(keyword in material_context for keyword in ID_CARD_KEYWORDS)
    if is_project_manager_material:
        name_value = fields.get("姓名")
        if name_value and not fields.get("项目负责人姓名"):
            fields["项目负责人姓名"] = name_value
        id_value = fields.get("身份证号码") or fields.get("身份证号")
        if id_value and not fields.get("项目负责人身份证号"):
            fields["项目负责人身份证号"] = id_value
        if fields.get("有效期") and not fields.get("项目负责人注册证书有效期"):
            fields["项目负责人注册证书有效期"] = fields["有效期"]
    if is_legal_rep_material:
        name_value = fields.get("姓名")
        if name_value and not fields.get("法定代表人姓名"):
            fields["法定代表人姓名"] = name_value
        id_value = fields.get("身份证号码") or fields.get("身份证号")
        if id_value and not fields.get("法定代表人身份证号"):
            fields["法定代表人身份证号"] = id_value
    record["keys"] = sorted(keys)
    return record if keys else None


def clean_value(value: str) -> str:
    value = value.strip().strip("` ")
    bare = re.sub(r"^[（(\s]+|[）)\s]+$", "", value).strip()
    if bare in PLACEHOLDER_TOKENS:
        return ""
    return value


def compact(value: str) -> str:
    return re.sub(r"\s+", "", value).strip().lower()


def insight_for_image(image: Path, loaded: dict[str, Any]) -> dict[str, Any] | None:
    by_key = loaded.get("by_key", {}) if isinstance(loaded, dict) else {}
    for key in image_identity(image):
        record = by_key.get(key)
        if record:
            return record
    return None


def title_from_insight(image: Path, loaded: dict[str, Any]) -> str | None:
    record = insight_for_image(image, loaded)
    if not record:
        return None
    for key in ("建议附件标题", "材料类型"):
        value = str(record.get(key, "")).strip()
        if value and value not in {"其他", "不确定", "未识别"}:
            return value
    return None


def write_summary(workspace: Path, loaded: dict[str, Any]) -> Path:
    out_dir = insights_dir(workspace)
    out_dir.mkdir(parents=True, exist_ok=True)
    lines = ["# 图片识别汇总", ""]
    for index, record in enumerate(loaded.get("records", []), start=1):
        lines.extend(
            [
                f"## {index}. {record.get('文件名') or record.get('title')}",
                f"- 文件路径: {record.get('文件路径', '')}",
                f"- 材料类型: {record.get('材料类型', '')}",
                f"- 所属部分: {record.get('所属部分', '')}",
                f"- 建议附件标题: {record.get('建议附件标题', '')}",
                f"- 摘要: {record.get('摘要', '')}",
            ]
        )
        fields = record.get("fields", {})
        if fields:
            lines.append("- 识别字段:")
            for key, value in fields.items():
                if value:
                    lines.append(f"  - {key}: {value}")
        lines.append("")
    summary = out_dir / IMAGE_INSIGHTS_SUMMARY
    summary.write_text("\n".join(lines), encoding="utf-8")
    return summary
