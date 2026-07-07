# MVP 验证记录

## 已完成的自动验证

- `node browser-extension/tests/sidepanel-smoke.test.mjs`
- `node --check browser-extension/background.js`
- `node --check browser-extension/sidepanel.js`
- `node --check browser-extension/ba-client.js`
- `python -m py_compile server/src/blade_agent/server/routes/extension_auth.py server/src/blade_agent/server/routes/extension_chat.py server/src/blade_agent/server/app.py`
- `git diff --check`

## 待真实环境手动验收

- 首次安装插件后无需手填 token，点击登录完成 BA 授权。
- Chrome 重启、电脑重启后，在 refresh token 有效时保持登录。
- 任意网页打开侧边栏并在 30 秒内发起任务。
- 侧边栏会话列表只显示 `browser_extension` 来源会话。
- 侧边栏任务出现在 BA 历史并可继续查看。
- 切换浏览器 tab 后不会误操作新页面。
- Agent 打开新 tab 后不会自动接管，需要用户点击“在当前页面继续”。
- 停止控制后智能体无法继续操作页面。

## 手动测试记录
详情可查看最近几次会话记录
* 登录时未进行Ba授权，点击登录就直接开始连接了
* 会话时所有内容都输出了出来，没有实现ba中那种会话形式，这里应该复用ba的会话形式
类似下面这样，展示一部分
```
{"description": "\n加载浏览器控制技能\n", "command": "\nblade skill use browser-control\n"}
{"command": "blade skill use browser-control", "cwd": "/root/智能助手工作空间/2026-0701-0400-numx", "exit_code": 0, "output": "技能：browser-control\n描述：控制用户浏览器页面的操作手册：通过
```
* 连接插件后，没有直接控制当前打开的tab
* 浏览器助手会话历史没有
* ui布局还需优化，与ba聊天界面保持一致

## 手动测试问题处理状态

- 登录缺少 BA 授权确认：已修复。`/api/auth/extension/authorize` 在用户已登录 BA 后先展示授权确认页，用户点击允许后才发放授权码并返回插件。
- 侧边栏把工具 JSON 原样输出：已修复。侧边栏改为消费 BA 会话消息并将工具调用、系统通知投影成紧凑事件行；安全上下文只注入运行时，历史中保留用户原始消息。
- 连接后没有直接控制当前 tab：已修复待复测。绑定当前 tab 时先持久化本地绑定，再确保 WebSocket 连接；如果绑定时尚未连接，后续 `auth_ok` 会通过 `register` 把当前 tab 注册到 BA。
- 浏览器助手会话历史为空：已修复待复测。创建会话时写入 `browser_extension` 来源和页面元数据；侧边栏历史列表同时识别 session env 与 extra info。
- UI 布局需贴近 BA chat：已优化待复测。侧边栏调整为紧凑会话列表、聊天消息流、工具事件行、多行输入框布局。

## 需要补充复测

- 重新走一次首次登录，确认会看到 BA 授权确认页。
- 在任意网页侧边栏发送第一条任务，确认 BA 实际控制的是当前 tab。
- 确认侧边栏会话列表出现本次浏览器助手会话，且不显示 BA 全部历史。
- 确认 BA Web 历史能看到同一 browser extension 会话，且消息展示不是原始工具 JSON。

## 修改建议
* 聊天过程对话完全和ba聊天时一致，包括流式输出、思考等等，可以这么理解，现在的功能相当于把之前在ba里面进行的浏览器控制流程搬了过来，在侧边栏里展示，主体界面布局可以模仿我们现在聊天的这个vscode的codex拓展界面，右上角有历史会话、设置、新建的图标
* 现在浏览器助手连接中不会刷新连接状态，会一直显示连接中，只有关掉重新打开拓展才会刷新
* 把现在显示账号、退出这部分挪到右上角的设置里
* 现在有两个blade浏览器助手的样式，重复了，修改一下
* 现在还是没有显示浏览器助手的会话历史，修复一下，同时展开入口移到右上角小图标
![alt text](image.png)可以参考这个图片布局
* 登录后可在当前页面直接发起 BA 对话。这个字样不应该一直显示，登录后就不应该显示了，
* React 侧边栏内容已经渲染，但样式没有渲染出来，表现为文字顺序基本正确、按钮/布局/输入框都退化成浏览器默认样式

## 本轮修改方案

- Chat 方向：确认改为优先复用 BA Web 已有 chat 能力。目标实现使用 `@blade-hq/agent-kit/chat` 的 `ChatView` / `MessageList` / `ChatInput` / 工具调用组件；extension 只负责 token、BA URL、socket 初始化、session source、当前 tab 绑定、历史/设置外壳。
- React 实现：新增 `browser-extension/src/sidepanel/SidePanelApp.tsx` 和 `extension-chat-adapter.ts`，使用 `@blade-hq/agent-kit/chat` 的 `ChatView` 作为 chat 主体，并通过 `bootstrapBladeClient` / `BladeClientProvider` 初始化 BA SDK。
- 构建入口：`browser-extension` 已加入 `web` pnpm workspace，新增 Vite 构建；`manifest.json` 的 side panel 主入口已切到本地打包产物 `dist/sidepanel.react.html`。当前 `sidepanel.html/js/css` 保留为 fallback/debug。
- 右侧栏空白问题：已修复。原因是 Vite 默认生成 `/assets/...` 根路径资源，Chrome extension 页面会解析到扩展根目录，实际文件在 `dist/assets/...`，导致 React JS/CSS 未加载；`browser-extension/vite.config.ts` 已设置 `base: "./"`，构建产物改为 `./assets/...` 相对路径。
- 侧边栏文字显示但样式未渲染：已修复待复测。原因是扩展独立 Vite 构建没有启用 `@tailwindcss/vite`，`@blade-hq/agent-kit/style.css` 中的 Tailwind v4 源样式没有被展开成 utility CSS；扩展 Vite 已对齐 BA Web 的 Tailwind 插件配置，并补充构建产物 CSS smoke test。
- 安装前置：`browser-extension/dist/` 是构建产物且被 git ignore；本地手动加载 Chrome 插件前必须先执行 `pnpm --dir web --filter @blade/browser-extension build`。
- 会话能力：React sidePanel 可创建 `source = browser_extension` 的 BA session，写入页面元数据，注册到 agent-kit session store，设置 active session，并绑定当前 tab；历史抽屉通过 `/api/browser-extension/sessions` 只加载浏览器助手会话。
- 布局调整：当前可加载侧边栏已把历史、新建、设置移到右上角入口；账号、退出和 BA URL 放入设置面板；历史会话列表改为右上角历史入口展开。
- 状态刷新：background 在 auth、WebSocket、绑定状态变化时广播 `sidepanel:stateChanged`，sidePanel 监听后刷新；`connecting` 状态增加 1.5 秒兜底刷新，避免一直卡在“连接中”。
- 空状态：移除“登录后可在当前页面直接发起 BA 对话。”常驻文案；登录后无消息时不再一直显示这句说明。

