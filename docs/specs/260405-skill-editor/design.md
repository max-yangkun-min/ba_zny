# 技术设计文档

## 简介

本文档描述 Skill Editor 模块的技术实现方案。核心挑战在于：如何在现有架构上优雅地支持四种不同的技能创建入口，以及如何新增历史会话读取工具。

## PR #313 重构对本次开发的影响

PR #313 的三包分层重构为本次需求提供了明确的扩展路径：

| 重构成果 | 对本次开发的帮助 |
|---------|---------------|
| **ModePolicy 机制** | 可以直接新增 `skill_editor` 模式策略，控制工具白名单，无需改动 ChatOrchestrator 的核心流程 |
| **PromptBuilder 分层** | 可以新增 prompt layer（如 `skill_editor_guidance`），按优先级自动组装，不影响现有层 |
| **ToolRegistry.subset()** | 可以按 provider 和工具名精确控制 skill_editor 模式下的可用工具集 |
| **ToolProvider 插件化** | 新增 `SessionToolProvider`（提供 ListSessions / GetSessionHistory）只需注册到 Engine，不动现有 provider |
| **SessionInfo + SessionIndex** | 可以扩展 `SessionInfo` 增加 `entry_type` 字段存储入口类型 |
| **统一 ToolCallContext** | 工具内可通过 `context.session_id` + `context.mode` 访问会话信息，实现用户隔离校验 |

**结论：** 如果没有 #313 的重构，本次需求可能需要在 God Object（engine.py 1458行）中插入大量条件分支。重构后，每个扩展点都有清晰的接口，改动局部化，互不干扰。

## 架构概览

```mermaid
graph TB
    subgraph "前端 (web)"
        Landing["落地页<br/>/studio/skills<br/>四张卡片 + 开发中列表"]
        Editor["编辑页<br/>/studio/skill-editor/:id<br/>三栏布局（复用）"]
        Header["主界面 Header<br/>「编辑技能」按钮"]
    end

    subgraph "后端 (server)"
        API["REST API<br/>POST /api/sessions<br/>（带 entry_type）"]
        Socket["Socket.IO<br/>chat:send<br/>（带 seed message）"]
    end

    subgraph "host 层"
        Engine["Engine<br/>create_session()"]
        Orchestrator["ChatOrchestrator<br/>mode → policy → tools"]
        Prompt["PromptBuilder<br/>skill_editor layer"]
        Tools["SessionToolProvider<br/>ListSessions / GetSessionHistory"]
    end

    Landing -->|"点击卡片"| API
    API -->|"返回 session_id"| Editor
    Editor -->|"自动发送 seed message"| Socket
    Header -->|"导航"| Landing
    Socket --> Orchestrator
    Orchestrator --> Prompt
    Orchestrator --> Tools
    Engine --> Orchestrator
```

## 关键设计决策

### 决策 1：种子消息注入方式

当前系统中，种子消息通过前端 `getSocket().send()` 作为普通用户消息发送，**用户可以在聊天记录中看到**。

#### 方案 A：前端 seed message（沿用现有机制）

```
前端 mount → getSocket().send(sessionId, seedMessage, "executing")
```

- 种子消息作为第一条用户消息，用户可见
- 后端无感知，不需要任何改动

**优点：**
- 实现最简单，改动最小
- 与现有机制完全一致
- 种子消息可以在历史记录中追溯

**缺点：**
- 用户能看到一段"系统指令"风格的消息，体验不够自然
- 种子消息内容暴露在聊天界面中，非技术用户可能困惑
- 无法区分"这是系统注入的"还是"用户自己发的"

#### 方案 B：后端 PromptBuilder 注入（system prompt 层）

```
SessionInfo.entry_type → ChatOrchestrator → PromptBuilder.build(skill_editor_guidance=...)
```

