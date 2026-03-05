# 需求文档：TUI 框架迁移至 Textual

## 简介

将 TUI 模块的 UI 框架从 prompt_toolkit + rich 迁移至 Textual，以获得更好的布局能力、组件化架构和用户体验。核心 Engine 的事件驱动架构保持不变，仅替换 UI 层。

参考项目：[toad](https://github.com/batrachianai/toad) — Textual 作者搭建的 AI agent TUI 应用。

## 需求

### 需求 1 - 功能对等

**用户故事：** 作为现有用户，我希望迁移后的 TUI 保留所有已有功能，以便迁移是无损的。

#### 验收标准

1. 系统应该支持交互式 REPL 模式（多轮对话）和单次 prompt 模式（`--prompt` 参数）
2. 系统应该支持所有现有 slash 命令：`/new`, `/switch`, `/rewind`, `/resume`, `/list`, `/status`, `/skills`, `/skill`, `/help`, `/quit`
3. 系统应该支持通过 ESC 键中断正在运行的 agent loop
4. 系统应该支持 LLM 响应的实时流式展示
5. 系统应该展示 tool call 信息（工具名、参数摘要、执行结果）
6. 系统应该展示 agent loop 各阶段事件（plan、skill、compaction、background task 等）
7. 系统应该支持 verbose 模式（`--verbose/-v`）展示完整参数、token 用量、延迟
8. 系统应该支持 CJK（中日韩）字符输入
9. 系统应该保留命令行参数：`--workspace`, `--skills`, `--model`, `--prompt`, `--debug`, `--verbose`
10. 系统应该支持 Double Ctrl+C 退出

### 需求 2 - 改进的布局与交互

**用户故事：** 作为用户，我希望 TUI 有更好的视觉布局和交互体验，充分利用 Textual 的能力。

#### 验收标准

1. 系统应该使用 Textual 的组件化布局，将聊天区域和输入区域分离
2. 聊天区域应该支持滚动浏览历史消息
3. 输入区域应该支持多行编辑
4. 系统应该有状态栏/底部栏展示当前 session、model 信息
5. 系统应该使用 Textual CSS 进行样式管理
6. Tool call 展示应该可折叠，避免长输出污染聊天区域

### 需求 3 - 架构解耦

**用户故事：** 作为开发者，我希望 TUI 层与 core 层的耦合方式保持清晰，便于维护。

#### 验收标准

1. TUI 应该仅通过 Engine 的公开 API 和 EventHandler 协议与 core 交互
2. EventHandler 的实现应该将事件转化为 Textual Message 或直接更新 widget
3. event_logger.py 和 MultiEventHandler 应该继续工作
4. theme.py 的 ANSI 主题系统应被 Textual CSS 替代，不再需要