## 本轮仍需后续完成

- 真实浏览器环境复测 React sidePanel：登录、创建 session、流式输出、工具调用、历史抽屉、当前 tab 绑定。
- 评估打包体积：当前复用完整 BA ChatView 会带入 markdown/mermaid/shiki 等能力，构建产物较大；MVP 可接受，后续可按需 code-split。
- 对齐 BA Web chat 样式资源，确保 sidePanel 中 `ChatView` 的视觉与 BA Web 基本一致。

## 新一轮测试
当前页面：
![alt text](4326b833-0947-4ca2-be02-5c14e54a7fbf.jpeg)
* 现在的设置界面只有：账号、退出登录和 BA 地址设置，字样，没有按钮和功能
* 因为重新加载后没有触发登录，并不清楚现在的登录流程
* 右侧现在有两个“Blade 浏览器助手”，一个是侧边栏，一个是右上角的图标，重复了，保留上方的即可，下方的可以更改为本次会话的标题
* 点开历史按钮现在还是没有助手历史，在ba的会话历史里是能看到的
* 历史新建设置换成图标，可以查找ba的相应的组件或者下载需要的skill来实现
* 完全复用ba的chat后，因为助手是在侧边栏里，原来的字体稍大，更改一下
* 在某个页面打开插件后，应如图片中所示提示，这个在原来的浏览器控制中是有的，同时用户打开新的tab后，不应在右侧继续显示助手的侧边栏，因为在某个页面打开的插件助手，就应该绑定这个界面，与其他页面无关，关闭其他tab的助手侧边栏，不会影响当前tab的侧边栏
![alt text](6b7aa401-c046-4b4c-bc27-583bed9d1252.jpeg)

## 新一轮问题分析与修改方案

- 设置面板只有占位文案：根因是 React sidePanel 只接入了 ChatView，未把旧 `sidepanel.js` 的登录、退出和 BA URL 设置迁移到 React shell。方案：React shell 增加真实设置面板，调用 background 的 `sidepanel:login`、`sidepanel:logout`、`sidepanel:setServerUrl`。
- 重新加载后登录流程不明确：根因是未登录态没有独立登录视图，用户只能看到聊天 shell。方案：未登录时展示登录 BA 主按钮和 BA URL 设置；登录失败/成功通过顶部 notice 显示。
- 两个“Blade 浏览器助手”重复：Chrome side panel 自带标题无法移除，React 内部 header 不再展示产品名，改为当前会话标题或当前页面标题。
- 历史仍为空且无诊断：根因之一是 React `refreshHistory()` 静默吞掉接口错误，用户无法区分“确实没有历史”和“接口/鉴权/筛选失败”。方案：历史抽屉显示加载错误；adapter 规范化服务端 session 字段后再写入 agent-kit store。
- 历史/新建/设置仍是文字按钮：方案：React header 改为紧凑图标按钮，保留 `aria-label` 和 `title`。
- ChatView 字体偏大：根因是 agent-kit 全局 Tailwind 主题在 BA Web 中放大了 `text-xs/sm/base`。方案：在 `.blade-sidepanel` 内做侧边栏专用字号覆盖，不改 BA Web。
- 当前页面连接提示缺失、切 tab 后仍显示助手：根因是 React shell 未读取 background bindings 与当前 active tab 的关系。方案：侧边栏增加页面状态条；只有当前 active tab 是该 session 的绑定 tab 时展示 ChatView，切到其他 tab 时显示“此会话绑定在另一个页面”，并提供用户显式点击“在当前页面继续”的入口。

## 新一轮修改 TODO

- [x] 1. React 设置面板从占位文案改成真实功能：展示账号状态、登录、退出登录、BA URL 输入与保存。
- [x] 2. 未登录态提供明确登录入口：重新加载插件后若没有 token，侧边栏直接展示“登录 BA”和 BA URL 设置。
- [x] 3. 去掉内部重复产品名：保留 Chrome side panel 顶部的“Blade 浏览器助手”，React 内部 header 展示当前会话标题或当前页面标题。
- [x] 4. 历史列表可诊断：历史接口失败时展示错误；接口成功但无数据时才显示“暂无浏览器助手会话”。
- [x] 5. 历史/新建/设置改为图标按钮：保留 hover title 和 aria-label，减少侧边栏横向占用。
- [x] 6. 侧边栏专用字号压缩：不改 BA Web，只在 `.blade-sidepanel` 范围内降低 ChatView 字号。
- [x] 7. 当前页面连接状态条：展示“Blade 智能体已连接此页面”或当前会话未绑定当前 tab 的状态。
- [x] 8. 非绑定 tab 保护：同一个 session 只在绑定 tab 展示 ChatView；切到其他 tab 时不继续显示当前会话内容，只提供“在当前页面继续”显式切换入口。
- [x] 9. 对照新一轮测试问题复核：逐条确认以上问题已有代码落点和自动验证覆盖，剩余真实浏览器项标记为待复测。

## 新一轮处理状态

