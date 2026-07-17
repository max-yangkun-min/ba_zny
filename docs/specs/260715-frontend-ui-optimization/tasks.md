# 实施计划

> 实施时必须先使用 `test-driven-development`，按任务逐项完成测试、实现和验证。未经用户明确指示，不执行 `git add`、`git commit`、`git push` 等 Git 写操作。

**目标：** 按确认的 Claude Design 原型和 Manus 紧凑视觉参考，优化 `/chat` 与 `/chat/:sessionId`，并实现可预测的左右面板自动布局。

**架构：** 保留现有页面和聊天组件，在普通聊天 `AppShell` 中增加集中式布局控制器；以纯函数描述布局策略，通过 `UnifiedShell` 的可选受控接口协调左侧栏，通过现有 `useUiStore` 协调文件区。紧凑样式通过页面变体传递，避免影响其他复用入口。

**技术栈：** React 19、TypeScript、Zustand、TanStack Query、Tailwind CSS 4、Radix UI、Lucide、`react-resizable-panels`、Vitest。

## 全局约束

- 本期仅主动改造 `/chat` 和 `/chat/:sessionId`。
- 保留模型、思考、上传、技能引用、语音、场景和文件预览等现有业务能力。
- 禁止新增 CDN、在线字体和互联网运行时依赖。
- 优先复用现有组件库，不新增组件库。
- Blade API 必须通过现有客户端或 `apiFetch` 调用，禁止原生 `fetch`。
- 自动布局仅在进入会话和首次产生文件时执行；用户手动操作后不再覆盖。
- 同时支持亮色、暗色主题和键盘操作。

---

- [x] 1. 实现可单元测试的会话布局策略
  - 新建 `web/apps/web/src/components/layout/session-layout-policy.ts`。
  - 定义 `SessionViewport`、`SessionFileState`、`SessionLayoutTrigger`、`SessionLayoutInput` 和 `SessionLayoutDecision`。
  - 实现 `decideSessionLayout(input)`，覆盖设计文档中的完整决策矩阵。
  - 新建 `web/apps/web/tests/session-layout-policy.test.ts`，先编写失败用例，再实现最小逻辑。
  - 测试至少包含：宽屏空会话、宽屏有文件、窄屏空会话、窄屏有文件、首次文件事件、左右面板分别被用户锁定、文件查询失败。
  - 运行 `cd web && pnpm --filter @agent/web exec vitest run tests/session-layout-policy.test.ts`，预期全部通过。
  - 建议提交信息：`test(ui): 添加聊天布局策略测试`，实现完成后可整理为 `feat(ui): 添加聊天布局策略`。
  - _需求：3、4、5_

- [x] 2. 让统一 Shell 支持展开侧栏与图标栏两种受控形态
  - 修改 `web/apps/web/src/components/layout/UnifiedShell.tsx`，增加可选 `sidebarMode` 和 `onSidebarModeChange` 接口。
  - 修改 `web/apps/web/src/components/layout/UnifiedSidebar.tsx`，增加 `expanded`/`rail` 渲染分支。
  - 展开形态保持 248～260px；图标栏保持 52～56px，不使用完全隐藏的 0px 形态。
  - 图标栏保留品牌标记、新建对话、历史搜索、软件工厂、定时任务和用户入口，并为所有按钮补齐 `title` 与 `aria-label`。
  - 保证不传受控参数的调用方维持原有默认行为。
  - 为侧栏模式提取可测试的入口配置或渲染辅助函数，并在 `web/apps/web/tests/session-layout-policy.test.ts` 中验证图标栏入口集合。
  - 运行布局策略测试与 `cd web && pnpm --filter @agent/web typecheck`。
  - 建议提交信息：`feat(ui): 添加聊天侧栏图标模式`。
  - _需求：1、4、5、9_

- [x] 3. 在普通聊天页接入文件检测和自动布局控制器
  - 新建 `web/apps/web/src/components/layout/use-session-layout-controller.ts`。
  - 使用 `sessionsApi.listDir(sessionId, ".")` 和查询键 `["file-tree", sessionId, "."]` 判定已有文件；不要新增后端接口。
  - 在控制器中记录当前会话、是否初始化、是否处理首次文件、左侧栏是否被用户调整、文件区是否被用户调整。
  - 监听现有 `blade:workspace-files-changed` 文件专用事件，只处理 `detail.sessionId` 等于当前会话的通知；不要通过通用 `artifacts` 数量推断文件状态。
  - 收到首次文件通知后刷新 `["file-tree", sessionId]` 根目录查询，仅在确认从无可展示文件变为有文件时触发一次 `first-file` 决策。
  - 修改 `web/apps/web/src/components/layout/AppShell.tsx`，仅在普通聊天页接入控制器。
  - 左侧栏通过 `UnifiedShell` 受控接口切换；文件区继续调用 `useUiStore.setRightPanelCollapsed()`。
  - 使用 `(max-width: 1359px)` 作为首版窄屏判断，同时保留现有最小面板宽度约束。
  - 防止旧会话的异步文件查询结果修改新会话布局。
  - 增加测试：进入已有文件会话、窄屏首次文件、用户手动锁定、快速切换会话和查询失败回退。
  - 运行 `cd web && pnpm --filter @agent/web exec vitest run tests/session-layout-policy.test.ts` 与 `pnpm --filter @agent/web typecheck`。
  - 建议提交信息：`feat(ui): 协调聊天页左右面板状态`。
  - _需求：3、4、5、9_

