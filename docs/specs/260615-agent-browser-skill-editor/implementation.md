# 实现与验证记录

## 实现范围

- 更新 `blade-cli` 内置 skill，保留通用 `blade browser` 使用原则，移除 Skill Editor 专项闭环。
- 更新 `browser-control` 内置 skill，补充通用复杂网页操作策略。
  - 明确用户给出目标 URL 时优先 `open <url>` 新开被控页面，不得默认复用无关绑定页或跳转用户当前页面。
  - 明确多输入框选择应依赖 `aria-label`、placeholder、附近标题、`context`、`region` 和当前问题，而不是固定页面坐标。
  - 明确 iframe 内元素会显示为 `frame_<id>:ref_<n>`，可直接用于 `click/type/scroll`。
  - 明确和网页内 Agent 或多轮表单对话时，应回答当前最新问题；不要被历史“正在生成”残留误导，也不要在实时生成中抢答。
  - 明确行动前必须确认页面当前可见问题和选项，不能按预设流程猜测截图内容。
- 更新 `skill_editor_guide`，强化测试、发布与多字段收集要求。
  - 要求需要收集多项信息的 skill 按业务分组定义字段清单、已收集字段、缺失字段和阶段切换条件。
  - 要求问题文案明确当前分组和字段名，支持用户一次提供多个字段，并只追问缺失项。
  - 要求 Skill Test 遇到一次询问多个字段的问题时，一次性提供完整样例；字段错位、重复追问或提前跳阶段都算测试失败。
- 增强 `blade browser` CLI：
  - 工具级错误支持 `code` 字段。
  - 针对插件离线、未绑定页面、用户停止、页面关闭、绑定变化、超时、ref 失效提供恢复建议。
  - `read` 支持渲染页面标题、地址、弹窗/iframe/交互元素数量、截断状态和提示。
  - `read` 支持渲染最近问题、可见选项、可输入状态和生成中状态。
  - `read` 新增 `--iframe frame_<id>` 和 `--ref <ref>`，支持聚焦读取 iframe 或元素子树。
  - 非 2xx HTTP 错误中如果包含浏览器通道 `detail.code/message`，也会输出对应恢复建议。
  - 新增 `browser select --ref --option/--value/--index`，用于下拉框和组合框选择。
  - 新增 `browser fill --ref --text [--append]`，用于填写输入框并返回当前文本摘要。
  - 新增 `browser choose --ref/--option`，用于选择单选、复选、ARIA 选项和卡片式选项。
- 增强浏览器插件：
  - `read` 返回 `url`、`title`、`summary`、`truncated`、`hint` 等结构化信息。
  - 元素行补充 `disabled`、`expanded`、`selected`、`checked` 等状态。
  - `summary` 补充 `page_busy`、`input_ready`、`latest_question`、`visible_options`，用于区分“仍在生成”和“等待测试用户回答”。
  - `page_busy` 以实时 loading/status/progress 信号优先；生成中即使输入框仍可见，也不会报告为可输入。
  - `read_page` 支持读取 iframe，并将 iframe 内 ref 重写为 `frame_<id>:ref_<n>`。
  - `read_page` 支持只读取指定 iframe，或只读取指定 ref 子树。
  - `type`、`click`、`scroll` 支持操作 `frame_<id>:ref_<n>`。
  - iframe 内 `click` 派发 pointer/mouse 事件序列，支持只监听 `mousedown` 的控件。
  - `type` fallback 仅选择 text-like input、textarea、contenteditable 和 ProseMirror，避免误选 checkbox/radio/file 等非文本输入。
  - ref 失效时返回 `element_not_found` code。
  - `type --ref` 支持 `contenteditable` / Tiptap / ProseMirror 输入框：先聚焦并设置 selection，再用 CDP `Input.insertText` 触发真实输入。
  - `type --ref` 支持输入框外层容器：当 ref 指向容器时，会自动查找内部 `textarea`、`input`、`contenteditable` 或 `.ProseMirror` 目标。
  - `select` 支持原生 `<select>` 和常见自绘选择控件，失败时返回候选摘要。
  - `fill` 复用复杂输入目标查找逻辑，默认清空并填写完整文本，填写后读取当前文本用于验证。
  - `choose` 支持 radio、checkbox、ARIA choice、button 和常见卡片式选项；匹配不到或匹配歧义时返回候选摘要。
- 增强 server 浏览器通道：
  - 插件 result 中的 `code` 会透传到 CLI。
  - REST 动作白名单已放行 `select`、`fill` 和 `choose`。
- Skill Editor 前端：
  - 在真实测试确认仅靠区域提示仍不足后，给两个聊天输入框增加稳定业务语义。
  - `ChatInput` 增加 `inputLabel`，写入 Tiptap 编辑器 DOM 的 `aria-label` 和 `data-blade-input-label`。
  - Skill Editor 编辑对话标注为“技能编辑对话输入框”。
  - Skill Test 测试对话标注为“技能测试对话输入框”。

## 已验证

- `pnpm typecheck`：通过。
- `pnpm lint`：通过。
- `uv run ruff check server/src/blade_agent/server/browser/routes.py`：通过。
- `uv run ruff check server/src/blade_agent/server/browser/routes.py tests/test_browser_channel.py`：通过。
- `uv run pytest tests/test_browser_channel.py`：通过，25 个用例。
- `node --check browser-extension/background.js`：通过。
- `node --check browser-extension/accessibility-tree.js`：通过。
- `gofmt -w internal/cmd/browser.go internal/cmd/browser_test.go`：已执行。
- `cd cli && /usr/local/go/bin/go test ./...`（WSL, Go 1.25.0）：通过。

## 未完成验证

- 简历 PDF 技能端到端手工验收：
  - 本次未启动真实后端、前端和用户浏览器插件执行完整 Skill Editor 发布流程。
  - 需在具备浏览器插件连接和可发布 registry 权限的本地环境继续验证。
  - 验收时需记录基本信息四个字段（姓名、手机号、邮箱、所在城市）的页面问题、测试回答和解析结果。
  - 如果出现只回答姓名、城市被归到项目经历、未收齐基本信息就跳阶段等情况，应修正 skill 后重测。

## 建议提交信息

```text
feat(cli): 优化浏览器控制 Skill Editor 闭环
```