- 设置面板功能：已修复待复测。React 设置面板现在支持显示账号、登录、退出登录、修改 BA URL。
- 登录流程可见性：已修复待复测。未登录态显示登录 BA 主流程，不再只显示空聊天壳。
- 顶部重复标题：已修复待复测。React 内部 header 改为会话/页面标题。
- 历史空列表诊断：已修复待复测。历史接口错误会显示在历史抽屉中，不再静默显示为空；session 字段在 adapter 中做规范化。
- 图标化入口：已修复待复测。历史、新建、设置改为图标按钮。
- 侧边栏字体：已优化待复测。`.blade-sidepanel` 内降低 chat 字号密度。
- 当前页面连接提示与非绑定 tab 保护：已修复待复测。当前 tab 未绑定当前 session 时不展示 ChatView，只允许用户明确点击“在当前页面继续”后切换绑定。

## 新一轮对照复核

- 设置界面只有占位文案：代码已解决。`SettingsPanel` 现在提供账号、登录、退出登录、BA URL 输入与保存。
- 重新加载后不清楚登录流程：代码已解决。未登录时优先展示 `LoginPanel`，包含“登录 BA”和 BA URL 设置。
- 两个“Blade 浏览器助手”重复：代码已解决。React header 改为 `shellTitle`，取会话标题、来源页面标题或当前页面标题。
- 点开历史仍为空：已增强诊断待真实复测。历史接口错误会显示在历史抽屉；如果仍为空，下一轮可根据错误文案继续定位是鉴权、筛选还是服务端 extra info 写入问题。
- 历史/新建/设置文字按钮：代码已解决。已改为图标按钮，并保留 `aria-label` / `title`。
- 完全复用 BA Chat 后字体偏大：代码已优化。仅在 `.blade-sidepanel` 范围覆盖字号，不影响 BA Web。
- 当前页面连接提示缺失：代码已解决。登录后显示页面状态条，新建并绑定后提示“Blade 智能体已连接此页面”。
- 新 tab 不应继续显示当前会话：代码已解决。当前 active tab 不是 session 绑定 tab 时隐藏 ChatView，展示“此会话绑定在另一个页面”和“在当前页面继续”按钮。

## 新一轮自动验证

- `node browser-extension/tests/sidepanel-smoke.test.mjs`
- `pnpm --dir web --filter @blade/browser-extension typecheck`
- `pnpm --dir web --filter @blade/browser-extension build`
- `node --check browser-extension/background.js`
- `node --check browser-extension/sidepanel.js`
- `python -m py_compile server/src/blade_agent/server/routes/extension_auth.py server/src/blade_agent/server/routes/extension_chat.py server/src/blade_agent/server/app.py`
- `git diff --check`

## 侧边栏未打开问题

- 现象：点击浏览器助手后，当前 tab 已出现 Blade 分组和“Blade 智能体已连接此页面”，但 Chrome 右侧 side panel 没有打开。
- 判断：action handler 已执行，问题集中在 `chrome.sidePanel.open(...)` 打开方式；使用 `{ tabId }` 打开在当前 Chrome 环境中没有打开面板。
- 修复：保留 `chrome.sidePanel.setOptions({ tabId, path, enabled })` 作为 tab 级配置，但 `chrome.sidePanel.open(...)` 改为使用 `{ windowId }` 打开当前窗口侧边栏，并把打开动作放在上下文初始化前，减少用户手势丢失风险。
- 回归：smoke test 增加断言，要求 action 点击路径同时具备 tab 级 `setOptions` 和 window 级 `open`。

## 点击助手完全无反应问题

- 现象：点击浏览器助手后，既没有打开 side panel，也没有出现 Blade 绑定标识。
- 判断：上一轮把 `ensureTabAssistantContext(tab)` 放在 `sidePanel.open(...)` 后面，且与 `setOptions/open` 共用一个 `try`；如果 Chrome 拒绝打开 side panel 或设置 options，后续 tab 上下文创建会被跳过。
- 修复：action 点击路径拆成三个互不阻断的 promise：`ensureTabAssistantContext(tab)`、`chrome.sidePanel.open({ windowId })`、`chrome.sidePanel.setOptions({ tabId, path, enabled })`。任一失败只记录 warning，不阻断其他动作。
- 回归：smoke test 增加断言，要求 action 点击后独立启动 tab context、side panel open、tab scoped options，并禁止 `open/options` 失败阻断 context binding。

## 新一轮测试
* 用户打开新的tab后，不应在右侧显示助手侧边栏，每个tab只有用户主动打开助手时，才会显示侧边栏
* 在每个页面打开助手后，应直接绑定该页面，并在顶部按下图显示
![alt text](6b7aa401-c046-4b4c-bc27-583bed9d1252.jpeg)
* 这里claude是怎么做的，是每在一个页面打开助手，就新开一个会话绑定上去吗，如果是，我们也这样做。这样在一个新的tab打开助手，就绑定当前tab，并开始对话，而不需要新建会话才绑定；再次回到刚才的tab，打开助手的时候，会显示之前的会话内容，而不是新建一个会话

## 最新需求确认：tab 级临时助手上下文

- 用户在某个 tab 主动打开助手时，应该立即连接当前 tab，并复用之前浏览器控制已有能力，在顶部显示 `Blade` 紫色 tab group / 控制标识，页面内显示“Blade 智能体已连接此页面”。
- 打开助手后不应等待用户点击“新建对话”才绑定当前页面。
- 但如果用户只是打开助手、没有发送任何消息，不应该创建 BA session，也不应该在 BA 历史或侧边栏历史里出现空会话。
- 因此最终产品规则调整为：**打开助手即建立 tab 级临时页面上下文；发送第一条消息时才创建 `browser_extension` session 并绑定当前 tab；已有非空 session 的 tab 再次打开助手时恢复原会话。**
- 用户打开新 tab 后，不应该自动显示其他 tab 的助手内容；只有用户在新 tab 主动点击插件图标，才会打开该 tab 的助手。
- agent 打开的新 tab 不自动接管当前 session，仍需用户在新 tab 主动打开助手并选择继续或发起新任务。

## 最新待实现方案

