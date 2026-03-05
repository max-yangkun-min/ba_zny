# 实施计划

- [ ] 1. 基础框架搭建
  - 更新 `tui/pyproject.toml` 依赖：移除 prompt-toolkit，添加 textual
  - 创建 `widgets/` 目录和空模块文件
  - 创建 `agent.tcss` 基础样式文件
  - 创建 `event_bridge.py` 骨架
  - _需求：需求 3_

- [ ] 2. 核心 App 和基础布局
  - 重写 `app.py`：AgentApp 类，compose 方法定义布局
  - 实现 ChatView (VerticalScroll 容器)
  - 实现 PromptInput (TextArea，Ctrl+Enter 提交)
  - 实现 StatusBar (底部状态栏)
  - 实现基本的 Engine 初始化和 session 创建
  - _需求：需求 1、需求 2_

- [ ] 3. 事件桥接与消息 Widget
  - 实现 TextualEventBridge (EventHandler → Textual Message)
  - 实现 UserMessage widget
  - 实现 AssistantMessage widget（支持流式更新）
  - 实现 ToolCallBlock widget（可折叠）
  - 实现 SystemNotice widget
  - _需求：需求 1、需求 2、需求 3_

- [ ] 4. 聊天功能集成
  - 实现 chat worker（调用 engine.chat）
  - 将事件桥接各事件类型映射到对应 widget 操作
  - 实现流式文本展示（debounce 策略）
  - 实现 ESC 中断（Textual key binding → engine.stop）
  - 实现 Double Ctrl+C 退出
  - _需求：需求 1_

- [ ] 5. Slash 命令迁移
  - 改造 commands.py：输出从 print 改为返回字符串
  - 在 PromptInput 提交中检测 `/` 前缀并路由到命令
  - 迁移所有命令：/new, /switch, /rewind, /resume, /list, /status, /skills, /skill, /help, /quit
  - 命令输出以 SystemNotice widget 展示在 ChatView 中
  - _需求：需求 1_

- [ ] 6. 样式完善与 verbose 模式
  - 完善 agent.tcss 样式（消息区分、颜色、间距）
  - 实现 verbose 模式（token 用量、完整参数、延迟展示）
  - 删除不再需要的 theme.py 和 display.py
  - _需求：需求 1、需求 2_

- [ ] 7. 命令行参数与入口
  - 更新 `__main__.py` 适配新的 AgentApp
  - 保留所有命令行参数
  - 实现单次 prompt 模式（headless 或快速运行+退出）
  - _需求：需求 1_

- [ ] 8. 测试与清理
  - 运行 lint 检查
  - 手动测试核心流程：对话、流式输出、命令、中断、CJK 输入
  - 移除未使用的依赖和文件
  - _需求：需求 1、需求 2、需求 3_
