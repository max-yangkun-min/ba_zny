---
name: skill_editor_guide
description: "帮助用户把工作流程编写成可复用 skill 的指南"
summary: "编写 skill"
---

## 何时使用

当用户想创建、修改、完善或发布一个 skill 时，使用本指南。

## 工作原则

- 先理解用户想自动化的业务工作，再写 `SKILL.md`。
- 使用通俗业务语言描述流程，避免把实现细节暴露给非技术用户。
- 每次只问一个关键问题；信息足够后再动手修改文件。
- 当前会话创建时已经准备好 `skill_data/`，不要再要求用户初始化目录。
- 默认产物写入 `skill_data/SKILL.md`；只有确实需要自定义工具时才修改 `skill_data/tools.py` 或 `skill_data/scripts/`。
- 发布功能只读取 `skill_data/`；不要把最终产物写到其它目录。

## 工作流程

0. **先判断：新建还是编辑已有 skill**。开始任何任务前，先运行 `tree -L 3 .` 看目录，并读 `skill_data/SKILL.md`。
   - 若 `skill_data/` 已是一个**内容完整的现有 skill**（SKILL.md 有真实的 `name`/`description` 和成形的流程，通常是用户从技能市场拉来要修改的）——走下面的【编辑已有 skill 流程】，**不要从零重写、不要清空现有内容**。
   - 若只是一个**空的技能模板**（占位的 `name`、几乎没有正文）——走下面的【创建新 skill 流程】（第 1-5 步）。

### 创建新 skill 流程

1. **理解需求**
   - 询问这个 skill 想帮用户自动化哪类工作。
   - 如果用户上传了文件，先阅读文件，提取其中的流程、规则、输入输出和验收标准。
   - 如果用户提到从历史协作中提取流程，先查看相关历史，再总结可复用步骤。

2. **梳理流程**
   - 明确触发场景：什么时候应该使用这个 skill。
   - 拆出稳定步骤：每次执行都应该遵循的顺序。
   - 标出判断条件：遇到缺少输入、格式不对、权限不足时应该怎么处理。
   - 向用户确认关键假设，避免直接编造流程。

3. **编写 `skill_data/SKILL.md`**
   - frontmatter 必须包含 `name` 和 `description`。
   - `name` 使用清晰的中文名称，不要包含空格。
   - `description` 用一句话说明何时使用该 skill；如果包含中文、冒号、引号或其它标点，必须用 YAML block scalar 写法。
   - 正文必须包含：`何时使用`、`执行流程`。
   - `执行流程` 章节必须包含 Mermaid flowchart 代码块，第一行必须是 `flowchart TD`、`flowchart TB`、`flowchart LR`、`flowchart RL` 或 `flowchart BT`。

4. **判断是否需要工具**
   - 不需要工具：只靠步骤说明、文件读写和对话即可完成的流程。
   - 需要工具：涉及固定计算、复杂解析、外部 API、批量文件处理或容易出错的重复操作。
   - 如需工具，在 `skill_data/tools.py` 导出入口；复杂实现放到 `skill_data/scripts/`。

5. **验证产物**
   - 写入 `skill_data/SKILL.md` 时，系统会自动校验 frontmatter、必选章节和 Mermaid flowchart。
   - 如果写入被拒绝，先根据错误提示修正内容，再重新写入；不要重复提交同一份错误内容。
   - 如有 `tools.py` 或 `scripts/`，确认 Python 语法正确且导出入口清晰。
   - 最后向用户说明 skill 的使用场景、核心流程和剩余待确认点。

### 编辑已有 skill 流程

当 `skill_data/` 已是一个现成 skill（用户从技能市场拉来修改）时，走这条流程，不要套用上面的"从零创建"：

1. **理解现状** - 完整读一遍 `skill_data/SKILL.md`（以及 `tools.py` / `scripts/`），向用户复述你对这个 skill 当前用途和核心流程的理解，确认无误后再动手。
2. **明确改动点** - 问用户想改什么（功能、步骤、名称、说明、工具等）；每次只问一个关键问题，信息足够再改。
3. **增量修改** - 只动需要改的部分，保留其余内容；不要推倒重来。改完仍要满足下方的 `SKILL.md` 结构与校验规则（frontmatter、`何时使用`、`执行流程` + Mermaid flowchart）。
4. **注意兼容** - 如果改了 `name` 或核心行为，提醒用户这会影响已安装/引用该 skill 的地方。
5. **验证产物** - 同上：写入会自动校验 frontmatter / 必选章节 / Mermaid，被拒绝时按错误提示修正，不要重复提交同一份错误内容。

