"""步骤 2.5 —— 上传文档（招标文件 + 参考投标 Word）读取与整理。

流程定位（介于 prepare_tender_workspace 与识图之间）：
1. make_document_reading_task：把每份 Word 用 extract_reference_structure 拆成结构化文本，
   连同角色（招标文件原文 / 历史投标参考件）写进任务 JSON，返回 fork_batch。
2. 主智能体 fork **一个**子智能体，读任务 JSON、把每份文档"整理"成紧凑事实（facts 键值 +
   notes 自由文本），写到 文档资料/文档资料.json。
3. load_document_records 读回该 JSON；prepare_template_fill_plan 拿它**替代**直接读原始 Word
   喂给填写子智能体——减轻步骤 4 子智能体的上下文负担。

与已删除的两阶段"知识库"分块流水线不同：这里是**单次** fork，不切块、不分批。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from llm_fill import extract_reference_structure
from paths_io import completion_flag_payload, completion_switch_prompt

DOC_RECORDS_DIRNAME = "文档资料"
DOC_RECORDS_TASK_NAME = "文档整理任务.json"
DOC_RECORDS_OUTPUT_NAME = "文档资料.json"

ROLE_TENDER = "招标文件原文（项目级字段权威来源）"
ROLE_REFERENCE = "历史投标参考件"


def doc_records_dir(workspace: Path) -> Path:
    return workspace / DOC_RECORDS_DIRNAME


def _build_documents_payload(
    reference_paths: list[Path],
    tender_path: Path | None,
) -> list[dict[str, Any]]:
    """把要整理的 Word 文档读成结构化文本，标注角色，供子智能体整理。

    招标文件（tender）即使也出现在参考清单里也只收一次；非 .docx 的 tender 跳过
    （doc 转换在 prepare_tender_workspace 已处理，这里只认 .docx）。
    """
    try:
        from docx import Document
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("需要 python-docx") from exc

    doc_paths: list[tuple[Path, str]] = []
    seen: set[Path] = set()
    if tender_path is not None and tender_path.suffix.lower() == ".docx" and tender_path.exists():
        doc_paths.append((tender_path, ROLE_TENDER))
        seen.add(tender_path.resolve())
    for ref in reference_paths:
        if ref.resolve() in seen:
            continue
        seen.add(ref.resolve())
        doc_paths.append((ref, ROLE_REFERENCE))

    documents: list[dict[str, Any]] = []
    for path, role in doc_paths:
        try:
            doc = Document(str(path))
            documents.append(
                {
                    "source_file": str(path),
                    "role": role,
                    "structure": extract_reference_structure(doc),
                }
            )
        except Exception as exc:  # pragma: no cover
            documents.append({"source_file": str(path), "role": role, "error": str(exc)})
    return documents


def make_document_reading_task(
    *,
    workspace: Path,
    reference_paths: list[Path],
    tender_path: Path | None = None,
) -> dict[str, Any]:
    """生成"读取并整理上传文档"的子智能体任务，返回 manifest（含 fork_batch）。

    没有任何可读 .docx 时返回 status="no_documents" 并写出空 文档资料.json，
    主智能体跳过 fork、直接进识图（步骤 3）。
    """
    out_dir = doc_records_dir(workspace)
    out_dir.mkdir(parents=True, exist_ok=True)
    task_file = out_dir / DOC_RECORDS_TASK_NAME
    output_file = out_dir / DOC_RECORDS_OUTPUT_NAME

    documents = _build_documents_payload(reference_paths, tender_path)

    if not documents:
        empty = {"documents": [], "_reason": "no_documents"}
        output_file.write_text(json.dumps(empty, ensure_ascii=False, indent=2), encoding="utf-8")
        return {
            "status": "no_documents",
            "document_count": 0,
            "task_file": str(task_file),
            "output_file": str(output_file),
            "do_not_fork": True,
            "next_action": "prepare_image_reading_batches",
            "instruction": (
                "没有可读的 Word 文档（招标文件/参考投标件均无 .docx）。已写出空 文档资料.json，"
                "**不要 fork:Agent**，直接进入步骤 3 识图。后续填写仅凭图片识别字段 + 招标摘要。"
            ),
        }

    task_payload = {
        "documents": documents,
        "output_file": str(output_file),
        "完成开关": completion_flag_payload(output_file),
        "rules": [
            "只读取本任务 JSON；只写 output_file",
            "逐份文档整理：facts 放能确定的键值事实，notes 放对填写有用的自由文本",
            "role=招标文件原文 的文档里取项目级字段（招标项目名称/编号/招标人/工期/质量标准等）",
            "role=历史投标参考件 的文档里取公司经营信息（注册资本/开户行/人员经历等）",
            "不要编造；某文档没有的字段就不写该键",
            "你只是文档整理子智能体：写完 output_file 后**立即结束本次任务**、把控制权交回主智能体；"
            "**禁止**继续执行识图、collect_image_insights、prepare_template_fill_plan、create_bid_docx "
            "等任何后续步骤——那些是主智能体的流程，不是你的职责。",
            "完成后只回复：已写入 <output_file>",
        ],
    }
    task_file.write_text(json.dumps(task_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    prompt = build_doc_records_prompt(task_file=task_file, output_file=output_file)

    return {
        "status": "ready",
        "document_count": len(documents),
        "task_file": str(task_file),
        "output_file": str(output_file),
        "fork_batch": {
            "agent_description": "读取并整理上传文档",
            "agent_arguments": {
                "description": "整理上传文档资料",
                "prompt": prompt,
            },
            "agent_prompt": prompt,
            "task_file": str(task_file),
            "output_file": str(output_file),
        },
        "instruction": (
            "主智能体必须用 fork_batch.agent_arguments 调一次 fork:Agent，等子智能体写完 "
            "output_file（文档资料.json）后再进入步骤 3 识图。子智能体只需 Read+Write，"
            "不要 LoadSkillTools、不要传 forbid_user_questions。"
            "后续 prepare_template_fill_plan 会自动读取这份 文档资料.json 替代直接读原始 Word。"
        ),
    }


def build_doc_records_prompt(*, task_file: Path, output_file: Path) -> str:
    return f"""⛔⛔ 任务边界（最高优先级，先读这一段再做事）⛔⛔
