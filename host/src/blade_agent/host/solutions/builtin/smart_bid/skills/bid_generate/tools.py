"""投标文件生成与编辑技能 —— 工具入口。

工具入口集中在这里，业务逻辑分散到：
- paths_io       路径解析、模糊匹配、工作区布局、文件复制
- docx_io        doc→docx 转换、docx 读取、段落/run 原语、招标→投标模板拆分
- fields_extract 招标文件 / 参考 Word / 图片识别 / 用户输入的字段抽取与归一化
- image_layout   资质图片归类与按章节插入到 docx
- template_fill  封面 / 投标函 / 表格 / 横线占位的自动填写
- image_insights 子智能体识图任务生成与汇总（独立文件）
"""

from __future__ import annotations

import asyncio
import json
import shutil
import sys
from pathlib import Path
from typing import Annotated, Any

from langchain_core.tools import InjectedToolArg, tool

_SKILL_DIR = Path(__file__).resolve().parent
if str(_SKILL_DIR) not in sys.path:
    sys.path.insert(0, str(_SKILL_DIR))

from docx_io import _convert_doc_to_docx, _extract_bid_template_from_tender, _read_document_preview  # noqa: E402
from fields_extract import (  # noqa: E402
    _build_bid_fields,
    _coerce_str_dict,
)
from image_insights import (  # noqa: E402
    load_image_insights,
    make_image_reading_batches,
    write_summary,
)
from image_layout import apply_image_plan  # noqa: E402
from paths_io import (  # noqa: E402
    DEFAULT_QUALIFICATIONS,
    DEFAULT_TENDER,
    IMAGE_EXTS,
    _content_fingerprint,
    _copy_file,
    _copy_file_unique,
    _image_payload,
    _resolve_input,
    _skill_workspace,
    _request_child_image_filter,
    _uploaded_image_sources,
    _write_json,
)
from template_fill import (  # noqa: E402
    _resolve_image_paths,
    _resolve_output_filename,
    _resolve_output_template,
    _resolve_output_tender,
    apply_all_fills,
)
from docx_io import _replace_in_paragraphs, _replace_in_tables  # noqa: E402
from fields_extract import _collect_reference_docx  # noqa: E402
from template_manifest import (  # noqa: E402
    scan_unfilled_placeholders,
    unfilled_field_summary,
)
from llm_fill import (  # noqa: E402
    extract_image_plan,
    load_fill_plan,
    make_fill_plan_task,
)
from doc_records import (  # noqa: E402
    load_document_records,
    make_document_reading_task,
)