- [x] 4. 优化聊天首页侧栏和主内容层级
  - 修改 `web/apps/web/src/components/layout/UnifiedSidebar.tsx`，将新建对话、软件工厂和定时任务放到历史记录之前，并把用户入口固定到底部。
  - 保留历史搜索、时间分组、无限加载、置顶、编辑、删除和导入逻辑。
  - 修改 `web/apps/web/src/pages/HomePage.tsx`，调整首页主区域留白和最大宽度。
  - 修改 `web/apps/web/src/components/home/HomeContent.tsx`，把问候语、输入、状态和场景入口收紧到约 680px。
  - 修改 `web/apps/web/src/components/home/QuickScenarioCards.tsx`，将首页默认场景改为紧凑入口，但复用现有场景数据、自定义场景和软件工厂逻辑。
  - 修改 `web/apps/web/src/components/home/GreetingHeader.tsx`，校准标题与说明文字层级。
  - 验证 `/chat` 默认展开侧栏，且所有既有入口仍可操作。
  - 运行 `cd web && pnpm --filter @agent/web typecheck` 和 `pnpm --filter @agent/web build`。
  - 建议提交信息：`feat(ui): 优化聊天首页信息层级`。
  - _需求：1、2、6、8、9_

- [x] 5. 为普通聊天页增加紧凑密度变体
  - 复用 `ChatView` 现有的页面级 `classNames` 扩展点，在应用层新建 `chat-density.ts`，避免修改共享聊天组件和其他页面默认样式。
  - 在 `web/apps/web/src/components/layout/CenterPanel.tsx` 增加密度参数，并由普通聊天 `AppShell` 传入 `compact`。
  - 紧凑模式将正文控制在 13～14px、辅助信息 11～12px、按钮 32～34px、图标 14～16px，正文最大宽度约 720px。
  - 保留上传进度、模型选择、思考开关、技能补全、文件补全、语音状态、停止与发送状态。
  - 避免使用全局 CSS 选择器覆盖默认模式；其他调用 `CenterPanel`/`ChatView` 的页面不传参数时视觉保持不变。
  - 运行共享聊天组件原有的 `ChatInputPayload.test.ts`，验证应用层样式变体不改变提交数据。
  - 为密度 class 计算提取纯函数并新增针对 `default`/`compact` 的测试。
  - 运行 `cd web && pnpm --filter @blade-hq/agent-kit test`、`pnpm --filter @blade-hq/agent-kit typecheck`。
  - 建议提交信息：`feat(chat): 添加普通聊天紧凑密度`。
  - _需求：2、6、8、9_

- [x] 6. 调整聊天顶栏和文件预览比例
  - 修改 `web/apps/web/src/components/layout/UnifiedHeader.tsx` 和 `SessionTitleBar.tsx`，将普通聊天顶栏收紧到约 44～46px，保持规划模式、标题编辑、连接状态、主题、文件区和用户操作可用。
  - 修改 `web/apps/web/src/components/layout/AppShell.tsx`，校准聊天区与文件区的默认比例和最小宽度。
  - 修改 `web/apps/web/src/components/layout/FilePreviewTab.tsx`，将固定文件树默认宽度控制在约 200～220px，剩余空间优先给预览。
  - 保留文件树固定/弹出、自动跳转、未读提示、工作空间/我的文件切换和文件打开能力。
  - 验证 1440px 展开文件区时左侧栏、聊天正文和文件预览均可读；验证 1280px 有文件时使用图标栏。
  - 运行 `cd web && pnpm --filter @agent/web typecheck`、`pnpm --filter @agent/web build`。
  - 建议提交信息：`feat(ui): 优化聊天顶栏和文件预览布局`。
  - _需求：3、4、6、7、8_

- [ ] 7. 完成回归测试与人工视觉验收
  - 运行 `cd web && pnpm --filter @agent/web exec vitest run tests/session-layout-policy.test.ts`。
  - 运行 `cd web && pnpm --filter @blade-hq/agent-kit test`，预期无失败。
  - 运行 `cd web && pnpm lint`，预期无新增错误。
  - 运行 `cd web && pnpm typecheck`，预期所有 workspace 类型检查通过。
  - 运行 `cd web && pnpm --filter @agent/web build`，预期 Vite 构建成功。
  - 使用 `dev.ps1 -SkipCli` 启动本地服务，分别检查 1440px、1280px 和更小窗口。
  - 在 `/chat` 验证首页默认展开、紧凑输入和全部现有操作。
  - 在 `/chat/:sessionId` 验证无文件、有文件、首次产生文件、手动调整和会话切换。
  - 分别检查亮色、暗色和键盘焦点状态。
  - 抽查至少一个非本期复用页面，确认默认密度与布局未被改变。
  - 建议提交信息：`test(ui): 补充聊天界面优化回归验证`。
  - _需求：1～9_

