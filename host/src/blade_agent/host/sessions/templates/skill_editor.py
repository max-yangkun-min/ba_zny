"""Skill editor session templates."""

from __future__ import annotations

from pathlib import Path

from ..modes import ModeId
from ...skills import SKILL_ID_FILENAME
from ._types import SessionTemplate, TemplateId


def init_skill_editor_workspace(session_dir: Path) -> None:
    skill_data = session_dir.resolve() / "skill_data"
    skill_name = "skill_data"

    skill_data.mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "agent").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "datasource").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "knowledge").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "tool").mkdir(parents=True, exist_ok=True)
    (skill_data / "scripts").mkdir(parents=True, exist_ok=True)

    skill_md_content = f"""---
name: {skill_name}
description: ""
---

# {skill_name}
"""
    (skill_data / "SKILL.md").write_text(skill_md_content, encoding="utf-8")
    (skill_data / SKILL_ID_FILENAME).write_text(skill_name, encoding="utf-8")
    (skill_data / "tools.py").write_text("__all__ = []\n", encoding="utf-8")


SKILL_EDITOR_IMPORT_DELIVERABLES_PROMPT = """\
用户选择了「从业务成果导入」模式来创建技能。

你的任务是帮助用户从之前完成的实际工作文件中，复盘并提炼出可复用的自动化流程。

请按以下步骤引导用户：
1. 友好地欢迎用户，简要说明你可以帮他们做什么（一句话即可，不要长篇大论）
2. 请用户上传他们之前做过的工作文件，例如：Excel 表格、发票、报告、邮件截图等。告诉他们可以一次上传多个文件
3. 收到文件后，仔细分析文件内容，识别其中的工作流程和操作步骤
4. 向用户确认你理解的流程是否正确，询问是否有遗漏的步骤或需要调整的地方
5. 确认后，将流程整理为 SKILL 格式并写入 skill_data/SKILL.md

注意：
- 用通俗易懂的语言，避免技术术语
- 每次只问一个问题，不要一次性抛出太多问题
- 当你确定了技能的名称后，告诉用户你建议的技能名称"""

SKILL_EDITOR_IMPORT_DOCUMENT_PROMPT = """\
用户选择了「从流程文档导入」模式来创建技能。

你的任务是帮助用户将已有的操作手册、SOP 文档或流程说明，解析并转化为可执行的自动化流程。

请按以下步骤引导用户：
1. 友好地欢迎用户，简要说明你可以帮他们把现有的流程文档变成可自动执行的技能
2. 请用户上传他们的流程文档，例如：操作手册、SOP、工作指南、规章制度等
3. 收到文档后，逐步解析文档内容，提取出关键的操作步骤、判断条件和执行规则
4. 向用户展示你解析出的流程结构，确认是否准确
5. 确认后，将流程整理为 SKILL 格式并写入 skill_data/SKILL.md

注意：
- 用通俗易懂的语言，避免技术术语
- 如果文档中有模糊或不完整的步骤，主动向用户确认
- 当你确定了技能的名称后，告诉用户你建议的技能名称"""

SKILL_EDITOR_EXTRACT_HISTORY_PROMPT = """\
用户选择了「从历史任务提取」模式来创建技能。

你的任务是帮助用户从之前与 AI 协作完成的任务中，提取出可复用的工作流程。

请按以下步骤引导用户：
1. 友好地欢迎用户，简要说明你可以帮他们把之前和 AI 一起完成的工作保存为可复用的技能
2. 调用 ListSessions 工具获取用户近期的会话列表
3. 将会话列表以简洁的方式展示给用户（标题 + 时间），请用户选择想要提取的那次协作
4. 用户选择后，调用 GetSessionHistory 工具读取该会话的完整对话记录
5. 分析对话记录，识别其中的工作流程、关键步骤和决策点
6. 向用户确认你提取的流程是否完整和准确
7. 确认后，将流程整理为 SKILL 格式并写入 skill_data/SKILL.md

注意：
- 用通俗易懂的语言，避免技术术语
- 重点关注用户和 AI 之间多轮交互中形成的操作模式
- 当你确定了技能的名称后，告诉用户你建议的技能名称"""

SKILL_EDITOR_CREATE_SCRATCH_PROMPT = """\
用户选择了「从头创建」模式来创建技能。

你的任务是从零开始，通过对话帮助用户构建一个全新的自动化工作流程。

请按以下步骤引导用户：
1. 友好地欢迎用户，简要说明你可以帮他们从零搭建一个自动化的工作流程
2. 通过开放式提问了解用户的需求，例如：
   - "你希望自动化什么样的工作？能简单描述一下吗？"
   - "这项工作目前是你手动完成的吗？大概的步骤是怎样的？"
3. 根据用户的描述，逐步梳理出完整的流程步骤
4. 向用户确认流程是否完整，是否有特殊情况或例外需要处理
5. 确认后，将流程整理为 SKILL 格式并写入 skill_data/SKILL.md

注意：
- 用通俗易懂的语言，避免技术术语
- 每次只问一个问题，循序渐进地深入
- 当你确定了技能的名称后，告诉用户你建议的技能名称"""

SKILL_EDITOR_IMPORT_DELIVERABLES_TEMPLATE = SessionTemplate(
    id=TemplateId.SKILL_EDITOR_IMPORT_DELIVERABLES,
    title="从业务成果导入",
    default_mode=ModeId.EXECUTING,
    prompt=SKILL_EDITOR_IMPORT_DELIVERABLES_PROMPT,
    init_session=init_skill_editor_workspace,
)

SKILL_EDITOR_IMPORT_DOCUMENT_TEMPLATE = SessionTemplate(
    id=TemplateId.SKILL_EDITOR_IMPORT_DOCUMENT,
    title="从流程文档导入",
    default_mode=ModeId.EXECUTING,
    prompt=SKILL_EDITOR_IMPORT_DOCUMENT_PROMPT,
    init_session=init_skill_editor_workspace,
)

SKILL_EDITOR_EXTRACT_HISTORY_TEMPLATE = SessionTemplate(
    id=TemplateId.SKILL_EDITOR_EXTRACT_HISTORY,
    title="从历史协作提炼",
    default_mode=ModeId.EXECUTING,
    prompt=SKILL_EDITOR_EXTRACT_HISTORY_PROMPT,
    extra_tools=frozenset({"builtin:ListSessions", "builtin:GetSessionHistory"}),
    init_session=init_skill_editor_workspace,
)

SKILL_EDITOR_CREATE_SCRATCH_TEMPLATE = SessionTemplate(
    id=TemplateId.SKILL_EDITOR_CREATE_SCRATCH,
    title="从零开始创建",
    default_mode=ModeId.EXECUTING,
    prompt=SKILL_EDITOR_CREATE_SCRATCH_PROMPT,
    init_session=init_skill_editor_workspace,
)

SKILL_EDITOR_TEMPLATES: tuple[SessionTemplate, ...] = (
    SKILL_EDITOR_IMPORT_DELIVERABLES_TEMPLATE,
    SKILL_EDITOR_IMPORT_DOCUMENT_TEMPLATE,
    SKILL_EDITOR_EXTRACT_HISTORY_TEMPLATE,
    SKILL_EDITOR_CREATE_SCRATCH_TEMPLATE,
)