@tool("prepare_tender_workspace")
async def prepare_tender_workspace(
    session_dir: Annotated[str, InjectedToolArg],
    tender_file: str = DEFAULT_TENDER,
    template_file: str = "",
    qualification_dir: str = DEFAULT_QUALIFICATIONS,
) -> str:
    """整理招标文件和资质图片，并从招标文件自动拆分投标文件模板。"""
    workspace = _skill_workspace(Path(session_dir), prefer_existing=False)
    source_dir = workspace / "原始资料"
    if source_dir.exists():
        shutil.rmtree(source_dir)
    source_dir.mkdir(parents=True, exist_ok=True)

    session_path = Path(session_dir)
    search_roots = [session_path, Path.cwd()]
    tender_path = _resolve_input(tender_file, kind="tender", search_roots=search_roots)

    # 资质图片目录可选：用户没显式给目录时，下方 _uploaded_image_sources 会扫描
    # 整个会话（含 上传文件）收集图片，不再依赖写死的演示盘符路径。
    qual_path: Path | None = None
    if qualification_dir:
        try:
            resolved_qual = _resolve_input(
                qualification_dir, kind="qualification", search_roots=search_roots
            )
            if resolved_qual.is_dir():
                qual_path = resolved_qual
        except FileNotFoundError:
            qual_path = None

    copied_tender = _copy_file(tender_path, source_dir / "招标文件")
    template_dir = source_dir / "投标模板"
    template_source = "tender_extracted"
    conversion_status = "extracted_from_tender"
    extraction_report: dict[str, Any] = {}
    if template_file:
        template_path = _resolve_input(template_file, kind="template", search_roots=search_roots)
        copied_template = _copy_file(template_path, template_dir)
        editable_template = copied_template
        template_source = "user_provided"
        conversion_status = "not_needed"
        if copied_template.suffix.lower() == ".doc":
            converted_template = _convert_doc_to_docx(copied_template, copied_template.parent)
            if converted_template is not None:
                editable_template = converted_template
                conversion_status = "converted"
            else:
                conversion_status = "failed"
    else:
        editable_template, extraction_report = _extract_bid_template_from_tender(copied_tender, template_dir)
        copied_template = editable_template

    image_output = source_dir / "公司资质"
    images: list[dict[str, Any]] = []
    seen_images: set[str] = set()
    image_sources: list[Path] = []
    if qual_path is not None:
        for image in sorted(qual_path.rglob("*")):
            if image.is_file() and image.suffix.lower() in IMAGE_EXTS:
                image_sources.append(image)
    image_sources.extend(_uploaded_image_sources(Path(session_dir)))
    # 全部扁平化复制到 公司资质/ 下。原嵌套（公司资料/人员证件/八大员证书/...）
    # 会让子智能体复述路径时反复出错（在中文/数字之间插入空格）。
    # 去重按文件内容指纹，避免两张同名同大小的不同图片被误删。
    for image in image_sources:
        fingerprint = _content_fingerprint(image)
        if fingerprint in seen_images:
            continue
        seen_images.add(fingerprint)
        copied = _copy_file_unique(image, image_output)
        images.append(_image_payload(copied, image_output))

    tender_preview = _read_document_preview(copied_tender)
    template_preview = _read_document_preview(editable_template)
    (workspace / "招标文件摘要.md").write_text(tender_preview, encoding="utf-8")
    (workspace / "自动拆分投标文件模板摘要.md").write_text(template_preview, encoding="utf-8")
    _write_json(workspace / "资质图片清单.json", images)

    reference_docs = _collect_reference_docx(session_path, copied_tender)
    # 不再抽 reference 字段——参考 Word 内容由 prepare_template_fill_plan 时
    # 直接喂给 fill_plan 子智能体，本工具只列文件清单作为后续 fork 的输入。
    reference_report = {
        "reference_doc_count": len(reference_docs),
        "reference_docs": [str(path) for path in reference_docs],
        "instruction": "参考 Word 已识别。后续 prepare_template_fill_plan 会把这些文件喂给智能填写子智能体。",
    }
    _write_json(workspace / "参考资料清单.json", reference_report)

    checklist = [
        "# 投标文件制作工作清单",
        "",
        f"- 招标文件：{copied_tender}",
        f"- 投标文件模板来源：{template_source}",
        f"- 投标文件模板：{copied_template}",
        f"- 可编辑模板：{editable_template}",
        f"- 模板转换状态：{conversion_status}",
        f"- 资质图片数量：{len(images)}",
        "",
        "## 下一步",
        "",
        "1. 阅读招标文件摘要，提取项目要求、资格条件和投标文件组成。",
        "2. 阅读自动拆分出的投标文件模板，建立待填写字段映射。",
        "3. 根据真实公司资料填写确定字段；缺失信息写入待确认事项。",
        "4. 不需要用户另行提供投标模板；默认以招标文件中的投标文件格式为准。",
    ]
    checklist_path = workspace / "工作清单.md"
    checklist_path.write_text("\n".join(checklist) + "\n", encoding="utf-8")

    return json.dumps(
        {
            "workspace": str(workspace),
            "tender_file": str(copied_tender),
            "template_file": str(copied_template),
            "editable_template_file": str(editable_template),
            "template_source": template_source,
            "template_extraction_report": extraction_report,
            "template_conversion_status": conversion_status,
            "qualification_dir": str(image_output),
            "image_count": len(images),
            "checklist": str(checklist_path),
            "tender_summary": str(workspace / "招标文件摘要.md"),
            "template_summary": str(workspace / "自动拆分投标文件模板摘要.md"),
            "qualification_index": str(workspace / "资质图片清单.json"),
            "reference_doc_count": len(reference_docs),
            "reference_docs": [str(path) for path in reference_docs],
            "reference_list_file": str(workspace / "参考资料清单.json"),
            "editable_template": editable_template.suffix.lower() == ".docx",
        },
        ensure_ascii=False,
    )


