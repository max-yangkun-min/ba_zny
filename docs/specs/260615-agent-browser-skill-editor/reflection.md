# 实现反思

## 反思结论

本次优化方向是正确的：Agent 浏览器控制 Skill Editor 的关键不只是新增命令能力，而是把“浏览器页面控制、Skill Editor 创建、测试、发布”做成可复用闭环。真实测试暴露出的问题说明，浏览器自动化的风险主要来自页面上下文和输入控件差异，而不是单个按钮是否能点击。

最重要的经验有四点：

1. **控制 Blade 自己的网页时，必须新开被控页面。**
   不能复用当前聊天页，也不能复用用户原本打开的无关网页。否则 Agent 会把用户正在使用的页面跳走，破坏当前协作上下文。

2. **现代前端输入框不能按普通表单处理。**
   Skill Editor 聊天输入框是 Tiptap / ProseMirror 的 `contenteditable`，写 `.value` 没有意义。浏览器插件需要支持 contenteditable、编辑器 selection 和 CDP 输入事件；同时还要处理 ref 指向外层容器、真实编辑器在内部子节点的情况。

3. **Skill Editor 测试区需要明确空间语义。**
   进入 `SKILL 测试` 后，页面中间是测试会话，右侧是编辑会话。Agent 如果只根据“输入消息”找输入框，很容易把测试需求发到编辑会话。

4. **测试另一个 Agent 时必须跟随当前问题，而不是执行预设脚本。**
   Agent1 在测试 Agent2 时应扮演用户。每轮都要先读 Agent2 最新问题，只回答这个问题；如果页面问题和原计划冲突，以页面为准。

5. **通用能力应沉淀到通用层，业务流程应留在业务层。**
   `blade-cli` / `browser-control` 只描述通用网页控制原则；Skill Editor 的创建、测试、发布流程由 `skill_editor_guide` 承载。
   真实测试发现的问题优先通过浏览器控制能力和前端可访问性修复，避免在通用 skill 中写页面特例。

## 真实测试暴露的问题

### 1. contenteditable 输入失败

现象：

- Agent 执行 `blade browser type --ref ref_53 --text ... --clear`
- 命令返回成功，但页面输入框没有出现文本
- 随后 `blade browser key Enter` 没有发送消息，Agent 卡在等待状态

原因：

- `ref_53` 指向 Tiptap / ProseMirror 编辑器节点
- 该节点是 `contenteditable`，不是原生 `input` / `textarea`
- 旧插件只设置 `el.value`，不会触发编辑器事务

修复：

- contenteditable 走单独路径：focus → 设置 selection → CDP `Input.insertText`
- 保留普通 input/textarea 的 value setter 路径，避免破坏 React/Vue 表单兼容性
- ref 指向外层容器时，自动查找内部 `textarea`、`input`、`contenteditable` 或 `.ProseMirror`
- 指南增加“输入后先验证，失败时 click 聚焦再不带 ref type”的恢复流程

### 2. 当前聊天页被跳转

现象：

- Agent 试图控制 Blade Web 时，可能直接 `navigate` 当前绑定页
- 如果当前绑定页是正在聊天的页面，当前协作界面会被跳走

原因：

- 旧指南说“如果已绑定其它页面，用 navigate 跳转”
- 没有区分“专门新开的被控页”和“当前用户正在使用的聊天页”

修复：

- `browser-control` 和 `blade-cli` 改为通用页面隔离规则：用户给出目标 URL 时优先 `open` 新页面
- 明确不要跳转用户当前页面或无关绑定页

### 3. 无关网页被复用

现象：

- 用户 Chrome 中原本打开了无关网页
- Agent 控制开始时可能复用该绑定页并跳转

原因：

- Agent 过度相信 `status` 的“已有绑定页面”
- 旧指南没有要求验证绑定页是否为本次任务中新开的 Blade 被控页

修复：

- 指南明确：即使 `status` 显示已绑定，也不能默认复用
- 如果绑定页不是本次任务的目标页，必须重新 `open <url>`

### 4. 测试需求输入到右侧编辑会话

现象：

- 生成技能后，Agent 点击了 `SKILL 测试`
- 但测试需求输入到了右侧编辑 Agent 的输入框，而不是中间测试会话输入框

原因：

- 页面同时有两个“输入消息”输入框
- 旧指南只要求进入测试，没有说明测试输入框的空间位置和识别方法

修复：

- 通用指南改为要求按 `aria-label`、placeholder、附近标题、`context`、`region` 和当前问题选择输入框
- `read` 交互元素补充 `region`、`rect`、`context`，让 Agent 可按语义、区域和上下文区分输入框
- Skill Editor 页面通过前端 `aria-label` 提供稳定语义，而不是让通用浏览器指南记住页面布局

### 5. 测试过程按预设脚本乱填

现象：

- 被测 Agent2 当前问题是确认或追问，例如是否还有其它条目
- Agent1 仍按预设计划输入下一类信息
- 即使截图和页面读取显示当前问题不是计划中的字段，Agent1 仍继续乱填

原因：

- 旧指南把测试描述为“用样例输入验证”，没有强调多轮测试时必须跟随被测 Agent 的当前问题
- Agent1 把自己当成脚本执行器，而不是被测 Agent 的用户

修复：

