# 需求文档：通用协同编辑模块

## 简介

将当前 skill_creator 中的文件编辑功能抽取为一个**通用的、与业务无关的协同编辑模块**，实现 Agent 与人在远程文档上的流畅协作。模块需具备：WYSIWYG Markdown 编辑器、Agent 感知人工编辑、选区引用到聊天等核心能力。skill_creator 作为第一个消费者集成该模块。

### 现状分析

**当前痛点**：
- 编辑器是纯文本 textarea，无 Markdown 预览或所见即所得能力
- Agent 不知道用户手动编辑了什么，协作割裂
- 编辑器和聊天面板之间无法引用/跳转，交互不连贯
- 文件变更通知机制已存在（`workspace:changed` → `refreshFiles`），但仅用于刷新编辑器内容，未通知 Agent

**可复用的基础**：
- ChatInput 已使用 TipTap，有 `@` 文件引用和 `/` 技能调用
- editor-store 已有文件管理（打开/关闭/dirty 追踪/刷新）
- SocketBridge 已处理 `workspace:changed` 和 `artifact:created/updated` 事件
- core/runtime/events.py 提供类型化事件系统

### 参考项目

参考 `playground/writer` 项目的以下设计：
- TipTap WYSIWYG 编辑器 + Markdown 同步（`tiptap-markdown` 扩展）
- 选区引用浮动按钮（`SelectionQuoteButton`）
- 文件监听 + 事件广播（Chokidar + EventHub）
- 编辑器 Toolbar（标题/加粗/列表等格式化操作）

## 需求

### 需求 1 - 通用协同编辑模块架构

**用户故事：** 作为开发者，我想要一个与业务无关的协同编辑模块，以便在不同场景下（skill 编辑、文档编写等）复用 Agent+人协同编辑文档的能力。

#### 验收标准

1. 前端模块以 `web/packages/collab-editor`（`@agent/collab-editor`）的形式存在，通过 pnpm workspace 引用
2. 后端模块位于 `host/src/blade_agent/host/co_edit/`，提供文件监听和变更检测能力
3. 模块不包含任何业务逻辑（如 SKILL.md、资源管理），通过 props/回调/事件与外部通信
4. 模块导出的核心 API 包括：编辑器组件、实时同步 hooks、选区引用事件接口
5. skill_creator 页面使用该模块替换当前的 TextEditor，功能不退化

### 需求 2 - TipTap WYSIWYG Markdown 编辑器

**用户故事：** 作为用户，我想要一个所见即所得的 Markdown 编辑器，以便更直观地编辑文档内容。

#### 验收标准

1. 编辑器支持 Markdown 所见即所得编辑（使用 `tiptap-markdown` 扩展实现 TipTap ↔ Markdown 双向同步）
2. 提供格式化 Toolbar：标题（H1-H3）、加粗、斜体、删除线、行内代码、无序列表、有序列表、引用块、水平线、撤销/重做
3. 编辑器在 SkillCreatorPanel 的「文本编辑」tab 中替换当前的纯文本 textarea
4. 编辑器支持多文件标签页切换（复用现有 editor-store 的文件管理能力）
5. 支持 Ctrl+S / Cmd+S 快捷键保存
6. 编辑器内容变更时自动标记 isDirty，与现有 editor-store 联动

### 需求 3 - Agent 感知人工编辑

**用户故事：** 作为用户，我希望 Agent 能够知道我手动修改了哪些内容，以便在我下次发消息时 Agent 能基于最新状态回复。

#### 验收标准

1. 当用户在编辑器中手动修改文件并保存后，系统自动生成该文件的 diff（对比上次 Agent 或系统已知的版本）
2. diff 以「附件」形式自动添加到聊天输入框中（类似当前图片附件的交互方式）
3. 附件显示文件名和变更摘要（如 `SKILL.md: +3 行, -1 行`），用户可以展开查看完整 diff
4. 用户可以手动移除不想发送的 diff 附件
5. 当用户发送消息时，附件中的 diff 内容作为上下文一并发送给 Agent
6. 如果用户不发消息就继续编辑，新的变更会合并到已有附件中（而非产生多个附件）

### 需求 4 - 选区引用到聊天

**用户故事：** 作为用户，我想要选中编辑器中的文本后快速引用到聊天，以便精准地告诉 Agent 我想讨论或修改的具体内容。

#### 验收标准

1. 用户在编辑器中选中文本后，选区附近出现一个浮动的「引用」按钮
2. 点击引用按钮后，选中的文本作为引用块插入到聊天输入框中
3. 引用块包含来源信息（文件名 + 行号范围）
4. 引用块在聊天输入框中可见且可删除
5. 发送消息时，引用块被序列化为结构化的上下文（包含文件路径、行号、选中文本），Agent 能理解引用的位置和内容

### 需求 5 - 编辑器与聊天的联动

**用户故事：** 作为用户，我希望编辑器和聊天面板之间有更紧密的联动，以便协作更流畅。

#### 验收标准

1. 当 Agent 回复中提到某个文件路径时，用户可以点击跳转到编辑器中打开该文件
2. 当 Agent 通过工具修改了文件后，编辑器自动刷新显示最新内容（复用现有 `workspace:changed` 机制）
3. 编辑器中的文件变更状态（未保存标记）对用户清晰可见