@tool("prepare_document_reading")
async def prepare_document_reading(
    session_dir: Annotated[str, InjectedToolArg],
    tender_file: str = "",
) -> str:
    """步骤 2.5：读取并整理上传的 Word 文档（招标文件 + 参考投标件）。

    生成一个"文档整理"子智能体任务并返回 fork_batch：主智能体 fork **一次**，
    子智能体把每份文档整理成紧凑事实（facts 键值 + notes 自由文本）写到 文档资料.json。
    随后 prepare_template_fill_plan 会读取它，替代直接读原始 Word 喂给填写子智能体。

    在 prepare_tender_workspace 之后、识图（步骤 3）之前调用。没有可读 .docx 时
    返回 status="no_documents"（不 fork，直接进步骤 3）。
    """
    base_dir = Path(session_dir)
    tender_path = _resolve_output_tender(base_dir, tender_file)
    workspace = _skill_workspace(base_dir)
    references = _collect_reference_docx(base_dir, tender_path)
    manifest = make_document_reading_task(
        workspace=workspace,
        reference_paths=references,
        tender_path=tender_path,
    )
    return json.dumps(manifest, ensure_ascii=False)


@tool("prepare_image_reading_batches")
async def prepare_image_reading_batches(
    session_dir: Annotated[str, InjectedToolArg],
    qualification_images: Any = None,
    batch_size: int = 4,
    max_parallel_batches: int = 2,
    image_recognition_mode: str = "",
) -> str:
    """生成分批识图任务。

    image_recognition_mode（**必填**，主智能体先通过 AskUserQuestion 让用户选）：
    - "content"：fork:Agent 子智能体识别每张图片内容、抽取字段、判定章节。覆盖率好但 token 多
    - "filename_only"：不 fork，按文件名关键词直接归类，0 token；要求参考 Word 已含全部字段值

    不传或传无效值 → 本工具直接返回 needs_user_choice 错误，**禁止默认走 content**。
    """
    if image_recognition_mode not in ("content", "filename_only"):
        return json.dumps(
            {
                "status": "needs_user_choice",
                "instruction": (
                    "image_recognition_mode 必须由用户明确选择。请先用 AskUserQuestion 问用户，并说明后果：\n"
                    "A) content 详细识图：子智能体逐张看图，能读出身份证号/营业执照号/资质证书编号/建造师注册编号"
                    "等**只在图片里**的字段，覆盖率好但 token 多、耗时长。\n"
                    "B) filename_only 仅按文件名分类：跳过看图、0 token、几乎瞬时；但**不会读出上述图片专有字段**——"
                    "这些字段只能从参考 Word / 招标文件取，取不到就会作为待确认项反复问你。"
                    "仅当你确定参考 Word 已含全部所需字段、图片只用于附件归位时才选 B。\n"
                    "用户答复后再用 image_recognition_mode=\"content\" 或 \"filename_only\" 重调本工具。"
                ),
                "valid_modes": ["content", "filename_only"],
            },
            ensure_ascii=False,
        )
    base_dir = Path(session_dir)
    images = _resolve_image_paths(base_dir, qualification_images)
    workspace = _skill_workspace(base_dir)
    manifest = make_image_reading_batches(
        workspace=workspace,
        images=images,
        batch_size=batch_size,
        max_parallel_batches=max_parallel_batches,
        mode=image_recognition_mode,
    )
    return json.dumps(manifest, ensure_ascii=False)