- 在 `_LAYER_CONFIG` 中新增 `skill_editor_guidance` 层（priority 45，cacheable=False，transient=False）
- ChatOrchestrator 在 `_build_prompt()` 中检查 session 的 entry_type，生成对应的 guidance 内容
- 种子消息作为 system prompt 的一部分，用户完全不可见

**优点：**
- 用户界面干净，没有系统指令痕迹
- AI 的第一条回复就是自然的欢迎语，体验更像 toC 产品
- 入口类型持久化在 session 元数据中，可追溯
- 提示词与前端解耦，改提示词不需要改前端代码

**缺点：**
- 需要扩展 SessionInfo 增加 entry_type 字段
- 需要修改 PromptBuilder 和 ChatOrchestrator
- 提示词作为 system prompt 的一部分，会占用每次请求的 token

#### 方案 C：混合方案（system prompt 定角色 + 前端触发空消息）

```
SessionInfo.entry_type → PromptBuilder 注入角色定义
前端 mount → getSocket().send(sessionId, "", "executing")  // 空消息触发 AI 主动回复
```

- system prompt 层定义 AI 在不同入口下的角色和引导策略
- 前端发送一条空消息（或极短消息如"开始"）触发 AI 基于 system prompt 主动发言
- 用户看到的第一条消息是"开始"或空白，AI 基于 system prompt 回复欢迎语

**优点：**
- 兼顾体验（用户不会看到长段系统指令）和简洁（不需要特殊的"不可见消息"机制）
- 提示词持久化在后端，维护方便
- AI 的引导行为由 system prompt 控制，更稳定

**缺点：**
- 用户会看到一条"开始"消息，虽然不影响体验但不够完美
- 同方案 B 一样需要扩展 SessionInfo 和 PromptBuilder

**推荐：方案 C（改进版）。** Codex 审查发现方案 B 有致命缺陷——纯 system prompt 注入无法触发首次 AI 回复，当前系统首轮对话必须由 `chat:send` 驱动。

改进版方案 C：
- **system prompt 层**注入角色引导（`skill_editor_guidance`，priority 45，non-transient）→ 每次请求都生效
- **前端 mount 时**发送一条短触发消息 `"开始"` 通过 `getSocket().send()` → 触发 AI 首次回复
- AI 基于 system prompt 中的引导策略，忽略"开始"这个字面意义，直接按角色设定输出欢迎语和引导

这样既保持提示词在后端管理（便于二次开发），又解决了首次触发问题。用户看到的第一条消息是简短的"开始"，体验可接受。

### 决策 2：session 元数据存储

需要在 session 中记录入口类型（`entry_type`），以便：
1. ChatOrchestrator 在每次 chat 时读取，注入对应的 prompt layer
2. 落地页展示「开发中技能」列表时，区分不同类型的会话

**方案：扩展 SessionInfo + SessionIndex**

在 `SessionInfo` 中新增 `entry_type: str | None` 字段，采用 `namespace:type` 前缀格式，方便按命名空间查询和未来扩展：
- `skill_editor:import_deliverables` — 从业务成果导入
- `skill_editor:import_document` — 从流程文档导入
- `skill_editor:extract_from_history` — 从历史任务提取
- `skill_editor:create_from_scratch` — 从头创建
- `None` — 普通会话

前缀 `skill_editor:` 的设计意图：
- **查询方便**：`GET /api/sessions?entry_type_prefix=skill_editor` 可获取所有 skill editor 会话
- **可扩展**：未来新增其他编辑器（如 `agent_editor:xxx`）无需改动查询逻辑
- **语义清晰**：`entry_type.startswith("skill_editor:")` 即可判断是否属于 skill editor

SessionIndex（SQLite）增加 `entry_type` 列，`create_session()` 时写入。

### 决策 3：历史会话工具的设计

#### 工具定义

