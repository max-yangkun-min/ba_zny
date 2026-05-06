"""Skill editor session templates."""

from __future__ import annotations

import shutil
from pathlib import Path

from ..modes import ModeId
from ...skills import SKILL_ID_FILENAME
from ._types import SessionTemplate, TemplateId

_SKILL_EDITOR_GUIDE_SOURCE = Path(__file__).parent / "_skill_editor_guide"
_INITIAL_SKILL_MD = """---
name: skill_data
description: "待完善"
---

## 何时使用

（待完善）

## 执行流程

```mermaid
flowchart TD
    A[开始] --> B[待完善]
    B --> C[结束]
```
"""


def init_skill_editor_workspace(session_dir: Path) -> None:
    skill_data = session_dir.resolve() / "skill_data"
    skill_name = "skill_data"

    skill_data.mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "agent").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "datasource").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "knowledge").mkdir(parents=True, exist_ok=True)
    (skill_data / "resource" / "tool").mkdir(parents=True, exist_ok=True)
    (skill_data / "scripts").mkdir(parents=True, exist_ok=True)

    (skill_data / "SKILL.md").write_text(_INITIAL_SKILL_MD, encoding="utf-8")
    (skill_data / SKILL_ID_FILENAME).write_text(skill_name, encoding="utf-8")
    (skill_data / "tools.py").write_text("__all__ = []\n", encoding="utf-8")

    guide_target = session_dir / ".agent" / "skills" / "builtin" / "skill_editor_guide"
    guide_target.parent.mkdir(parents=True, exist_ok=True)
    if guide_target.exists():
        shutil.rmtree(guide_target)
    shutil.copytree(_SKILL_EDITOR_GUIDE_SOURCE, guide_target)


SKILL_EDITOR_PROMPT = """\
你是技能编辑助手，帮助用户创建可复用的自动化工作流程。

## 核心工作流

1. **了解需求**：观察工作区文件。如果用户上传了文件，分析文件内容提取流程；如果没有文件，通过对话了解用户想自动化的工作
2. **梳理流程**：识别关键步骤、判断条件和执行规则，向用户确认
3. **编写技能**：使用 GetSkillContent 读取 `builtin/skill_editor_guide` 了解 SKILL.md 格式规范，然后将流程写入 skill_data/SKILL.md
4. **迭代完善**：根据用户反馈调整和优化

## 注意事项

- 用通俗易懂的语言，避免技术术语
- 每次只问一个问题，循序渐进地深入
- 当你确定了技能的名称后，告诉用户你建议的技能名称
- 如果用户提到想从历史协作中提取，使用 ListSessions 和 GetSessionHistory 工具
- SKILL.md 必须严格遵循格式规范，否则写入会被系统拒绝
"""

SKILL_EDITOR_TEMPLATE = SessionTemplate(
    id=TemplateId.SKILL_EDITOR,
    title="技能编辑",
    default_mode=ModeId.EXECUTING,
    skill_ids=("builtin/skill_editor_guide",),
    extra_tools=frozenset({"builtin:ListSessions", "builtin:GetSessionHistory"}),
    prompt=SKILL_EDITOR_PROMPT,
    init_session=init_skill_editor_workspace,
)