@tool("collect_image_insights")
async def collect_image_insights(
    session_dir: Annotated[str, InjectedToolArg],
) -> str:
    """汇总子智能体写入的图片识别 Markdown，供字段填写和附件分类使用。"""
    workspace = _skill_workspace(Path(session_dir))
    loaded = load_image_insights(workspace)
    summary = write_summary(workspace, loaded)
    removed_image_history_parts = await asyncio.to_thread(_request_child_image_filter, Path(session_dir))
    return json.dumps(
        {
            "status": "ready" if loaded.get("records") else "empty",
            "summary_file": str(summary),
            "record_count": len(loaded.get("records", [])),
            "extracted_fields": loaded.get("fields", {}),
            "removed_image_history_parts": removed_image_history_parts,
            "instruction": "后续 inspect_bid_fill_requirements/create_bid_docx 会自动读取这些 Markdown 识别结果；不要在主对话中再次批量 Read 图片。",
        },
        ensure_ascii=False,
    )


@tool("inspect_bid_fill_requirements")
async def inspect_bid_fill_requirements(
    session_dir: Annotated[str, InjectedToolArg],
    tender_file: str = "",
    qualification_images: Any = None,
    confirmed_fields: Any = None,
) -> str:
    """填写前预演：在模板副本上套用 fill_plan（再叠加用户已确认值），扫描仍空白的
    占位符并据此列出真正需要向用户确认的字段，不落盘、不修改投标文件。

    判定口径与 create_bid_docx 落盘后扫描完全一致，因此这里报出的 confirmation_items
    就是套用 fill_plan 后确实还缺的字段——已经被 fill_plan 提取填上的字段不会被当成缺失。
    """
    base_dir = Path(session_dir)
    tender_path = _resolve_output_tender(base_dir, tender_file)
    template_path = _resolve_output_template(base_dir, "")
    images = _resolve_image_paths(base_dir, qualification_images)
    workspace = _skill_workspace(base_dir)
    image_insights = load_image_insights(workspace)
    image_record_count = len(image_insights.get("records", []))
    if len(images) > 1 and image_record_count < len(images):
        return json.dumps(
            {
                "status": "needs_image_insights",
                "source_image_count": len(images),
                "image_insight_count": image_record_count,
                "missing_image_insight_count": len(images) - image_record_count,
                "instruction": "图片识别尚未全部汇总。不要向用户提问；先完成所有 prepare_image_reading_batches 返回的子智能体任务，再调用 collect_image_insights，之后再统一调用 inspect_bid_fill_requirements。",
            },
            ensure_ascii=False,
        )

    plan = load_fill_plan(workspace)
    if plan is None:
        return json.dumps(
            {
                "status": "needs_fill_plan",
                "instruction": (
                    "尚未生成 fill_plan.json，无法预演填写。请先调用 prepare_template_fill_plan，"
                    "按返回的 fork_batch 跑子智能体写出 fill_plan.json 后再调本工具。"
                ),
            },
            ensure_ascii=False,
        )
    if template_path.suffix.lower() != ".docx":
        return json.dumps(
            {
                "status": "needs_docx_template",
                "message": "模板不是 .docx，无法预演填写；create_bid_docx 会先转换，请直接调用它生成。",
            },
            ensure_ascii=False,
        )

    from docx import Document

    # 在模板副本上预演填写：fill_plan 主填 + 已确认值兜底 + 残留清理，
    # 与 create_bid_docx 同一套流程，但只用于扫描剩余空位，不落盘。
    doc = Document(str(template_path))
    fields = _build_bid_fields(
        session_dir=base_dir,
        tender_file=tender_path,
        images=images,
        manual_fields=_coerce_str_dict(confirmed_fields),
    )
    fills = apply_all_fills(doc, fields, plan)
    apply_result = fills["apply_result"]

    remaining_placeholders = scan_unfilled_placeholders(doc)
    confirmation_items = unfilled_field_summary(remaining_placeholders)
    remaining_field_count = len({item["field"] for item in confirmation_items})

    report = {
        "status": "needs_user_confirmation" if confirmation_items else "ready",
        "filled_slot_count": apply_result["filled_count"],
        "confirmation_items": confirmation_items,
        "remaining_field_count": remaining_field_count,
        "reference_doc_count": len(_collect_reference_docx(base_dir, tender_path)),
        "image_insight_count": image_record_count,
        "source_image_count": len(images),
        "instruction": (
            "confirmation_items 是套用 fill_plan 后模板里仍空白的字段——只有这些才需要向用户确认，"
            "已被 fill_plan 提取填上的字段不在其中。"
            "若为空（status=ready）说明无需提问，直接调用 create_bid_docx 生成即可；"
            "若非空，用 AskUserQuestion 问完后把答复通过 bid_letter_fields 传入 create_bid_docx。"
        ),
    }
    return json.dumps(report, ensure_ascii=False)


