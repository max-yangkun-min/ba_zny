# 实施计划 — 应用预览元素选中反馈

> 配合 requirements.md / design.md。按“HTML 选中上下文格式 → HtmlPreview 交互 → 源片段定位 → 提示词 → 验证”推进。

- [x] 1. 定义 HTML 选中上下文格式与 formatter
  - **文件**：
    - `web/packages/agent-kit/src/react/lib/html-element-selection.ts`（新建，若 web app 本地更合适可放到 `web/apps/web/src/components/preview/`）
    - `web/packages/agent-kit/tests/react/lib/html-element-selection.test.ts`（新建）
  - **做什么**：定义 `HtmlElementSelectionContext` 类型；实现 label/content formatter；实现脱敏、裁剪、可靠性摘要；输出适合 `pendingContexts` 的 `{ label, content, imageUrl? }`。
  - **完成标准**：formatter 单测覆盖 password/value/token 脱敏、超长文本裁剪、选择器可靠性排序、Markdown + JSON 输出。
  - **关联需求**：需求 2、需求 4、需求 6

- [x] 2. 实现源 HTML 片段 / 锚点定位
  - **文件**：
    - `web/packages/agent-kit/src/react/lib/html-source-locator.ts`（新建）
    - `web/packages/agent-kit/tests/react/lib/html-source-locator.test.ts`（新建）
  - **做什么**：根据选中元素的稳定属性、可见文本、tag 和属性组合，在原始 HTML 字符串中定位源片段；返回 snippet、line/column、search anchors 和 `locator_confidence`。
  - **完成标准**：唯一 id、唯一 `data-blade-id`、唯一文本能定位；重复文本降级；定位失败仍提供搜索锚点。
  - **关联需求**：需求 2、需求 4

- [x] 3. 扩展 HtmlPreview 支持元素选择模式
  - **文件**：
    - `web/apps/web/src/components/preview/HtmlPreview.tsx`
    - `web/apps/web/src/components/preview/html-selection-script.ts`（新建）
    - `web/apps/web/src/components/preview/PreviewPanel.tsx`
  - **做什么**：`PreviewPanel` 向 `HtmlPreview` 传入 `target.key/title`；`HtmlPreview` 工具栏增加“选择界面内容”；渲染 iframe 时注入预览选择脚本；支持 start/cancel；接收 iframe 回传选择结果与选中区域截图并加入 `pendingContexts`。
  - **完成标准**：渲染视图可选择元素；源码视图不可选；取消/切文件/关闭预览会清理状态；选择结果在输入框显示“HTML 选中项”胶囊。
  - **关联需求**：需求 1、需求 2、需求 3、需求 5、需求 7

- [x] 4. 优化聊天输入与历史展示体验
  - **文件**：
    - `web/packages/agent-kit/src/react/components/chat/ComposerContextPill` 所在文件（按实际位置修改）
    - `web/packages/agent-kit/src/react/components/chat/UserMessageBubble.tsx`
    - `web/packages/agent-kit/src/react/lib/chat.ts`
  - **做什么**：确保“HTML 选中项”胶囊展示友好摘要；消息历史中显示“已选中 HTML 内容”上下文标记；长 JSON 不在默认消息正文中噪声展示。
  - **完成标准**：用户能看出消息带了 HTML 选中上下文；仍可展开或复制详细内容；历史加载与流式发送展示一致。
  - **关联需求**：需求 3、需求 7

- [x] 5. 更新应用开发 v2 / HTML 编辑提示词
  - **文件**：
    - `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`
  - **做什么**：增加“用户可能从右侧 HTML 预览选中元素并评论”的说明；指导智能体优先使用文件路径、源 HTML 片段、稳定标记和文本锚点定位；要求读取文件核对后再修改。
  - **完成标准**：提示词渲染测试或快照更新；文案保持业务友好，避免向用户暴露过多技术术语。
  - **关联需求**：需求 4、需求 7


- [x] 6. 扩展应用开发 v2 测试预览运行页面选择
  - **文件**：
    - `web/apps/web/src/components/layout/VibeCodingPreviewPanel.tsx`
    - `coding_templates/vibe-coding-v2/react-fastapi/frontend/src/lib/page-selection-bridge.ts`
    - `coding_templates/vibe-coding-v2/react-fastapi/frontend/src/main.tsx`
    - `web/packages/agent-kit/src/react/lib/html-element-selection.ts`
  - **做什么**：在测试预览工具栏增加“选择界面内容”；通过 postMessage 启动运行页面内部 bridge；页面内采集选中元素和截图后回传；宿主生成 `running_page` 上下文并加入聊天输入框。
  - **完成标准**：新生成的 v2 React/FastAPI 应用自动安装 bridge；运行页面可选中元素；上下文包含页面 URL、路由、元素摘要、选择器、周边内容和可选截图。
  - **关联需求**：需求 2、需求 3、需求 4、需求 6、需求 7、需求 8

- [ ] 7. 集成验证与非多模态模型验证
  - **文件**：
    - `web/packages/agent-kit/tests/...`（按实现补测试）
    - `tests/...`（如需补后端提示词快照）
  - **做什么**：跑前端 lint/typecheck/test；打开 HTML 文件右侧预览，选择元素、输入评论、发送给模型；使用非多模态模型确认消息不依赖图片。
  - **完成标准**：
    - `cd web && pnpm typecheck`
    - `cd web && pnpm lint`
    - 相关前端单测通过
    - `uv run ruff check core/src/ host/src/ server/src/ tests/`
    - 手工验证记录：选中按钮/卡片/表格单元格各一次，模型收到结构化文本上下文和可选截图；非多模态模型可忽略截图
  - **关联需求**：全部需求

## 验证命令汇总

```bash
# 后端 / 提示词相关
uv run ruff check core/src/ host/src/ server/src/ tests/
uv run pytest

# 前端
cd web && pnpm typecheck
cd web && pnpm lint
cd web && pnpm test -- html-element-selection

# 手工
# 1. 后端：uv run uvicorn blade_agent.server.app:create_app --factory --port 8020
# 2. 前端：cd web && pnpm dev
# 3. 打开一个工作区 HTML 文件到右侧预览，保持“渲染”视图
# 4. 点击“选择界面内容”，选择一个按钮/卡片/表格单元格
# 5. 输入评论并发送
# 6. 查看用户消息/Helicone 或本地日志，确认模型收到文本化“HTML 选中项”上下文，包含文件路径和源 HTML 片段
```