- 增加 `tabAssistantContexts` 或等价状态，保存 `tabId -> { url, title, opened_at, session_id? }`。
- 插件 action 打开 sidePanel 时，先建立/恢复当前 tab 的临时上下文，并立即触发 `showStaticIndicator` / `ensureTabGroup` 等既有视觉提示。
- React sidePanel 启动时根据当前 tab 查找上下文：有 `session_id` 则恢复 ChatView；没有则展示“当前页面已连接，等待输入”的临时 chat 输入态。
- 首条消息发送时，如果当前 tab 还没有 session，先创建 `browser_extension` session，再绑定当前 tab，再把消息交给 BA ChatView / chat API。
- 历史列表继续只展示 `browser_extension` session，并排除未产生实际消息的临时上下文。
- 切换 tab 后不复用其他 tab 的 active session；回到原 tab 再打开助手时恢复该 tab 的 session。

## 最新实现 TODO

- [x] 明确当前 Chrome sidePanel 行为
  - [x] 插件 action 点击时能拿到当前 active tab。
  - [x] sidePanel 打开时能识别来源 tab。
  - [x] 如果 Chrome sidePanel 默认按 window/global 工作，调整为按当前 tab 设置和打开。
- [x] 新增 tab 级临时上下文状态
  - [x] background 维护 `tabId -> context`。
  - [x] context 至少包含 `tabId`、`url`、`title`、`openedAt`、`sessionId?`。
  - [x] 使用 `chrome.storage.session` 保存临时上下文。
  - [x] 临时上下文只表示“这个 tab 打开过助手”，不等于 BA session。
- [x] 打开助手即建立或恢复当前 tab 上下文
  - [x] 用户点击插件图标后，立即为当前 tab 创建或恢复 context。
  - [x] 如果当前 tab 已有 `sessionId`，恢复对应会话。
  - [x] 如果当前 tab 没有 `sessionId`，进入“当前页面已连接，等待输入”的临时态。
- [x] 打开助手即显示既有浏览器控制视觉标识
  - [x] 复用 `ensureTabGroup`。
  - [x] 复用 `showStaticIndicator`。
  - [x] 当前 tab 顶部出现紫色 Blade 分组。
  - [x] 页面内显示“Blade 智能体已连接此页面”。
  - [x] 视觉标识不等待用户发送消息或触发 tool call。
- [x] 首条消息时才创建 BA session
  - [x] sidePanel 临时态发送首条消息时创建 `browser_extension` session。
  - [x] 创建成功后写入 `tabAssistantContexts[tabId].sessionId`。
  - [x] 将当前 tab 绑定到该 session。
  - [x] 再把用户消息发送给 BA chat 能力。
- [x] 避免空 session 进入历史
  - [x] 用户只打开助手但未发送消息时，不调用创建 session 接口。
  - [x] 会话历史不展示临时 tab context。
  - [x] BA Web 不出现空 session。
  - [x] 如果首条消息创建 session 失败，保留用户输入并显示错误，不制造空历史。
- [x] 同 tab 恢复会话
  - [x] tab A 再次打开助手时，如果存在 `sessionId`，恢复原 ChatView。
  - [x] 同 tab 恢复不创建新 session。
  - [x] 恢复时保持当前 tab 的浏览器控制绑定和视觉标识。
- [x] 不同 tab 隔离
  - [x] tab B 不自动显示 tab A 的会话。
  - [x] tab B 只有点击插件后才创建自己的 context。
  - [x] tab B 的 context/session 不影响 tab A。
  - [x] 关闭 tab B 的 sidePanel 不影响 tab A 的 session。
- [x] 历史会话点击策略
  - [x] 会话列表只展示插件产生且已有真实对话的 session。
  - [x] 点击历史会话时，如果原 tab 还存在，优先回到原 tab 并恢复。
  - [x] 如果原 tab 不存在，提示用户可在当前页面继续或重新绑定。
  - [x] 不静默把旧会话绑定到当前 tab。
- [x] 停止、关闭和清理规则
  - [x] 用户停止当前页面任务时，移除当前 tab 的临时上下文和视觉绑定。
  - [x] 登出时清理 token、tab contexts、session bindings。
  - [x] BA URL 修改时清理 token、tab contexts、session bindings。
  - [x] tab 关闭时清理该 tab 的 context，但保留已创建的 BA 历史会话。
- [x] 更新 sidePanel UI 状态
  - [x] 未登录态显示登录 BA。
  - [x] 临时态显示当前页面已连接和任务输入区。
  - [x] 已绑定 session 态复用 BA ChatView。
  - [x] 非当前 tab 的 session 不在当前 sidePanel 中自动展示。
- [x] 增加 smoke/静态测试
  - [x] 覆盖 `tabAssistantContexts` 的创建、恢复和清理。
  - [x] 覆盖 action open 路径不创建 session。
  - [x] 覆盖首条消息创建 session 并绑定 tab。
  - [x] 覆盖历史列表不展示临时 context。
  - [x] 检查 background 继续复用 `ensureTabGroup` 和 `showStaticIndicator`。
- [ ] 手动验收
  - [ ] tab A 打开助手后，Blade 分组和页面连接标识立即出现。
  - [ ] tab A 不发送消息时，BA 历史不出现空 session。
  - [ ] tab A 发送首条消息后，BA 历史出现该会话。
  - [ ] 切换 tab B 后，不显示 tab A 对话。
  - [ ] tab B 点击插件后，创建自己的临时 context。
  - [ ] 回到 tab A 再打开助手，恢复 tab A 原会话。
  - [ ] agent 操作中新开 tab 时，不自动 takeover，新 tab 需要用户显式打开或继续。

## 新一轮测试
* 历史界面显示Internal Server Error
* 打开新的页面，侧边栏没有消失。侧边栏是和当前页面绑定的，打开新的页面不应出现侧边栏，用户点击助手才会出现侧边栏
* 打开新的页面，再返回刚才助手操控的界面时，有的界面会话内容会消失，既然在ba的聊天历史里有助手的聊天历史，说明聊天历史是存储了起来的，分析一下为什么历史界面没有，返回操作过的界面也没有刚才的对话
* 在刚打开助手，但是还没有发送消息时，侧边栏的界面显示的ui可以调整和绑定session后一致，区别只是这时候还没绑定session

## 本轮问题分析与修改方案