@tool("prepare_template_fill_plan")
async def prepare_template_fill_plan(
    session_dir: Annotated[str, InjectedToolArg],
    template_file: str = "",
    tender_file: str = "",
) -> str:
    """为投标模板生成"智能填写"子智能体任务：枚举模板空位 + 抽取参考 Word 结构，让子智能体直接决定哪个空位填什么。

    主智能体收到返回的 fork_batch 后必须 fork:Agent 一次，
    等子智能体写好 fill_plan.json 后再调 create_bid_docx 应用计划。
    """
    base_dir = Path(session_dir)
    template_path = _resolve_output_template(base_dir, template_file)
    tender_path = _resolve_output_tender(base_dir, tender_file)
    workspace = _skill_workspace(base_dir)

    # —— 顺序依赖守卫（修正"步骤 3/4 可并行"的错误）——
    # 本步骤会把图片识别字段（身份证号/营业执照号等）打进 fill 任务 JSON，
    # 必须在步骤 3 的 collect_image_insights 之后调用，否则子智能体拿到的是空字段。
    images = _resolve_image_paths(base_dir, None)
    image_record_count = len(load_image_insights(workspace).get("records", []))
    if len(images) > 1 and image_record_count < len(images):
        return json.dumps(
            {
                "status": "needs_image_insights",
                "source_image_count": len(images),
                "image_insight_count": image_record_count,
                "instruction": (
                    "图片识别尚未全部汇总。本步骤依赖图片识别字段，必须在步骤 3 完成"
                    "（所有 prepare_image_reading_batches 子任务跑完 + collect_image_insights）之后再调用。"
                    "请先完成识图与 collect_image_insights，再调本工具。"
                ),
            },
            ensure_ascii=False,
        )

    # 优先用步骤 2.5 整理好的"文档资料"替代直接读原始 Word；没有则回退到直接读参考 Word。
    document_records = load_document_records(workspace)
    references = _collect_reference_docx(base_dir, tender_path)
    manifest = make_fill_plan_task(
        workspace=workspace,
        template_path=template_path,
        reference_paths=references,
        tender_path=tender_path,
        document_records=document_records,
    )
    organized_docs = (
        document_records.get("documents") if isinstance(document_records, dict) else None
    )
    if not organized_docs and not references:
        manifest["reference_warning"] = (
            "未发现历史投标参考 Word，也没有步骤 2.5 整理出的文档资料。已改为仅凭图片识别字段 + 招标文件原文生成填写计划；"
            "公司经营信息类字段（注册资本/开户行/人员经历等）若图片与招标文件都没有，会作为待确认项询问用户。"
        )
    elif not organized_docs:
        manifest["document_records_warning"] = (
            "未找到 文档资料.json（步骤 2.5 未执行或子智能体未写出）。已回退为本步骤直接读原始 Word。"
            "如需减轻填写子智能体上下文负担，请先调用 prepare_document_reading 整理文档。"
        )
    return json.dumps(manifest, ensure_ascii=False)