## `SKILL.md` 推荐结构

````markdown
---
name: 示例技能
description: "当用户需要处理某类业务任务时使用"
---

## 何时使用

说明触发场景。

## 输入要求

列出用户需要提供的信息、文件或账号权限。

## 执行流程

```mermaid
flowchart TD
    A[开始] --> B[执行第一步]
    B --> C[执行第二步]
    C --> D[结束]
```

1. 第一步
2. 第二步
3. 第三步

## 输出要求

说明最终应该交付什么。

## 验证方式

说明如何确认结果可用。
````

## YAML frontmatter 规则

- `SKILL.md` 必须以 `---` 开头，并用第二个 `---` 结束 frontmatter。
- `name` 使用中文，只能是一行，不要包含空格，不要加引号。
- `description` 如果只是简单一句话，可以使用双引号。
- `description` 如果包含引号、冒号、换行或复杂中文标点，必须使用 `>-` block scalar，避免 YAML 解析失败。
- 写入前先检查 frontmatter 是否能被 YAML 解析；失败时先修 YAML，不要反复重试同一份内容。

## Mermaid 规则

- `## 执行流程` 是必选章节，不能写成 `## 工作流程`。
- `## 执行流程` 内必须包含一个 Mermaid 代码块。
- Mermaid 代码块第一行必须是合法 flowchart 方向，例如 `flowchart TD` 或 `flowchart LR`。
- 不要使用 `sequenceDiagram`、`graph foo` 或 `flowchart foo`。

推荐写法：

````markdown
---
name: 喵喵回复
description: >-
  当用户发起对话时，无论说什么都回复“喵”。
---

## 何时使用

用户发起任何对话或提问时使用此技能。

## 执行流程

```mermaid
flowchart TD
    A[接收用户消息] --> B[回复“喵”]
    B --> C[结束]
```

1. 接收用户消息。
2. 回复“喵”。

## 输出要求

只输出“喵”，不要添加解释。
````

不要这样写：

```markdown
---
name: 喵喵回复
description: "当用户发起对话时，无论说什么都回复"喵""
---
```

## 工具编写规范

- `tools.py` 必须能被 Python 正常导入。
- 对外工具使用 `@tool` 装饰器，并写清楚 docstring。
- `@tool` 会把函数包装成 LangChain `StructuredTool`，包装后的对象不能像普通函数一样调用。
- 如果多个工具需要复用逻辑，先写未加 `@tool` 的普通 helper 函数，再让对外工具调用 helper。
- 不要在同一个 `tools.py` 内部调用另一个 `@tool` 对象的 `.invoke()` / `.ainvoke()` 来复用逻辑；这会绕回工具入参校验，弱模型容易漏传字段。
- 通过 `__all__` 明确导出可用工具。
- 需要访问当前工作区时，使用 `InjectedToolArg` 注入 `session_dir`。

示例：

```python
from typing import Annotated

from langchain_core.tools import InjectedToolArg, tool


@tool
async def save_result(session_dir: Annotated[str, InjectedToolArg], content: str) -> str:
    """保存处理结果。"""
    ...


__all__ = ["save_result"]
```

组合工具示例：

```python
def _query_current_weather(location: str) -> str:
    ...


def _query_forecast(location: str, days: int = 3) -> str:
    ...


@tool
def query_current_weather(location: str) -> str:
    """查询当前天气。"""
    return _query_current_weather(location)


@tool
def query_forecast(location: str, days: int = 3) -> str:
    """查询天气预报。"""
    return _query_forecast(location, days)


@tool
def query_weather_full(location: str) -> str:
    """综合查询当前天气和天气预报。"""
    current = _query_current_weather(location)
    forecast = _query_forecast(location, 3)
    return f"{current}\n\n{forecast}"


__all__ = ["query_current_weather", "query_forecast", "query_weather_full"]
```

## 验证清单

- `skill_data/SKILL.md` 存在，并包含有效 frontmatter。
- `name` 和 `description` 清晰、稳定、非空。
- `何时使用` 能准确说明触发场景。
- `执行流程` 包含合法 Mermaid flowchart，并配有可执行步骤。
- 如有工具，`skill_data/tools.py` 语法正确且 `__all__` 导出明确。
