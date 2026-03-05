# 技术设计：TUI 框架迁移至 Textual

## 架构概览

```
┌─────────────────────────────────────────────────┐
│  Textual App (AgentApp)                         │
│  ┌───────────────────────────────────────────┐  │
│  │  ChatView (VerticalScroll)                │  │
│  │  ┌─────────────────────────────────────┐  │  │
│  │  │ UserMessage (Static)                │  │  │
│  │  │ AssistantMessage (Markdown)         │  │  │
│  │  │ ToolCallBlock (Collapsible)         │  │  │
│  │  │ SystemNotice (Static)               │  │  │
│  │  │ ...                                 │  │  │
│  │  └─────────────────────────────────────┘  │  │
│  └───────────────────────────────────────────┘  │
│  ┌───────────────────────────────────────────┐  │
│  │  PromptInput (TextArea)                   │  │
│  └───────────────────────────────────────────┘  │
│  ┌───────────────────────────────────────────┐  │
│  │  StatusBar (Footer)                       │  │
│  │  session: abc123 | model: gpt-4o | ...    │  │
│  └───────────────────────────────────────────┘  │
└─────────────────────────────────────────────────┘
```

## 技术选型

| 项目 | 旧方案 | 新方案 |
|------|--------|--------|
| UI 框架 | prompt_toolkit + rich | Textual |
| 输入 | PromptSession (prompt_toolkit) | TextArea (Textual) |
| 输出/流式 | rich Console + Live | Textual Markdown widget + mount/update |
| 样式 | ANSI escape (theme.py) | Textual CSS (.tcss) |
| 命令补全 | SlashCompleter (prompt_toolkit) | 输入框内解析 `/` 前缀 |
| 布局 | 无（纯 print 流） | Textual 组件树 + CSS Grid/Flex |

## 核心组件设计

### 1. AgentApp (App)

主 App 类，继承 `textual.app.App`：

- `compose()`: 布局 ChatView + PromptInput + StatusBar
- `on_mount()`: 初始化 Engine，创建 session
- 管理全局状态：当前 session_id、engine 引用
- 绑定快捷键：ESC (中断)、Ctrl+C (退出)

### 2. ChatView (VerticalScroll)

聊天消息容器，可滚动：

- 动态 mount 子 widget（UserMessage、AssistantMessage、ToolCallBlock 等）
- 自动滚动到底部（新消息时）
- 支持手动向上滚动查看历史

### 3. 消息 Widget

- **UserMessage**: Static widget，显示用户输入，带 `>` 前缀样式
- **AssistantMessage**: Markdown widget，支持流式 update
- **ToolCallBlock**: Collapsible widget，标题显示工具名+摘要，展开显示完整参数和结果
- **SystemNotice**: Static widget，用于系统消息（session 创建、compaction、error 等）

### 4. PromptInput (TextArea)

输入组件：

- 多行输入（Enter 换行，Ctrl+Enter / Cmd+Enter 提交）
- `/` 命令检测和执行
- 提交时 disable，agent 完成后 re-enable
- placeholder 提示文字

### 5. StatusBar (Static)

底部状态栏：

- 左侧：session ID、model 名称
- 右侧：运行状态（idle/running）、background task 数量
- verbose 模式额外显示 token 用量

## 事件桥接

核心设计：Engine 的 EventHandler → Textual Message。

```python
class TextualEventBridge(EventHandler):
    """将 Engine Event 转为 Textual post_message"""

    def __init__(self, app: AgentApp):
        self._app = app

    def on_event(self, event: Event) -> None:
        # 从任意线程安全地发送消息到 Textual
        self._app.call_from_thread(
            self._app.post_message,
            AgentEvent(event)
        )
```

AgentApp 在 `on_agent_event` handler 中根据 event.type 分发处理：

- `llm:content:delta` → 更新当前 AssistantMessage
- `llm:tool_call:created` → 新增 ToolCallBlock
- `tool:result:done` → 更新对应 ToolCallBlock
- `chat:start/end` → 切换运行状态
- `system:error` → 显示 SystemNotice
- 其他事件 → 对应 SystemNotice 或状态栏更新