@tool("create_bid_docx")
async def create_bid_docx(
    session_dir: Annotated[str, InjectedToolArg],
    template_file: str = "",
    tender_file: str = "",
    output_filename: str = "投标文件-填写稿.docx",
    replacements: Any = None,
    bid_letter_fields: Any = None,
    qualification_images: Any = None,
    append_qualification_images: bool = True,
    image_width_cm: float = 14.0,
) -> str:
    """基于 docx 模板生成投标文件，支持自动填写投标函、文本替换并追加资质图片。"""
    base_dir = Path(session_dir)
    template_path = _resolve_output_template(base_dir, template_file)
    tender_path = _resolve_output_tender(base_dir, tender_file)
    output_dir = _skill_workspace(base_dir) / "输出文件"
    output_dir.mkdir(parents=True, exist_ok=True)

    if template_path.suffix.lower() != ".docx":
        converted_template = _convert_doc_to_docx(template_path, output_dir)
        if converted_template is not None:
            template_path = converted_template
        else:
            copied = _copy_file(template_path, output_dir)
            return json.dumps(
                {
                    "status": "needs_docx_template",
                    "message": "当前模板不是 .docx，且本机未能自动转换；已复制原模板，请先转换为 .docx 后再自动填写。",
                    "copied_template": str(copied),
                },
                ensure_ascii=False,
            )

    try:
        from docx import Document
        from docx.shared import Cm
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("生成 Word 文件需要 python-docx。") from exc

    doc = Document(str(template_path))
    images = _resolve_image_paths(base_dir, qualification_images)
    image_insights = load_image_insights(_skill_workspace(base_dir))
    fields = _build_bid_fields(
        session_dir=base_dir,
        tender_file=tender_path,
        images=images,
        manual_fields=_coerce_str_dict(bid_letter_fields),
    )
    # 不再用旧 fields 做"关键字段缺失"前置拦截：fill_plan 才是填写主来源，
    # 旧 fields 看不到 fill_plan 提取的值，会把已提取字段误判为缺失并暂停生成。
    # 真正还缺什么以落盘后扫描的 remaining_placeholders 为准（见本函数末尾）。
    # ---- 纯 LLM 填写：读 fill_plan.json 并应用 ----
    workspace = _skill_workspace(base_dir)
    plan = load_fill_plan(workspace)
    if plan is None:
        return json.dumps(
            {
                "status": "needs_fill_plan",
                "instruction": (
                    "未找到 fill_plan.json。请先调用 prepare_template_fill_plan 生成任务并按返回的 fork_batch "
                    "fork:Agent 跑子智能体，等 fill_plan.json 落盘后再调本工具。"
                ),
            },
            ensure_ascii=False,
        )
    # 完整填写流程（与 inspect_bid_fill_requirements 预演共用 apply_all_fills，口径一致）：
    #   fill_plan 主填 → 投标函关键词兜底 → 通用确认值落位 → 提示残留清理。
    # 兜底只填仍为空的 slot，不覆盖已写入值；已确认/已抽取字段不会因 plan 不稳被退给用户手填。
    fills = apply_all_fills(doc, fields, plan)
    apply_result = fills["apply_result"]
    fallback_result = fills["fallback_result"]
    confirmed_filled = fills["confirmed_filled"]
    residue_cleanup_count = fills["residue_cleanup_count"]
    # 兼容旧字段，让下游报告读起来一致
    bid_letter_result = {
        "filled_count": apply_result["filled_count"] + fallback_result.get("filled_count", 0),
        "failed_count": apply_result["failed_count"],
        "filled_fields": [entry["source"] for entry in apply_result["filled"] if entry.get("source")],
        "missing_fields": [],
        "skipped_by_llm": plan.get("skipped_slots", []) if isinstance(plan, dict) else [],
    }

    mapping = {str(k): str(v) for k, v in _coerce_str_dict(replacements).items() if str(k)}
    replaced_count = _replace_in_paragraphs(doc.paragraphs, mapping)
    replaced_count += _replace_in_tables(doc.tables, mapping)

    inserted_images = 0
    inserted_image_titles: list[str] = []
    inserted_image_sections: dict[str, str] = {}
    uncertain_images: list[dict[str, str]] = []
    if append_qualification_images:
        # 图片插入位置由 fill_plan 子智能体决定（image_plan: 图片→锚点段落）；
        # plan 未覆盖的图片由 apply_image_plan 兜底追加到文末附件分区。
        image_plan = extract_image_plan(plan)
        inserted_images, inserted_image_titles, inserted_image_sections, uncertain_images = apply_image_plan(
            doc,
            image_plan,
            images,
            width=Cm(max(1.0, min(image_width_cm, 18.0))),
            image_insights=image_insights,
        )

    output_path = output_dir / _resolve_output_filename(output_filename, fields)
    if output_path.suffix.lower() != ".docx":
        output_path = output_path.with_suffix(".docx")
    doc.save(str(output_path))
    removed_image_history_parts = await asyncio.to_thread(_request_child_image_filter, base_dir)

    # 落盘后再扫一遍输出 docx，找出仍然空着的占位符（带 label 的才上报）。
    # 这是完整性闭环：主智能体看到 remaining_placeholders 非空就回到步骤 6 问用户，
    # 用新值重调 create_bid_docx，直到 remaining_placeholders 为空。
    remaining_placeholders = scan_unfilled_placeholders(Document(str(output_path)))
    # 按字段折叠成一字段一项给 AskUserQuestion 用，避免同一字段在多个段落里被问多次
    remaining_confirmation_items = unfilled_field_summary(remaining_placeholders)
    remaining_field_count = len({item["field"] for item in remaining_confirmation_items})

    report = {
        "status": "needs_more_fields" if remaining_placeholders else "created",
        "output_file": str(output_path),
        "template_file": str(template_path),
        "tender_file": str(tender_path) if tender_path is not None else "",
        "bid_letter": bid_letter_result,
        "replacement_count": replaced_count,
        "source_image_count": len(images),
        "image_insight_count": len(image_insights.get("records", [])),
        "inserted_image_count": inserted_images,
        "inserted_image_titles": inserted_image_titles,
        "inserted_image_sections": inserted_image_sections,
        "uncertain_images": uncertain_images,
        "uninserted_image_count": len(uncertain_images),
        "removed_image_history_parts": removed_image_history_parts,
        "unfilled_count": len(remaining_placeholders),
        "unfilled_field_count": remaining_field_count,
        "remaining_placeholders": remaining_placeholders,
        "remaining_confirmation_items": remaining_confirmation_items,
        "llm_fill": {
            "filled_count": apply_result["filled_count"],
            "failed_count": apply_result["failed_count"],
            "skipped_by_llm": bid_letter_result.get("skipped_by_llm", []),
            "fallback_filled_count": fallback_result.get("filled_count", 0),
            "fallback_missing_fields": fallback_result.get("missing_fields", []),
            "confirmed_fill_count": confirmed_filled,
            "residue_cleanup_count": residue_cleanup_count,
        },
        "remaining_action": (
            "remaining_placeholders 非空时主智能体必须把 remaining_confirmation_items 通过 "
            "AskUserQuestion 全部问完，把答复合并到 bid_letter_fields 后重调 create_bid_docx，"
            "直到该列表为空再交付。实体盖章、手写签字、纸质份数和密封要求仍需线下办理。"
        ),
    }
    _write_json(output_dir / "生成报告.json", report)
    _write_json(output_dir / "投标函填写报告.json", bid_letter_result)
    missing_fields = bid_letter_result.get("missing_fields", [])
    if missing_fields or remaining_placeholders:
        lines = ["# 投标文件待确认事项", ""]
        if missing_fields:
            lines.append("## 投标函未填写字段")
            lines.extend(f"- {field}" for field in missing_fields)
            lines.append("")
        if remaining_placeholders:
            lines.append("## 输出文件中仍空白的占位符")
            for item in remaining_placeholders:
                section = item.get("section") or "未知段落"
                label = item.get("label") or item.get("canonical_field") or "未识别"
                lines.append(f"- [{section}] {label} —— {item.get('preview', '')}")
        (output_dir / "投标文件待确认事项.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return json.dumps(report, ensure_ascii=False)


__all__ = [
    "prepare_tender_workspace",
    "prepare_document_reading",
    "prepare_image_reading_batches",
    "collect_image_insights",
    "prepare_template_fill_plan",
    "inspect_bid_fill_requirements",
    "create_bid_docx",
]