- 历史界面 `Internal Server Error`：根因判断为 extension history route 复用了通用 session 序列化和 `engine.list_sessions(limit=None)`，对部分 session 字段/engine 实现假设过强，任一异常会把接口打成 500。方案：extension history 改为分页扫描用户 session，不传 `limit=None`；使用 `_safe_browser_extension_session_dict` 做保守序列化，避免单个字段异常导致整个历史接口不可用。
- 新 tab 仍显示侧边栏：Chrome side panel 打开后更接近 window 级展示，不会因为 tab 切换自动关闭。方案：监听 `chrome.tabs.onActivated/onUpdated`，按当前 tab 是否存在 `tabAssistantContext` 调整 `chrome.sidePanel.setOptions({ enabled })`；没有主动打开过助手的 tab 禁用本扩展 side panel，用户点击助手时再启用。
- 返回原 tab 会话内容消失：历史接口 500 会导致 React shell 无法把浏览器助手 session 写入 agent-kit session store；回到原 tab 时即使有 `tabAssistantContexts[tabId].sessionId`，ChatView 也可能缺少 session 元数据和 active session。方案：根据 tab context 恢复 sessionId 时，先构造轻量 session 元数据并 `upsertSession + setActiveSession`，让 ChatView/socket bridge 能继续订阅和展示。
- 未发送首条消息前 UI 不一致：之前临时态手写 textarea，和 BA ChatView 的 composer 不一致。方案：Pending 状态复用 `@blade-hq/agent-kit/chat` 的 `ChatInput`，首条消息仍只在发送时创建真实 BA session。

## 本轮修改状态

- [x] extension history route 改为分页扫描，不再调用 `engine.list_sessions(limit=None)`。
- [x] extension history route 使用 safe serializer，避免历史接口因 session 字段差异返回 500。
- [x] active tab 切换时同步 side panel enabled 状态，无 tab context 的页面禁用本扩展 side panel。
- [x] 根据 tab context 恢复 session 时写入 agent-kit session store 并设置 active session。
- [x] 未创建 session 前的临时输入态复用 BA `ChatInput`，和绑定 session 后的输入体验保持一致。

## 需求、问题更新
* 助手不需要会话历史功能，删除助手右上角的会话历史与新建会话按钮，ba中助手的历史不用动
* 支持一个助手session绑定多个tab，每个session一个Blade 紫色 tab group标识，当助手在当前界面操作打开新的tab后，新tab归入同一个group，同一个group里的tab侧边栏看到同样的内容。也就是说sidepanel是绑定group的，用户自己新开页面时侧边栏是没有打开的，用户打开侧边栏即新开一个group
* 刚测试的时候，还是没有实现用户自己打开一个新的界面后侧边栏消失，说明侧边栏的内容是绑定了tab，但是侧边栏的可见性没有

## 最新需求确认：group 级助手上下文

- 侧边栏不再提供插件内历史会话入口，也不提供“新建会话”按钮；BA Web 历史能力保持不变。
- 用户在无助手 group 的 tab 点击助手，等价于创建一个新的 Blade group 和临时助手上下文。
- 用户在已有 Blade group 内点击助手，恢复该 group 的助手会话；同一 group 内多个 tab 看到同一份侧边栏内容。
- 一个助手 session 绑定一个 Blade group；agent 在执行中打开的新 tab 自动加入当前 group。
- 用户自己打开的新 tab 或普通新页面不属于旧 group，不应显示旧 group 的侧边栏内容，也不应被旧 session 控制。
- 现阶段的关键问题是：Chrome side panel 本身偏 window 级，可见性不会自然跟 tab/group 绑定；需要显式做 group/tab 可见性控制。

## 待确认修改方案

1. 删除侧边栏历史与新建入口
   - 移除 React sidePanel header 中的历史按钮和新建按钮。
   - 删除/停用 sidePanel 内部历史列表请求和渲染。
   - 保留设置入口、当前会话/页面标题、登录与 BA URL 设置。
   - BA Web 中的浏览器助手历史不改。

2. 将状态模型从 tab context 升级为 group context
   - background 新增或重命名为 `groupAssistantContexts`：`groupId -> { groupId, tabIds, activeTabId, sessionId?, openedAt }`。
   - 保留 `tabId -> groupId` 的索引，用于判断当前 tab 是否属于某个助手 group。
   - 用户点击助手时，如果当前 tab 已属于助手 group，则恢复该 group；否则创建新的 Blade group。

3. 一个 session 绑定一个 Blade group
   - 首条消息创建 BA session 后，把 `sessionId` 写入 group context。
   - WebSocket register/bind 上报 `group_id`、`tab_ids`、`active_tab_id`，服务端执行时仍可指定具体目标 tab。
   - 同一 group 内任意 tab 打开 sidePanel，都使用同一个 `sessionId` 和 ChatView。

4. agent 打开的新 tab 自动加入当前 group
   - background 在处理 `action === "open"` / `new_tab` 成功后，如果该操作属于已绑定 session，则把新 tab 加入该 session 的 Blade group。
   - 新 tab 加入 group 后显示相同 Blade 紫色 group 标识，并继承当前 session 的侧边栏内容。
   - 用户自己手动打开的新 tab 不加入任何 group。

5. 修复 sidePanel 可见性
   - 监听 `tabs.onActivated/onUpdated`，如果当前 tab 不属于助手 group，则禁用本扩展 sidePanel 或显示空白/关闭提示，避免旧会话内容留在新 tab。
   - 如果当前 tab 属于助手 group，则启用 sidePanel，并让 React shell 根据 `groupId` 恢复该 group 的 session 或临时态。
   - 由于 Chrome sidePanel API 对“自动关闭”能力有限，优先目标是“新 tab 不展示旧 group 内容”；如浏览器无法程序化关闭 panel，则显示非 group 空态并禁用交互。

6. 测试与验收
   - smoke test 覆盖：无历史/新建按钮、group context、tabId->groupId 映射、agent new_tab 入组、手动新 tab 不入组。
   - 手测覆盖：tab A 打开助手生成 group A；agent 打开 tab A2 自动同组；A/A2 侧边栏内容一致；用户手动打开 tab B 不显示 A 内容；tab B 点击助手生成 group B。

