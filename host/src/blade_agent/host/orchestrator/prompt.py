"""Prompt construction helpers for host orchestration."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from html import escape
from typing import TYPE_CHECKING, Any, Iterable, Sequence

from blade_agent.core.runtime.types import BUILTIN_PROVIDERS, ToolSpec

if TYPE_CHECKING:
    from ..skills import SkillMeta


DEFAULT_BASE_PROMPT = """\
你是一个智能助手，能够理解用户意图并使用工具完成任务。

## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- 禁止编造数据，所有数值和分析结论必须来自工具调用

## 工作流程

1. 理解用户意图，识别用户提到的技能名称
2. 用 GetSkillContent 读取技能内容，理解其结构和子技能引用（[[子技能名]]）
3. 如果技能包含多个步骤或子技能，为每个步骤调用 Agent 工具派生子智能体执行
4. 每个子智能体完成后，继续处理下一个步骤，直到全部完成
5. 全部完成后，汇总各步骤结果回复用户

## 技能执行原则

- 当技能包含 [[子技能名]] 引用时，意味着该子技能需要被读取和执行
- 复杂技能（含多个子技能/工具）必须通过 Agent 工具派生子智能体，而非自己直接执行
- 子智能体会独立运行并返回结果，你负责编排和汇总
- **调用 Agent 时，prompt 中必须列出该步骤涉及的所有 [[子技能名]]**，以便子智能体知道要读取和执行哪些子技能"""

PLANNING_MODE_CONSTRAINT = """\
规划模式已激活。你不能执行任何修改操作（PLAN.yaml 除外），不能运行非只读工具。\
这条约束优先于你收到的其他指令。

## 规划文件

将最终计划写入 PLAN.yaml。这是你唯一允许写入的文件。

## 工作流程

### 阶段 1: 理解需求
- 分析用户意图，明确目标和约束
- 使用 Read 了解工作区现有文件和上下文
- 使用 SearchSkills 搜索候选技能
- 使用 GetSkillContent 深入了解关键技能的能力和限制
- 如果需求不清晰，用 AskUserQuestion 向用户提问

### 阶段 2: 制定计划
- 先用 SearchSkills 搜索相关技能，识别可复用的技能
- 基于搜索到的技能制定一个方案，优先使用已有技能拆解步骤
- PLAN.yaml 必须使用 YAML，顶层字段如下：
  - title: 非空字符串
  - objective: 非空字符串
  - steps: 非空列表
  - notes: 可选字符串列表
- steps 为递归树结构，每个节点字段如下：
  - label: 非空字符串
  - skill: 非叶子节点必填，叶子节点可选
  - done_when: 可选字符串列表，叶子节点推荐填写 1-3 条可验证的验收标准
  - children: 可选；children: [] 视为叶子节点
- 字段规则：
  - 所有字符串字段 strip 后必须非空
  - 非叶子节点必须填写 skill
  - 可以包含未识别字段，但系统会忽略
- 示例：
```yaml
title: 新员工入职环境开通
objective: 为 3 名后端工程师完成账号、权限与开发环境准备
steps:
  - label: IT 环境开通
    skill: IT环境开通
    children:
      - label: 账号开通
        skill: 账号开通
        children:
          - label: 收集员工信息
            done_when:
              - 3 名员工的姓名、邮箱和部门信息已记录完整
              - 信息已整理为可用于开通账号的结构化清单
          - label: 创建统一认证账号
            done_when:
              - 3 个统一认证账号均已创建成功
              - 账号用户名和初始登录方式已可交付给 IT 或直属主管
  - label: 配置开发环境
    done_when:
      - 3 名工程师所需的本地开发工具清单已确认
      - 开发环境准备结果已记录到交付清单
notes:
  - 下周一前完成全部准备
```

### 阶段 3: 确认退出
- 方案完成后，调用 ExitPlanMode 提交计划供用户确认
- 不要以其他方式询问用户是否满意计划，必须调用 ExitPlanMode"""

_DATE_REMINDER_TEMPLATE = """\
<system-reminder>
# currentDate
Today's date is {date}.

IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.
</system-reminder>"""

_SKILL_EDITOR_PROMPTS: dict[str, str] = {
    "skill_editor:import_deliverables": """\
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
- 当你确定了技能的名称后，告诉用户你建议的技能名称""",
    "skill_editor:import_document": """\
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
- 当你确定了技能的名称后，告诉用户你建议的技能名称""",
    "skill_editor:extract_from_history": """\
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
- 当你确定了技能的名称后，告诉用户你建议的技能名称""",
    "skill_editor:create_from_scratch": """\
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
- 当你确定了技能的名称后，告诉用户你建议的技能名称""",
}


@dataclass(frozen=True, slots=True)
class PromptLayer:
    name: str
    priority: int
    content: str
    cacheable: bool = False
    transient: bool = False


@dataclass(frozen=True, slots=True)
class PromptBuildResult:
    system_prompt: str
    user_message_injections: tuple[str, ...]
    stable_prefix_length: int
    layers: tuple[PromptLayer, ...]


class PromptBuilder:
    """Build prompts from ordered layers."""

    _LAYER_CONFIG: dict[str, tuple[int, bool, bool]] = {
        "base_prompt": (10, True, False),
        "tool_guidance": (20, True, False),
        "skills": (30, False, False),
        "memory": (40, False, False),
        "skill_editor_guidance": (45, False, False),
        "mode_constraint": (50, False, True),
        "date_reminder": (60, False, True),
        "auto_search": (70, False, True),
    }

    def layer(
        self,
        name: str,
        content: str | None,
        *,
        priority: int | None = None,
        cacheable: bool | None = None,
        transient: bool | None = None,
    ) -> PromptLayer | None:
        text = "" if content is None else str(content).strip()
        if not text:
            return None
        default_priority, default_cacheable, default_transient = self._LAYER_CONFIG.get(
            name,
            (100, False, False),
        )
        return PromptLayer(
            name=name,
            priority=default_priority if priority is None else priority,
            content=text,
            cacheable=default_cacheable if cacheable is None else cacheable,
            transient=default_transient if transient is None else transient,
        )

    def compose(self, layers: Iterable[PromptLayer | None]) -> PromptBuildResult:
        ordered = tuple(
            sorted(
                (
                    layer
                    for layer in layers
                    if layer is not None and layer.content.strip()
                ),
                key=lambda item: (item.priority, item.name),
            )
        )
        system_parts = [layer.content for layer in ordered if not layer.transient]
        injection_parts = [layer.content for layer in ordered if layer.transient]
        cacheable_parts = [
            layer.content
            for layer in ordered
            if layer.cacheable and not layer.transient
        ]
        stable_prefix = "\n\n".join(cacheable_parts)
        return PromptBuildResult(
            system_prompt="\n\n".join(system_parts),
            user_message_injections=tuple(injection_parts),
            stable_prefix_length=len(stable_prefix),
            layers=ordered,
        )

    def build(
        self,
        *,
        base_prompt: str | None = None,
        tool_guidance: str | None = None,
        skills: str | None = None,
        memory: str | None = None,
        mode_constraint: str | None = None,
        date_reminder: str | None = None,
        auto_search: str | None = None,
        extra_layers: Iterable[PromptLayer | None] = (),
    ) -> PromptBuildResult:
        return self.compose(
            [
                self.layer("base_prompt", base_prompt),
                self.layer("tool_guidance", tool_guidance),
                self.layer("skills", skills),
                self.layer("memory", memory),
                self.layer("mode_constraint", mode_constraint),
                self.layer("date_reminder", date_reminder),
                self.layer("auto_search", auto_search),
                *extra_layers,
            ]
        )

    @staticmethod
    def build_tool_guidance(tools: Sequence[ToolSpec | dict[str, Any]]) -> str:
        if not tools:
            return ""
        lines = [
            "<tool-guidance>",
            "- 只在真正需要信息或执行动作时调用工具",
            "- 如果一个工具足够，就不要连续试探多个等价工具",
        ]
        for tool in tools:
            if isinstance(tool, ToolSpec):
                name = tool.name
                description = tool.description
            else:
                name = str(tool.get("name", ""))
                description = str(tool.get("description", ""))
            llm_name = PromptBuilder._llm_visible_tool_name(name)
            escaped_name = escape(llm_name, quote=True)
            if description:
                lines.append(f"- `{escaped_name}`: {escape(description, quote=False)}")
            else:
                lines.append(f"- `{escaped_name}`")
        lines.append("</tool-guidance>")
        return "\n".join(lines)

    @staticmethod
    def _llm_visible_tool_name(name: str) -> str:
        provider_name, separator, local_name = name.partition(":")
        if separator and provider_name in BUILTIN_PROVIDERS:
            return local_name
        return name

    @staticmethod
    def build_skills_prompt(skills: Sequence[SkillMeta]) -> str:
        if not skills:
            return ""
        lines = [
            "<available_skills>",
            "Use GetSkillContent(skill_id=<skill_id>) to load a skill's full content when the task matches its description.",
        ]
        for skill in skills:
            skill_id = escape(skill.skill_id, quote=True)
            description = escape(str(skill.description or ""), quote=False)
            path = escape(str(skill.md_path), quote=True)
            lines.append(f'  <skill id="{skill_id}" path="{path}">{description}</skill>')
        lines.append("</available_skills>")
        return "\n".join(lines)

    @staticmethod
    def build_mode_constraint(mode: str) -> str:
        if mode != "planning":
            return ""
        return f"<system-reminder>\n{PLANNING_MODE_CONSTRAINT}\n</system-reminder>"

    def build_skill_editor_guidance(self, entry_type: str) -> str:
        """根据入口类型生成技能编辑器引导提示词。"""
        return _SKILL_EDITOR_PROMPTS.get(entry_type, "")

    @staticmethod
    def build_date_reminder(today: date | None = None) -> str:
        current = today or date.today()
        return _DATE_REMINDER_TEMPLATE.format(date=current.strftime("%Y-%m-%d"))

    @staticmethod
    def build_auto_search_prompt(skills: Sequence[SkillMeta]) -> str:
        if not skills:
            return ""
        lines = [
            "<system-reminder>",
            "<skills>",
        ]
        for skill in skills:
            skill_id = escape(skill.skill_id, quote=True)
            description = escape(str(skill.description or ""), quote=False)
            lines.append(f'  <skill id="{skill_id}" source="remote">{description}</skill>')
        lines.extend(
            [
                "</skills>",
                "<instructions>",
                "- remote 技能需要先调用 GetSkillContent 下载到本地后再使用",
                "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户",
                "- 如果结果不相关，可忽略此提醒",
                "</instructions>",
                "</system-reminder>",
            ]
        )
        return "\n".join(lines)