## 流式输出

LLM 响应流式展示方案：

1. `chat:start` → mount 新的 AssistantMessage widget
2. `llm:content:delta` → 追加文本到 buffer，定期调用 `widget.update(buffer)` 刷新 Markdown 渲染
3. `llm:content:done` → 最终刷新

**性能考虑**：Textual 的 Markdown widget 每次 update 都会重新解析，因此：
- 使用去抖（debounce）策略，每 100-200ms 刷新一次
- 或者在流式期间使用 Static widget（纯文本），流结束后替换为 Markdown widget

## 异步集成

Engine.chat() 是 async 函数，需要在 Textual 的 worker 中运行：

```python
@work(exclusive=True)
async def run_chat(self, message: str) -> None:
    response = await self.engine.chat(self.session_id, message)
    # 事件已通过 EventBridge 实时展示
    # response 仅用于最终确认
```

ESC 中断：
- Textual 捕获 ESC 按键 → 调用 `engine.stop()`
- agent_loop 被取消 → 发出 `chat:end` 事件 → UI 恢复输入状态

## Slash 命令

在 PromptInput 的提交 handler 中检测 `/` 前缀：

```python
async def on_submit(self, text: str):
    if text.startswith("/"):
        await self.handle_command(text)
    else:
        await self.run_chat(text)
```

命令实现从 commands.py 迁移，输出改为 mount widget 到 ChatView（而不是 print）。

## 样式管理

使用 Textual CSS（.tcss 文件）管理所有样式：

```css
/* agent.tcss */
ChatView {
    height: 1fr;
}
PromptInput {
    height: auto;
    max-height: 10;
    dock: bottom;
}
UserMessage {
    color: $text;
    background: $surface;
    margin: 0 0 1 0;
}
AssistantMessage {
    margin: 0 0 1 0;
}
ToolCallBlock {
    color: $text-muted;
}
StatusBar {
    dock: bottom;
    height: 1;
    background: $primary-background;
}
```

## 文件结构变更

```
tui/src/blade_agent/tui/
  __init__.py          # 不变
  __main__.py          # 不变（入口）
  app.py               # 重写：AgentApp (Textual App)
  widgets/
    __init__.py
    chat_view.py       # ChatView 容器
    messages.py        # UserMessage, AssistantMessage, ToolCallBlock, SystemNotice
    prompt_input.py    # PromptInput 输入框
    status_bar.py      # StatusBar 状态栏
  commands.py          # 改造：输出方式从 print 改为返回值
  event_bridge.py      # 新增：EventHandler → Textual Message 桥接
  event_logger.py      # 不变
  agent.tcss           # 新增：Textual CSS
  theme.py             # 删除（被 tcss 替代）
  display.py           # 删除（被 event_bridge + widgets 替代）
```

## 依赖变更

```toml
# tui/pyproject.toml
dependencies = [
    "blade-agent-core",
    "textual>=1.0.0",
    # 移除: prompt-toolkit, rich (Textual 内置 rich 渲染)
]
```

## 测试策略

- Textual 提供 `App.run_test()` pilot API，可编写自动化 UI 测试
- 事件桥接可单独单测（mock App，验证 post_message 调用）
- 命令层可独立测试（输入 → 输出文本）
- 手动测试：流式输出、ESC 中断、CJK 输入、多 session 切换

## 迁移风险

1. **Markdown 流式性能**：Textual Markdown widget 每次 update 重新解析，长消息可能有延迟。缓解：流式期间用 Static，结束后替换为 Markdown。
2. **多列 fork 展示**：现有实现用 rich Live table 做多列。Textual 中需要用 Horizontal 容器动态布局，可能更复杂。第一版可先用顺序展示，后续迭代。
3. **TTY raw mode 冲突**：现有 ESC 检测用 tty raw mode。Textual 自己管理终端模式，ESC 处理需要改为 Textual 的 key binding。