**ListSessions**
```python
ToolSpec(
    name="ListSessions",
    description="列出当前用户的历史会话记录",
    parameters={
        "limit": {"type": "integer", "description": "返回数量上限", "default": 20},
        "offset": {"type": "integer", "description": "偏移量", "default": 0},
    }
)
```
返回值：会话 ID、标题（intent）、创建时间、最后更新时间，按更新时间倒序。

**GetSessionHistory**
```python
ToolSpec(
    name="GetSessionHistory",
    description="读取指定会话的对话历史",
    parameters={
        "session_id": {"type": "string", "description": "目标会话 ID", "required": True},
        "max_messages": {"type": "integer", "description": "最大消息数", "default": 50},
    }
)
```
返回值：消息列表（角色、内容、时间戳），按时间正序。包含以下条目类型：
- `user` 消息：用户的输入
- `assistant` 消息：AI 的回复
- `tool_call`：AI 调用了哪些工具（工具名 + 参数摘要）
- `tool_result`：工具返回结果（截断过长内容，保留前 500 字符）

**返回 tool_call 的原因：** 历史会话中 AI 与用户的协作过程大量依赖工具调用（如执行命令、读写文件、查询数据），如果只返回 user/assistant 文本消息，会丢失关键的操作上下文，无法完整还原协作流程并沉淀为 skill。

不返回的条目：system prompt、内部事件（planning_enter/exit 等）、原始的 LLM 请求/响应。

#### 安全设计

1. **用户隔离**：工具实现中通过 `ToolCallContext.session_id` 获取当前会话 → 查 `SessionInfo.user_id` → 验证目标会话也属于同一 `user_id`
2. **模式隔离**：通过 `SessionToolProvider` 注册到 ToolRegistry，ModePolicy 控制仅 `skill_editor` 相关的 entry_type 会话中可用（在 ChatOrchestrator 中根据 entry_type 动态 include）
3. **敏感信息过滤**：不暴露 system prompt 和内部事件；tool_result 内容过长时截断，避免上下文溢出

#### Provider 设计

将 ListSessions 和 GetSessionHistory 添加到现有 `BuiltinToolProvider`（`host/src/blade_agent/host/tool_host/builtin.py`），而非创建新 provider。

**原因（Codex 审查反馈）：**
- 若创建新 `session` provider，LLM 可见的工具名会是 `session:ListSessions`，而非需求和提示词中的 `ListSessions`。builtin provider 的工具名会自动去掉前缀
- `ToolProvider` 协议要求的是 `name` 属性而非 `namespace`，保持在 builtin 中可避免接口对接问题

**工具可见性控制：** ChatOrchestrator 中根据 `entry_type.startswith("skill_editor:")` 决定是否将这两个工具加入 scoped_registry。非 skill_editor 会话通过 `exclude_tools={"builtin:ListSessions", "builtin:GetSessionHistory"}` 排除。

**GetSessionHistory 分支处理：** 默认读取 active branch（即当前最新分支），通过可选参数 `branch_tip` 支持读取其他分支。

**GetSessionHistory 返回条目类型：** user、assistant、tool_call、tool_result、ask_user_answer。不返回：system prompt、planning_enter/exit、内部事件。tool_result 内容超过 2000 字符时截断（保留首尾各 800 字符 + 中间省略标记）。

## 前端设计

### 路由结构

```
/studio/skills              → SkillEditorLanding  (新页面，替代 SkillsPage)
/studio/skill-editor/:id    → SkillEditorPage     (在 App.tsx 顶层注册，不在 StudioPage 嵌套路由内)
/                           → AppShell            (Header 新增「编辑技能」按钮)
```

**路由归属（Codex 审查反馈）：** `/studio/skill-editor/:id` 必须在 `App.tsx` 顶层注册，不能放在 `StudioPage` 的嵌套路由中。因为 StudioPage 有兜底重定向逻辑，会把未匹配的 `/studio/*` 路由重定向到默认 tab，导致 `/studio/skill-editor/:id` 被吞掉。

