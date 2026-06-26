# 技术方案审查结论

## 问题

1. [高] `blade browser type --ref` 对 Tiptap / ProseMirror 输入框无效

Skill Editor 右侧聊天输入框由 `ChatInput` 使用 Tiptap 创建，实际 DOM 是 `contenteditable`，不是原生 `input` 或 `textarea`。浏览器插件原先在带 `ref` 输入时只执行 `el.value = text` 并派发 `input/change`，这对 `contenteditable` 不生效，导致 Agent 认为输入完成，但页面没有真正出现文本，随后 `Enter` 也无法发送。

补充真实测试问题：即使支持了 `contenteditable`，`read` 有时会把 ref 标在输入框外层容器上，而真正的 `.ProseMirror[contenteditable=true]` 是其内部子节点。此时旧逻辑仍会把容器当成输入目标，导致输入失败。

2. [高] Agent 可能复用当前聊天页或无关网页作为 Blade Web 被控页

浏览器控制的旧指南允许在已有绑定页上 `navigate`。真实测试中，如果当前绑定页是正在和用户聊天的 Blade 页面，Agent 会把当前会话界面跳走；如果 Chrome 当前绑定的是用户原本打开的无关网页，Agent 又可能把无关网页跳到 Blade Web。这两种行为都会破坏用户当前浏览器上下文。

3. [中] Skill Editor 测试阶段容易把测试需求输入到错误会话

进入 `SKILL 测试` 后，页面同时存在中间测试会话输入框和右侧编辑会话输入框。旧指南只要求“进入 SKILL 测试并输入样例”，没有明确输入框位置，Agent 容易继续在右侧编辑会话输入测试需求，导致测试没有发生在测试会话里。

4. [中] `read` 输出缺少复杂页面判断信息

复杂编辑器页面有弹窗、标签页、多个输入框和不同会话区域。旧 `read` 主要输出 `pageContent`，缺少 URL、标题、弹窗、iframe、交互元素数量、截断提示等摘要信息，Agent 不容易判断自己是否在正确页面和正确区域。

5. [高] Skill 测试阶段 Agent1 按预设脚本乱填，而不是跟随 Agent2 当前问题

真实测试中，被测 Agent2 会根据当前步骤提出确认或追问，例如“是否还有第二段工作经历”。Agent1 即使通过截图/read 看到了这个问题，仍可能按自己预设的下一步输入其它信息。问题不属于某个简历字段特例，而是测试另一个 Agent 时缺少通用规则：每轮必须先读最新问题，只回答当前问题，不能提前进入计划中的下一步。

6. [高] Agent1 把“等待回答”误判为“仍在生成”

真实测试中，Agent2 已经显示问题和输入框，但页面历史中仍有“正在生成/正在思考”类状态。Agent1 因为只关注生成提示而连续等待，错过了页面已经可交互的事实。判断优先级应调整为：如果最新问题、可见选项或可输入框已经出现，则视为等待测试用户回应；生成中提示只能在没有可交互控件时作为继续等待依据。

7. [高] Agent1 截图后没有按截图事实选择

真实测试中，页面询问“简历视觉风格”，Agent1 却描述为“信息收集方式”，并准备选择 Step-by-Step。这个问题说明仅要求“截图确认”还不够，Agent 必须先抽取当前可见问题和选项，再根据问题类别行动；不能让预设流程或上一轮计划覆盖页面事实。

8. [高] 两个聊天输入框缺少稳定语义标签，Agent1 仍会卡在查找测试输入框

真实测试中，即使指南要求在中间测试区输入，Agent1 仍会卡在“找中间输入框”这一步。根因是两个输入框都显示类似“输入消息...”，区域和坐标只是辅助信号，不够稳定。应让控件自身带业务语义：编辑区输入框标注为“技能编辑对话输入框”，测试区输入框标注为“技能测试对话输入框”。

9. [中] iframe 内测试输入框需要暴露给浏览器控制命令

Skill Editor 的 SKILL 测试面板通过 iframe 嵌入测试页。仅给 iframe 内的 `ChatInput` 加标签还不够，如果浏览器插件只在主 frame 执行 `read/type`，Agent 仍看不到“技能测试对话输入框”。浏览器插件需要读取所有 frame，并为 iframe 内 ref 增加 frame 前缀，后续操作按这个前缀定向到对应 frame。

10. [中] 非 2xx 浏览器错误也应使用恢复建议

`no_bound_tab`、`extension_offline`、`command_timeout` 等通道错误通常由服务端以非 2xx HTTP 响应返回。仅处理 `200 + ok:false` 会遗漏这些常见场景，导致 CLI 仍输出泛化请求错误。CLI 需要从 HTTP 错误体里的 `detail.code/message` 提取结构化信息，并复用同一套恢复建议。

## 已修复