- `browser-control` 和 `blade-cli` 增加通用规则：每轮先读取当前最新问题，只回答这个问题
- 如果页面问题和预设计划冲突，以页面为准，暂停原计划
- 被测 Agent 正在思考或生成时不输入，先等待并重新读取

### 6. 可回答状态被误判为仍在生成

现象：

- Agent2 已经展示问题，并在等待 Agent1 输入或点击选项
- Agent1 看到历史消息里仍有“正在生成”“正在思考”等文字，就判断 Agent2 还在执行
- Agent1 连续多轮 `wait`，直到很久后才意识到页面其实在等待回答

原因：

- 旧指南把“有生成中提示”作为等待条件，但没有说明“可输入/可选择”优先级更高
- 旧 `read` 摘要没有显式告诉 Agent：页面当前已经有可用输入框、可见选项或最新问题
- 动态页面会保留历史状态文字，不能只根据页面上是否存在“正在生成”类文本判断

修复：

- `read` 摘要增加 `page_busy`、`input_ready`、`latest_question`、`visible_options`
- CLI 将这些字段渲染为“页面有生成/处理中信号”“页面可输入或可选择”“最近问题”“可见选项”
- 指南明确：只要最新问题和可交互控件已可见，就应回答当前问题；连续等待最多两轮
- 进一步区分“输入框可见”和“输入可提交”：当页面存在实时 loading/status/progress 信号时，`page_busy` 优先，暂不暴露 `input_ready`、`latest_question` 和 `visible_options`

### 7. 截图后没有按可见内容行动

现象：

- 页面实际在询问“简历视觉风格”
- Agent1 却说页面在询问“信息收集方式”，并准备点击不存在或不相关的 Step-by-Step 选项

原因：

- Agent1 将预设流程、旧记忆或上一步计划覆盖了当前截图事实
- 截图是视觉证据，但没有结构化地抽取“当前问题”和“可见选项”
- 指南只说“以页面为准”，没有要求行动前必须核对当前问题类别

修复：

- 指南要求行动前先用 `read --filter all --max-chars 12000` 或截图确认当前问题与可见选项
- 页面问什么就回答什么：问风格则选择风格，问是否还有条目则回答是否继续
- 插件通过 `latest_question` 和 `visible_options` 给 Agent 提供更直接的事实锚点，减少凭空补全

### 8. 仅靠区域信息仍不足以稳定找到测试输入框

现象：

- 页面中同时存在编辑对话输入框和测试对话输入框
- 即使指南要求选择中间测试区，Agent1 仍可能卡在查找输入框，或反复确认哪个输入框才是测试区

原因：

- “中间/右侧”属于视觉空间描述，对 Agent 来说不如控件语义稳定
- `region`、`rect`、`context` 能辅助判断，但不能替代输入框自身的明确名称
- 两个输入框的 placeholder 都是“输入消息...”，可访问树中缺少业务语义区分

修复：

- `ChatInput` 支持传入 `inputLabel`，并写入 Tiptap 编辑器 DOM 的 `aria-label` 和 `data-blade-input-label`
- Skill Editor 编辑对话传入“技能编辑对话输入框”
- Skill Test 测试对话传入“技能测试对话输入框”
- 通用指南只要求按可访问名称和上下文选择输入框；具体区分由前端稳定语义标签提供

## 做得好的地方

- 先按 AGENTS.md 完成 `requirements.md`、`design.md`、`tasks.md`，再实现，需求边界比较清晰。
- 没有为“简历 PDF”写特例逻辑，而是把简历场景作为端到端验收样例。
- CLI、插件、server、前端和内置 skill 都做了向后兼容增强，没有改变 `blade browser` 命令形态。
- 真实测试中发现的问题被及时沉淀到内置 skill，避免只修代码不修 Agent 行为。

## 做得不足的地方

- 初版设计低估了 Tiptap / ProseMirror 这类编辑器的输入差异，直到真实测试才发现 `type` 对 contenteditable 无效。
- 初版指南仍然保留了“已绑定其它页面可 navigate”的表述，这对 Blade 自身页面是危险默认值。
- 初版没有充分考虑 Skill Editor 测试视图的双输入框布局，导致测试会话和编辑会话容易混淆。
- 端到端验收尚未完全闭环：已经验证 CLI、插件语法、前端类型和 lint，但完整发布仍依赖本地登录态和 registry 权限。

## 后续建议

1. 为 `blade browser open` 增加更明确的语义输出，例如“已新开 Blade 标签页并绑定当前会话”，帮助 Agent 和用户确认当前被控页来源。
2. 考虑为 `read` 输出增加区域信息或 DOM 路径摘要，帮助区分相似输入框和相似操作区域。
3. 业务页面应持续补充稳定 `aria-label`、按钮文案和区域标题，让自动化和无障碍用户都能理解控件用途。
4. 浏览器插件应持续支持更多现代编辑器输入模型，例如 Monaco、CodeMirror、contenteditable 嵌套节点。
5. 每次真实浏览器控制失败，都应优先判断是哪一层问题：页面绑定、页面区域、ref 失效、输入控件类型、发布权限，避免只从 Agent prompt 角度修。

## 验证记录

- `pnpm typecheck`：通过。
- `pnpm lint`：通过。
- `uv run ruff check server/src/blade_agent/server/browser/routes.py`：通过。
- `node --check browser-extension/background.js`：通过。
- `node --check browser-extension/accessibility-tree.js`：通过。
- `cd cli && /usr/local/go/bin/go test ./...`：通过。