移除：
- `/skill_creator` 路由
- `SkillsPage` 组件（被 SkillEditorLanding 替代）

### 落地页（SkillEditorLanding）

- 四张卡片：复用原型图设计（2×2 网格，每张卡片有主题色、AI 插画、灯泡提示）
- 卡片点击流程：
  1. 调用 `POST /api/sessions`（传入 `entry_type` 和默认 intent）
  2. **后端自动完成**：创建 session 时检测到 `entry_type` 以 `skill_editor:` 开头，自动执行 init-skill-creator 逻辑（初始化 skill_data 目录），前端无需单独调用第二个接口
  3. 导航到 `/studio/skill-editor/:session_id`

  **设计意图：** 将 skill_data 初始化逻辑内聚到后端 `create_session()` 中。未来二次开发方只需调用一个创建接口即可，不需要了解 init-skill-creator 的存在。

- 下方「开发中技能」列表：
  - 调用 `GET /api/sessions?entry_type_prefix=skill_editor` 获取所有 skill editor 类型的会话
  - **兼容旧数据（Codex 审查反馈）：** 同时兼容没有 `entry_type` 但有 `skill_data` 目录的旧会话（通过现有 `with-skill-data` 接口检测），避免迁移后旧会话从列表消失
  - 展示会话标题、创建时间、最后更新时间
  - 点击跳转到 `/studio/skill-editor/:session_id`

### 编辑页（SkillEditorPage）

- 复用 SkillCreatorPage 的三栏布局和所有子组件
- 改动点：
  - 路由参数从 `?session_id=` 改为 `/:session_id`
  - 移除 seed message 发送逻辑（改由后端 PromptBuilder 注入 system prompt）
  - 移除 `useSkillCreatorStore.getSkillInfo()` 相关逻辑（不再需要前端传递 skill name）
  - 前端只负责 UI 渲染和消息收发，所有引导逻辑由后端 system prompt 控制

### 主界面 Header

在 AppShell 的 Header 中新增「编辑技能」按钮/链接，点击导航到 `/studio/skills`。

### store 变更

- `skill-creator-store.ts`：移除 `pendingSkills`（不再需要前端暂存 skillInfo），保留 UI 状态（activeView、selectedResource 等）。可考虑重命名为 `skill-editor-store.ts`

## 后端设计

### API 变更

**POST /api/sessions（扩展）**

请求体新增可选字段：
```json
{
  "intent": "技能编辑",
  "entry_type": "skill_editor:import_deliverables"
}
```

**POST /api/sessions/:id/init-skill-creator（废弃）**

此接口的逻辑合并到 `POST /api/sessions` 中：当 `entry_type` 以 `skill_editor:` 开头时，后端自动初始化 skill_data 目录。前端不再需要单独调用此接口。

**设计意图：** 减少前端对后端内部流程的感知，简化 API 表面积。未来二次开发方只需调用 `POST /api/sessions` 即可创建完整可用的 skill editor 会话。

**GET /api/sessions（扩展）**

新增查询参数 `entry_type_prefix`，按前缀过滤会话。例如 `?entry_type_prefix=skill_editor` 返回所有 `skill_editor:*` 会话。

### PromptBuilder 扩展

`_LAYER_CONFIG` 新增：
```python
"skill_editor_guidance": (45, False, False),  # priority 45, 不 cacheable, 非 transient
```

新增方法：
```python
def build_skill_editor_guidance(self, entry_type: str) -> str:
    """根据入口类型生成技能编辑器引导提示词"""
    return _SKILL_EDITOR_PROMPTS[entry_type]
```

四种提示词定义为模块级常量 `_SKILL_EDITOR_PROMPTS: dict[str, str]`。

### ChatOrchestrator 扩展