1. `browser-extension/background.js`
   - `executeType` 增加 `contenteditable` 路径。
   - 对 Tiptap / ProseMirror 输入框先 focus 并设置 selection，再用 CDP `Input.insertText` 写入真实文本。
   - 当 ref 指向输入框外层容器时，自动查找内部 `textarea`、`input`、`contenteditable` 或 `.ProseMirror` 再输入。
   - ref 失效时返回 `element_not_found` code。

2. `browser-extension/accessibility-tree.js`
   - `read` 返回 `url`、`title`、`summary`、`truncated`、`hint`。
   - 元素行补充 `disabled`、`expanded`、`selected`、`checked` 等状态。
   - summary 中包含交互元素数量、弹窗、iframe、tablist、当前焦点区域。
   - 交互元素行补充 `region`、`rect` 和 `context`，帮助 Agent 区分页面中间测试会话与右侧编辑会话。
   - summary 增加 `page_busy`、`input_ready`、`latest_question`、`visible_options`，用于区分“仍在生成”和“等待测试用户回答”。
   - 实时 loading/status/progress 信号优先于可见输入框，避免流式生成中把 Tiptap 编辑器误判为可提交。

2.1. `browser-extension/background.js`
   - `read_page` 改为读取所有 frame，并把 iframe 内 ref 重写为 `frame_<id>:ref_<n>`。
   - `type`、`click`、`scroll` 支持使用 `frame_<id>:ref_<n>` 定位 iframe 内元素。
   - iframe 内 `click` 不再只调用 `el.click()`，会派发 pointer/mouse 事件序列以兼容 `onMouseDown` 控件。
   - `type` 的 fallback 只选择 text-like input、textarea、contenteditable 和 ProseMirror，避免误选 checkbox/radio/file 等非文本输入。

3. `cli/internal/cmd/browser.go`
   - `browserCommandResp` 增加可选 `code`。
   - 对插件离线、未绑定页面、用户停止、页面关闭、绑定变化、超时、ref 失效提供恢复建议。
   - `renderBrowserRead` 支持结构化页面摘要，兼容旧 `pageContent` 响应。
   - `read` 输出会渲染最近问题、可见选项、可输入状态和生成中状态，降低 Agent 误判概率。
   - 非 2xx HTTP 错误中如果包含 `detail.code/message`，也会套用浏览器恢复建议。

4. `server/src/blade_agent/server/browser/routes.py`
   - 插件 result 中的 `code` 会透传给 CLI。

5. `core/builtin_skills/builtin/browser-control/SKILL.md`
   - 改为通用浏览器控制指南：用户给出目标 URL 时优先新开被控页面，不默认复用无关绑定页或跳转用户当前页面。
   - 增加输入失败恢复流程：`type` 后先验证；若无文字，先 `click` 聚焦再用不带 ref 的 `type --text` 兜底。
   - 增加和网页内 Agent 或多轮表单对话的通用规则：每轮只回答页面当前最新问题，页面问题和预设计划冲突时以页面为准。
   - 明确可交互状态、实时生成状态和历史生成残留的判断顺序；连续等待最多两轮。
   - 明确行动前必须确认当前可见问题和选项，不能根据预设流程猜测。

6. `core/builtin_skills/builtin/blade-cli/SKILL.md`
   - 移除 Skill Editor 专项闭环，保留通用 `blade browser` 入口、页面隔离、多输入框选择、多轮问答和发布前确认规则。

7. `web/apps/web/src/pages/SkillCreatorPage.tsx`
   - 在确认仅靠插件和指南仍不足后，补充两个聊天输入框的业务语义标签。
   - Skill Editor 编辑对话传入“技能编辑对话输入框”。
   - Skill Test 测试对话传入“技能测试对话输入框”。

8. `web/packages/agent-kit/src/react/components/chat/ChatInput.tsx` 和 `ChatView.tsx`
   - `ChatInput` 增加 `inputLabel`，写入 Tiptap 编辑器 DOM 的 `aria-label` 和 `data-blade-input-label`。
   - `ChatView` 透传 `inputLabel`。

## 验证

- `pnpm typecheck`
- `pnpm lint`
- `uv run ruff check server/src/blade_agent/server/browser/routes.py`
- `node --check browser-extension/background.js`
- `node --check browser-extension/accessibility-tree.js`
- `cd cli && /usr/local/go/bin/go test ./...`（WSL, Go 1.25.0）

## 剩余风险

- 真实端到端发布依赖用户浏览器插件连接、当前登录态和 Skill Registry 组织权限，仍需在本地完整跑一次“创建 → 测试 → 发布”。
- 内置 skill 指南变更需要后端重启或技能同步后才会进入新会话上下文。
- 如果未来 Skill Editor 布局继续变化，仍应保持可见文本和 `aria-label` 稳定，避免 Agent 只能靠坐标判断。