## 本轮 group 级实现状态

- 已移除 React sidePanel 与 fallback sidePanel 内的历史会话按钮、新建会话按钮和 session list。
- background 已从 tab 级临时上下文升级为 `groupAssistantContexts + tabToAssistantGroup`。
- 用户点击插件时创建或恢复当前 tab 所属 Blade group，并立即显示既有 Blade 页面连接提示。
- 首条消息创建 BA session 后写入 group context；同一 group 内所有 tab 共享同一 session 绑定。
- agent 执行 `open/new_tab` 成功后，新 tab 自动加入当前 session 的 Blade group，并广播 `group_tabs_changed`。
- 用户手动打开的非 group tab 不继承旧 group；切换到非 group tab 时 background 会尝试关闭 Chrome sidePanel，并禁用该 tab 的 sidePanel options。
- React sidePanel 通过 `sidepanel:getGroupAssistantContext` / `sidepanel:updateGroupAssistantSession` 读取和写入 group context。

## 本轮自动验证

- `node browser-extension/tests/sidepanel-smoke.test.mjs`
- `pnpm --dir web --filter @blade/browser-extension typecheck`
- `pnpm --dir web --filter @blade/browser-extension build`
- `node --check browser-extension/background.js`
- `node --check browser-extension/sidepanel.js`
- `node --check browser-extension/ba-client.js`
- `git diff --check`

## 本轮待手动复测

- tab A 点击助手后出现 Blade group 和页面连接提示。
- tab A 首条消息后生成 BA session；刷新或重新打开助手恢复同一 group 会话。
- agent 打开的新 tab 自动加入 tab A 所属 Blade group，侧边栏显示同一会话。
- 用户手动打开 tab B 时侧边栏自动关闭；若 Chrome 当前版本不支持程序化关闭，则至少不显示 tab A 内容且当前 tab sidePanel 被禁用。
- tab B 主动点击助手时创建独立 Blade group，不复用 tab A 的 group。

## 测试结果
- 目前新打开tab，侧边栏已经会消失，但是退出速度有点慢，用户是能看到侧边栏关闭的过程的，能否优化一下，尽量在用户切换tab的时候，侧边栏就马上消失了，用户几乎是无感的
- 用户打开助手后，助手绑定当前页面，用户点击退出登录，再重新登录，应该恢复绑定，而不是提示“请点击插件图标连接当前页面”
- 侧边栏助手提出问题需要用户回答时，页面会上下跳动，中断对话后仍会跳动
![alt text](5aaf7ea1-180a-4788-8b5a-d1b288966eef.jpeg)
- 助手点击打开新的tab后，新的tab的侧边栏没有显示，应该显示和原来的tab一样的内容
- 在侧边栏打开的助手，应该提醒助手已经绑定了当前的网页，可以让他在当前网页执行任务。因为使用下来发现很多时候助手会和ba网页一样对话，而不是意识到自己是浏览器助手，比如下图中，用户想让助手在当前网页写一个工作模版，但是助手自己生成了一个
![alt text](1d87e72f-a900-42ae-bbfb-cb8427f1ffca.jpeg)
- 整体ui都需要优化，包括助手界面和登录界面，看一下本项目的ui设计规范，和ba网页的ui风格保持一致，需要的话可以安装前端的skill来实现

## 本轮问题分析与技术方案

- 新 tab 切换后侧边栏关闭有可见延迟：根因是 Chrome side panel 更接近 window 级 UI，之前在 `tabs.onActivated` 后先等待关闭窗口级 panel，再更新当前 tab options。方案调整为 active tab 切换时先对当前 tab `setOptions({ enabled: false })`，立即通知 React shell 刷新，再用 `chrome.sidePanel.close({ windowId })` 关闭窗口面板；`onActivated` 直接使用事件携带的 `windowId`，避免额外 `tabs.get` 往返。
- 退出登录后重新登录丢失页面绑定：根因是 `logoutFromBA()` 清理 token 时同时删除了 `groupAssistantContexts` / `tabToAssistantGroup`，导致重新登录后无法知道当前 tab 属于哪个助手 group。方案调整为退出登录只清理 token、断开 WebSocket、移除运行期 `bindings` 和页面执行标识，但保留 group 助手上下文；重新登录后按保留的 group context 恢复侧边栏上下文。BA URL 修改仍清理全部绑定，因为它代表切换到另一个 BA 环境。
- 助手提问态页面跳动：根因判断为 sidePanel 容器复用 BA ChatView 后，等待用户回答时工具块展开、状态条变化和自动滚动锚点共同改变滚动位置。方案是在 extension shell 范围内增加稳定滚动样式：`.blade-sidepanel-chat` 设置 `overflow-anchor: none` 与 `overscroll-behavior: contain`，并把 ChatView root/composer 加上 sidePanel 专用 class，避免等待回答状态反复触发布局锚定。
- agent 打开新 tab 后没有显示同一侧边栏内容：根因是新 tab 已加入 group，但没有主动启用该 tab 的 side panel options，也没有打开窗口级 side panel；且 `executeNewTab` 先创建临时 Blade group 并等待较长时间，导致同组体验延迟。方案是在 `attachOpenedTabToSessionGroup()` 完成 group/session 继承后调用 `openSidePanelForGroupTab()`，为新 tab 启用并打开同组 side panel；同时缩短 `executeNewTab` 的前置等待，由 attach 阶段负责入组和视觉标识。
- 助手不知道自己应操作当前网页：根因是 UI 有页面连接状态，但首条消息进入 BA runtime 时缺少明确的浏览器助手运行上下文，模型容易按普通 BA 聊天处理。方案是在 extension 首条消息 route 中通过 `browser_safety_context` 注入隐藏运行时上下文，明确“当前 session 已绑定用户网页、优先使用 browser-control/ blade browser 操作页面、高风险动作需确认”；前端 composer 同时显示轻量提示“已绑定当前网页，可让 BA 阅读、点击、填写或执行任务”。
- UI 需要贴近 BA Web：本轮先做低风险收口，不重写 agent-kit 组件。登录面板改成 BA 风格的卡片式入口；设置面板改成卡片/分组样式；页面状态条使用低对比背景；pending 态和已绑定 session 态都使用同一个浏览器助手提示与 ChatInput/ChatView 组合，减少状态切换割裂。