在 `_build_prompt()` 中：
```python
session_info = self._session_manager.index.get(request.session_id)
if session_info.entry_type:
    skill_editor_guidance = self._prompt_builder.build_skill_editor_guidance(session_info.entry_type)
    # 注入到 build() 调用中
```

在 `_run_chat()` 的工具过滤中，根据 `entry_type` 前缀精确控制：
```python
# 非 skill_editor 会话排除历史工具
if not (session_info.entry_type or "").startswith("skill_editor:"):
    exclude_tools.update({"builtin:ListSessions", "builtin:GetSessionHistory"})
```

**注意：** 判断条件是 `entry_type.startswith("skill_editor:")`，不是 `entry_type is not None`，避免未来其他 entry_type（如 `agent_editor:xxx`）误拿到历史工具。

## 需要修改的文件清单

### 后端

| 文件 | 改动 |
|------|------|
| `host/src/blade_agent/host/sessions/index.py` | SessionInfo 增加 entry_type 字段，SessionIndex 增加 entry_type 列 |
| `host/src/blade_agent/host/sessions/manager.py` | create_session() 接受 entry_type 参数 |
| `host/src/blade_agent/host/orchestrator/prompt.py` | 新增 skill_editor_guidance layer + 四种提示词常量 |
| `host/src/blade_agent/host/orchestrator/chat.py` | _build_prompt() 和 _run_chat() 中根据 entry_type 注入 prompt 和 tools |
| `host/src/blade_agent/host/tool_host/builtin.py` | 新增 ListSessions / GetSessionHistory 工具 |
| `host/src/blade_agent/host/engine.py` | create_session() 传递 entry_type，注册 SessionToolProvider |
| `server/src/blade_agent/server/routes/sessions.py` | create_session 接受 entry_type，init-skill-creator 调整，sessions 列表支持 entry_type 过滤 |

### 前端

| 文件 | 改动 |
|------|------|
| `web/apps/web/src/App.tsx` | 路由调整：移除 /skill_creator，新增 /studio/skill-editor/:id |
| `web/apps/web/src/components/studio/skills/SkillsPage.tsx` | **重写**为 SkillEditorLanding（四卡片 + 开发中列表） |
| `web/apps/web/src/pages/SkillCreatorPage.tsx` | 重构为 SkillEditorPage，移除 seed message 逻辑 |
| `web/apps/web/src/stores/skill-creator-store.ts` | 移除 pendingSkills，重命名 |
| `web/packages/core/src/api/sessions.ts` | createSession 接受 entry_type 参数 |
| `web/packages/core/src/schemas/session.ts` | SessionInfo schema 增加 entry_type 字段 |
| `web/apps/web/src/components/runtime/Header.tsx`（或类似） | 新增「编辑技能」按钮 |

### 移除

| 文件 | 原因 |
|------|------|
| `/skill_creator` 路由注册 | 被 /studio/skill-editor/:id 替代 |
| SkillsPage 中的「新建技能」对话框 | 被四卡片入口替代 |

## 测试策略

1. **单元测试**：SessionToolProvider 的用户隔离校验、PromptBuilder skill_editor_guidance 层的正确注入
2. **集成测试**：从创建 session（带 entry_type）→ chat:send → 验证 AI 收到的 system prompt 包含对应入口的引导词
3. **前端测试**：四张卡片点击 → 创建会话 → 正确导航到编辑页
4. **安全测试**：ListSessions / GetSessionHistory 的跨用户访问拒绝

## 安全考虑

- ListSessions / GetSessionHistory 必须校验 user_id 一致性，防止越权读取他人会话
- GetSessionHistory 返回 user/assistant/tool_call/tool_result/ask_user_answer，不暴露 system prompt 和内部事件
- 这两个工具仅在 `entry_type.startswith("skill_editor:")` 的会话中可用，普通对话和其他类型会话无法调用
- `POST /api/sessions` 自动初始化 `skill_data` 失败时，应清理已创建的 session 记录（回滚），避免留下不可用的脏会话