你是一个**一次性微任务**子智能体，本次生命周期**只做一件事，做完立刻终止**：
    Read 任务 JSON → Write 文档资料.json → 回复「已写入 文档资料.json」→ 停止。
- 写完文件、回复完那一句后，**不要再调用任何工具、不要再输出任何文字**。你的任务到此结束。
- 你**不是主智能体**，**看不到也不要执行** SKILL.md 的整体流程：识图、选识别模式、智能填写、生成投标文件**统统不是你的事**。
- **严禁**调用下列任何工具（即使你"觉得"下一步该做，也绝不要做，直接把控制权交回主智能体）：
  LoadSkillTools、ListSkillTools、AskUserQuestion、fork:Agent、Agent、以及任何 prepare_*/collect_*/create_*/inspect_* 业务工具。
- 本任务**只允许** Read、Write 两个工具。
- 禁止向用户提问；不确定/找不到的字段就不写，不要编造。

{completion_switch_prompt(output_file)}

你的唯一职责：把任务 JSON 里的每份文档，整理成紧凑事实，写进 文档资料.json。

⚠️ 路径处理规则（极重要）：
- Read 和 Write 的 path 参数**必须与下文字面值完全一致**，不要省略子目录、不要修改中文标点、不要在中文/数字/字母之间加空格
- 输入路径：{task_file}
- 输出路径：{output_file}
- 输出路径里 "文档资料" 是一个独立子目录，**不能省略**

执行：
1. Read 任务 JSON（逐字符按字面值传 path）：
   {task_file}
2. 任务 JSON 里 `documents` 是一个列表，每项含：
   - `source_file`：文档原始路径（照抄到输出，不要改）
   - `role`：文档角色——`招标文件原文（项目级字段权威来源）` 或 `历史投标参考件`
   - `structure`：该文档按 section 分组的段落与表格纯文本（你要从这里读出事实）
3. 逐份文档整理（**每份都要处理，不要漏**）：
   - `facts`：能从该文档**确定**的键值事实。键用业务字段名，例如：
     招标项目名称 / 招标项目编号 / 招标人名称 / 工期日历天 / 质量标准（role=招标文件原文 优先取这些）；
     投标人名称 / 统一社会信用代码 / 注册资本 / 成立日期 / 法定代表人姓名 / 项目负责人姓名 / 地址 / 开户银行 / 银行账号（role=历史投标参考件 优先取这些）。
     **只写该文档里确有的字段**，没有就不写该键。
   - `notes`：放对后续填写有用、但不适合做成键值的自由文本（业绩、资格要求、人员经历等），每条一句话。
4. **严格**按下面 JSON 写入 output_file（{output_file}）：

```json
{{
  "documents": [
    {{
      "source_file": "<照抄任务里的 source_file>",
      "role": "<照抄任务里的 role>",
      "facts": {{
        "投标人名称": "福建省一米建设发展有限公司",
        "统一社会信用代码": "91350000XXXXXXXXXX"
      }},
      "notes": ["近三年完成类似项目 3 个", "要求项目负责人具备二级建造师资格"]
    }}
  ]
}}
```

⚠️ schema 硬性规则：
- 顶层必须是 `{{"documents": [...]}}`，每项含 `source_file` / `role` / `facts` / `notes`
- `facts` 是对象（键值），`notes` 是字符串数组；没有内容就写 `{{}}` / `[]`，不要省略键
- `source_file` 与 `role` 必须照抄任务 JSON，不要改写

5. 完成后只回复一句「已写入 {output_file}」，然后**立刻停止**——不要再调用任何工具、不要进入识图或任何后续步骤、不要 fork 新的子智能体。任务结束。
"""


def load_document_records(workspace: Path) -> dict[str, Any] | None:
    """读子智能体写好的 文档资料.json；多路径兜底（子智能体常把路径写偏）。

    候选顺序与 load_fill_plan 一致：规范路径 → 丢子目录 → 跨级 → 跨级+子目录。
    返回 dict（含 documents 列表）或 None（文件不存在/解析失败）。
    """
    candidates = [
        doc_records_dir(workspace) / DOC_RECORDS_OUTPUT_NAME,
        workspace / DOC_RECORDS_OUTPUT_NAME,
        workspace.parent / DOC_RECORDS_OUTPUT_NAME,
        workspace.parent / DOC_RECORDS_DIRNAME / DOC_RECORDS_OUTPUT_NAME,
    ]
    for path in candidates:
        if not path.is_file():
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        data["_loaded_from"] = str(path)
        return data
    return None