## 本轮实现状态

- [x] active tab 切换时先禁用当前 tab side panel，再关闭 window 级 panel，减少可见关闭延迟。
- [x] 退出登录保留 group 助手上下文；重新登录后可从当前 group context 恢复绑定。BA URL 修改仍清理 token 与绑定。
- [x] agent 打开的新 tab 自动加入当前 session 的 Blade group 后，会启用并打开同组 side panel。
- [x] `executeNewTab` 不再先创建独立 Blade group，避免新 tab 入组前出现短暂错误分组。
- [x] 首条消息通过 `browser_safety_context` 注入浏览器助手运行上下文，展示消息仍保持用户原文。
- [x] ChatView / pending 输入态增加“已绑定当前网页，可在当前网页执行任务”的轻量提示。
- [x] 侧边栏 chat 容器增加滚动锚点稳定样式，降低等待回答时的上下跳动。
- [x] 登录、设置、状态条和 pending 态视觉做了 BA Web 风格收口。

## 本轮自动验证

- `node browser-extension/tests/sidepanel-smoke.test.mjs`
- `pnpm --dir web --filter @blade/browser-extension typecheck`
- `pnpm --dir web --filter @blade/browser-extension build`
- `node --check browser-extension/background.js`
- `node --check browser-extension/sidepanel.js`
- `node --check browser-extension/ba-client.js`
- `python -m py_compile server/src/blade_agent/server/routes/extension_auth.py server/src/blade_agent/server/routes/extension_chat.py server/src/blade_agent/server/app.py`
- `git diff --check`

## 本轮待手动复测

- 用户从助手 tab 切到普通新 tab 时，侧边栏关闭是否足够快；若 Chrome 仍有系统动画，确认至少不会显示旧会话内容。
- 用户在已绑定页面退出登录，再重新登录后，是否恢复当前页面连接状态和原 group 会话。
- 助手等待用户回答时，提问卡片展开和中断后是否仍出现明显上下跳动。
- agent 在任务中打开新 tab 后，新 tab 是否自动加入同一 Blade group，并显示与原 tab 相同的侧边栏会话。
- 在侧边栏直接要求“在当前网页写/填/处理”时，助手是否优先读取并操作当前网页，而不是只生成普通文本回答。

## 最新测试补充：飞书云文档写作与提问态跳动

- 最新会话：`workspace/2026-0703-0209-d6gi`，页面标题为飞书云文档工作周报。
- 复现现象 1：助手向用户提出问题时，侧边栏消息区出现上下跳动；中断对话后仍有可见跳动。
- 复现现象 2：用户在飞书云文档打开助手，希望助手在当前文档里完成周报写作；助手先询问补充信息，随后在工作区写入 Markdown 文件并在聊天里给出内容，没有回到当前网页完成。

### 根因判断

- 提问态跳动不是 BA ChatView 功能错误，而是浏览器侧边栏窄视口下复用 BA ChatView 时，`AskUserQuestion` 工具块展开、等待回答状态变化、停止状态变化与滚动锚点共同触发布局重算。为避免影响 BA Web，本问题只在 extension shell 范围内通过样式稳定处理，不改 BA 通用 `MessageList` / `ChatView`。
- 飞书云文档写作跑到聊天/文件里，根因不是缺少浏览器上下文，而是当前 `browser_safety_context` 表达偏弱，使用了“优先”语气，模型仍可能沿用普通 BA 工作区习惯生成文件。最新会话中首条消息已经注入浏览器助手上下文，但没有形成“当前网页任务必须先在页面内完成”的产品规则。

### 最终最小改动方案

- 不新增 `BrowserExtensionChatView`，继续复用 BA `ChatView`，确保消息、思考、工具调用、AskUser 提问与回答、流式输出都保持 BA 原有呈现。
- 不改 BA 通用聊天代码；只改浏览器助手侧代码。
- 在首条消息通过 `/api/browser-extension/sessions/{session_id}/send` 注入隐藏 runtime prompt，展示消息仍保持用户原文。
- 将浏览器助手 runtime prompt 从“优先操作网页”升级为产品规则：
  - 当前任务默认发生在用户正在看的网页或文档里。
  - 用户说“这里”“当前页面”“这个文档”“帮我写/填/改/整理”时，必须先面向当前网页完成。
  - 不得用本地文件或纯聊天回复替代当前网页操作；只有用户明确要求生成文件，或页面不可编辑/无法操作时，才把内容保存到工作区或仅在聊天中给出。
  - 缺少信息可以先问用户，但用户回答后仍应回到当前网页完成任务。
- 继续保留 sidePanel 的轻量提示“已绑定当前网页，可让 BA 阅读、点击、填写或执行任务”，帮助用户形成正确预期。
- 提问态跳动继续通过 `.blade-sidepanel-chat`、`.blade-sidepanel-composer`、滚动锚点与窄视口样式在插件范围内缓解，不引入 BA 通用组件改动。

### 不采用的方案

- 不做基于 `Write` 工具名的拦截。该方案过于 case-by-case，且会误伤用户明确要求生成文件的场景。
- 不新增助手专用 ChatView。虽然可以强制所有消息走 extension endpoint，但会带来 UI、思考展示、AskUser 回答协议、停止行为与 BA ChatView 细节不一致的风险，不符合本轮“最小改动、复用 BA 展示”的目标。

### 本轮验证要求

- 自动验证：
  - smoke test 断言侧边栏绑定 session 后仍使用 BA `ChatView`。
  - smoke test 断言首条 extension send 仍注入 `browser_safety_context`。
  - smoke test 断言 runtime prompt 包含“必须先面向当前网页完成”“不得用本地文件替代”“当前页面不可编辑”等强约束。