---

# 第二阶段：主聊天界面风格重构（2026-07-16）

> 基准：`主聊天界面风格优化.dc.html` + `requirements.md` 决策记录 + `design.md` 第 12～17 章。
> 与第一阶段冲突处以第二阶段为准（密度放大、全局统一、文件区阈值）。

- [ ] 8. 字体本地化（DM Sans / Noto Sans SC / Geist Mono）
  - 用现代浏览器 UA 拉取 Google Fonts `css2` 响应，下载全部 woff2 到 `web/apps/web/public/fonts/`。
  - 改写 CSS 中 `fonts.gstatic.com` URL 为 `/fonts/*.woff2`，合并进 `public/fonts/fonts.css`。
  - 更新 `src/app.css` 字体栈：正文 `"DM Sans","Noto Sans SC",system-ui`；等宽 `"Geist Mono",ui-monospace`。
  - 验证：构建产物中不得出现任何 `fonts.googleapis.com` / `fonts.gstatic.com`。
  - 实测并记录仓库体积增量；若过大按 design.md §13.3 的后备方案处理。
  - _需求：8_

- [ ] 9. 移除 compact 密度变体，共享组件默认值改为原型尺寸
  - 删除 `web/apps/web/src/components/layout/chat-density.ts` 及 `CenterPanel` 的 `density` 入参。
  - `MessageList`/`ChatView`：正文列宽 748px、消息间距 36px、正文 16px/1.78。
  - 顶栏 `UnifiedHeader` 高度回到 52px。
  - 运行 `pnpm --filter @blade-hq/agent-kit test`，修正受影响断言。
  - _需求：6、9_

- [ ] 10. 首页四项微调
  - 输入框 placeholder 文字变淡（`#a2a8b2` 对应 token）。
  - 语音输入按钮去掉外圈边框/圆圈。
  - 删除问候语副标题「直接描述需求，或从下方场景一键开始」。
  - 侧边栏与新原型详情页保持一致（见任务 11）。
  - _需求：2、6_

- [ ] 11. 侧边栏对齐新原型
  - 宽度 264px、padding `14px 12px 12px`；导航项 14px/图标 18px/padding 9px。
  - 历史项 14px、padding `8px 9px`、图标 15px、选中底色；分组标题 12px/600。
  - footer：头像 28px + 名字 14px + 右侧 `⋯` 账号按钮（下拉沿用现有菜单）。
  - _需求：1、6_

- [ ] 12. 会话页结构（共享组件）
  - `AssistantTurnBlock` 新增身份行（logo + Blade）。
  - 「详细」改为详情药丸（绿勾 + `详情 · N 个步骤` + chevron），展开为左边线步骤卡。
  - `UserMessageBubble` 灰底 + 不对称圆角 + 16px。
  - 代码块头部（语言标签 + 复制）；终端块深色样式。
  - 消息底部反馈行（复制）。
  - `ChatInput`：radius 22、占位 16px、语音去圈、发送 40px。
  - `HelpPopover` 增加上下文窗口进度条 + 技能连接状况分区。
  - _需求：6、9_

- [ ] 13. 文件交付卡片
  - 新增 `FileDeliveryCard`（320px，图标/文件名/类型·大小/AI 生成/箭头）。
  - 复用 `blade:workspace-files-changed` 与 `["file-tree", sessionId]`，不新增后端接口。
  - 点击 → 展开文件区并激活该文件（复用 `openFileInPreview`）。
  - _需求：10_

- [ ] 14. 自动布局改为文件数量阈值
  - `session-layout-policy.ts` 增加 `fileCount`，`fileCount > 阈值` 才自动展开文件区。
  - **阈值取值待产品确认**（暂定 3）。
  - 扩展 `session-layout-policy.test.ts`：0 / 1 / 阈值 / 阈值+1 边界、用户锁定、查询失败。
  - _需求：3、10_

- [ ] 15. 文件面板对齐新原型
  - 面板 620px、头部 52px「文件」15px/600 + 自动跳转开关。
  - 预览区加行号栏 + 文件名 + 「AI 生成」标。
  - 文件树 206px、tab 26px、文件数量计数、上传文件/文件夹按钮、树项 h32 + hover 行内操作。
  - _需求：7_

- [ ] 16. 二阶段回归
  - `pnpm --filter @agent/web exec vitest run tests/session-layout-policy.test.ts`
  - `pnpm --filter @blade-hq/agent-kit test`、`pnpm lint`、`pnpm typecheck`、`pnpm --filter @agent/web build`
  - 人工检查 1440 / 1280 宽、亮暗主题、中文字形是否命中 Noto Sans SC。
  - 抽查软件工厂等复用 `ChatView` 的页面：确认统一为新风格且无破版。
  - _需求：1～10_