- 手动复测：
  - 在飞书云文档打开助手，让助手“在这里帮我写一个工作周报模板”，观察助手是否先读取/操作当前网页，而不是默认写本地 Markdown 文件。
  - 助手提问并等待用户回答时，观察侧边栏是否仍明显上下跳动；如仍明显，再评估是否需要更深入地调整 BA 通用消息列表滚动策略。

### 测试
* 向用户提问时，页面跳动问题仍存在，如图中所示，提问会在下图两个状态反复转换，导致页面来回抖动
![alt text](b33a4646-635c-4752-b348-6bfc6f542064.jpeg)
![alt text](image-1.png)
* 助手通过ref方式点击右侧“待改进”部分时，$ blade browser click --ref ref_69，但是实际点击位置在左侧“做得好的”部分，导致内容填充错误，这是因为右侧的侧边栏的存在导致点击位置偏差吗
![alt text](8f204365-6e70-4dc7-808a-14a12d5062c4.jpeg)
* 输入跟进人后，页面出现选择弹窗，似乎助手看不到这个，后续操作因为弹窗存在没能完成
error: 页面操作失败：Element ref_99 is covered by another element. Run read again or choose a visible control.
建议：元素当前不可见或不可点击，ref 可能已过期；重新全量 read 获取最新页面状态，不要继续点击旧 ref。
![alt text](image-2.png)

## 最新问题分析与修复方案

- 提问态来回跳动：根因确认是 React sidePanel 每 1.5 秒刷新插件 shell 状态时，会根据 `groupAssistantContext` 重新 `upsertSession(sessionFromGroupContext(context))`，而 `sessionFromGroupContext()` 固定返回 `status: "created"`。这会覆盖 BA socket 推送的 `waiting_for_input` 状态，导致 `AskUserQuestion` 卡片在“等待回答”和普通工具块状态之间反复切换。修复方案：sidePanel 轮询只在 agent-kit store 尚无该 session 时补充轻量 session 元数据；如果 session 已存在，不再覆盖 status/updated_at；同时只有 active session 变化时才调用 `setActiveSession`，避免反复触发 session detail 拉取。
- `click --ref` 看似受右侧侧边栏影响：代码判断不是简单坐标偏移。`read` 输出的 rect 与 `click` 使用的 CDP 坐标都在网页 viewport CSS pixel 坐标系内，Chrome side panel 不需要手动补偿宽度。更可能的原因是多列布局/同名字段场景下选错 ref，或页面状态变化后继续使用旧 ref。修复方案：浏览器助手运行上下文补充操作规则：多列/分区页面必须依据标题、region、context、rect 选择目标，可先 `read --ref` 目标容器；不要按 ref 顺序猜，也不要手动加减侧边栏宽度。
- 跟进人输入后弹窗遮挡：根因是输入动作触发了候选选择浮层，后续仍继续操作旧 ref，导致 `Element covered`。修复方案：浏览器助手运行上下文补充恢复规则：点击、输入、选择后如果出现弹窗、候选项或 covered 错误，先 `wait/read` 处理当前可见弹窗或候选项，不再复用旧 ref。

## 最新实现 TODO

- [x] sidePanel 刷新 group context 时，不覆盖已存在 BA session 的实时 status。
- [x] sidePanel 只在 active session 变化时调用 `setActiveSession`。
- [x] 浏览器助手 hidden runtime prompt 增加多列/ref 选择规则。
- [x] 浏览器助手 hidden runtime prompt 增加弹窗/候选项/covered 错误恢复规则。
- [ ] 复测 AskUserQuestion 提问态是否停止在两个状态间来回切换。
- [ ] 复测飞书多列文档中点击“待改进”区域时是否仍错误命中左侧。
- [ ] 复测跟进人候选弹窗出现后，助手是否先读取并选择候选项。

## 浏览器控制 skill 启动协议修复

- 最新会话 `workspace/2026-0703-0738-ccwy` 暴露出新的 prompt 层问题：浏览器助手虽然拿到了“已绑定当前网页”的运行上下文，但没有像 BA 中正常浏览器控制流程一样先执行 `blade skill use browser-control`，因此后续出现了未先 `status`、未稳定按 skill 选择 read 策略、错误写成 `blade browser click ref_2`、以及猜测无 label ref 的问题。
- 对照 `browser-control` skill，弹窗/covered 后重新感知、高风险动作确认、多输入框/同名控件不要猜等规范已经在 skill 内存在，不应在浏览器助手 prompt 中重复维护一套细则。
- 本轮最小修复：只强化浏览器助手 runtime prompt，要求本轮任务一旦涉及网页读取、点击、输入、打开新页、截图或判断当前网页状态，在第一次浏览器操作前必须先通过 Bash 执行 `blade skill use browser-control` 阅读完整操作规范；读取后严格按 skill 的标准操作循环和错误恢复规则执行，不凭记忆直接调用 `blade browser`。
- 当前实现仍只在侧边栏临时态首条消息通过 `/api/browser-extension/sessions/{session_id}/send` 注入 `browser_safety_context`。已有 session 后续消息继续复用 BA `ChatView` 发送链路，不在每轮重复注入完整浏览器助手 prompt。

### 本轮新增验证

- smoke test 断言浏览器助手 runtime prompt 包含 `blade skill use browser-control` 和“不凭记忆直接调用 blade browser”。

## 前端待优化
- 绑定session后，上方会多一个Blade已连接此页面
![alt text](image-3.png)
- 整体ui都需要优化，包括助手界面和登录界面，看一下本项目的ui设计规范，和ba网页的ui风格保持一致，同时适配侧边栏的大小

## 浏览器控制可靠性改进方案

- 最新飞书云文档会话暴露出两类 browser-control 稳定性问题：浮层菜单没有稳定出现在 `read` 输出中，以及截图缩放后坐标没有换算回原始 viewport CSS pixel，导致坐标点击命中左侧导航。
- 已整理为独立方案文档：[browser-control-reliability-improvement.md](browser-control-reliability-improvement.md)。
- 后续实现按“语义 ref 优先 + 可见浮层扫描 + 截图坐标严格换算 + 操作后验证”推进，优先新增 `menu_summary`，再扩展为更通用的 `overlay_summary`。
