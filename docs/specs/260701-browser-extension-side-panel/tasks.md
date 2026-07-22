# 实施计划

## MVP 范围

MVP 目标：用户安装插件后，无需手填 token；点击插件打开侧边栏；登录 BA 后在当前 tab 立即创建或恢复 Blade group 并显示既有 Blade 页面控制标识；用户发送第一条消息时才创建 BA session，避免空会话进入历史；对话进入 BA Web 历史；浏览器读取、截图、点击、输入等能力继续复用现有插件执行链路；一个助手 session 绑定一个 Blade group，同一 group 内多个 tab 共享同一侧边栏会话。

## MVP 必做任务

- [x] 1. 侧边栏入口与基础框架
  - 在 `browser-extension/manifest.json` 增加 `sidePanel` 权限和 side panel 页面配置
  - 新增 `sidepanel.html`、`sidepanel.js`、`sidepanel.css`
  - 点击插件图标默认打开侧边栏
  - 保留旧 popup 作为 fallback/debug 入口，不作为主体验
  - 侧边栏顶部展示 BA 浏览器助手、连接状态、当前页面标题/域名、设置入口
  - _完成标准：加载插件后点击图标打开侧边栏；旧 popup 仍可用于回退调试_
  - _需求：1, 8_

- [x] 2. 默认 BA URL 与设置
  - 支持构建或部署时注入默认 BA URL
  - 首次安装后默认使用内置 BA URL，不要求用户手动填写
  - 在设置中提供 BA URL 修改入口
  - 修改 BA URL 后清理当前授权状态、连接状态和 tab 绑定状态
  - BA URL 不合法或连接失败时展示用户可理解的提示
  - _完成标准：默认 URL 可直接用于登录；改 URL 后必须重新登录_
  - _需求：1, 8_

- [x] 3. 插件 OAuth 登录与持久登录
  - 实现未登录、授权中、已登录、刷新中、登录失效状态
  - 点击“登录 BA”后打开 BA 授权页
  - 授权成功后保存 access token、refresh token、过期时间和用户信息
  - access token 过期时自动用 refresh token 续期
  - Chrome 重启、电脑重启后，在 refresh token 有效时保持登录
  - 支持退出登录，并清理 token、连接状态和 tab 绑定状态
  - 确保 token 不进入 content script、页面注入脚本或网页上下文
  - _完成标准：用户无需复制 token；重启 Chrome 后默认仍是登录态_
  - _需求：2, 7_

- [x] 4. BA 授权端与插件 OAuth client
  - 为浏览器助手配置固定 OAuth client 与 redirect URI
  - 新增或复用 BA 授权确认页，展示插件权限范围
  - 支持 code 换 token、refresh token、revoke
  - 覆盖 refresh token 过期、撤销、用户权限变化、BA URL 修改等失败场景
  - 支持企业私有分发所需的固定 extension id 与 redirect URI 配置
  - _完成标准：插件可完成完整授权闭环，服务端可撤销授权_
  - _需求：2, 8_

- [x] 5. extension-safe BA client
  - 从 `@bladeai/agent-core` 抽出或新增可在 extension side panel 运行的 API client
  - 提供 TokenProvider，统一注入 bearer token 和刷新逻辑
  - 复用 BA session、chat、history、stop、streaming 能力
  - 避免依赖 BA Web cookie、BA Web 路由和普通页面 localStorage 假设
  - 支持 sidePanel 与 background 的消息边界，不让 content script 直接调用 BA API
  - _完成标准：侧边栏通过 BA client 创建会话、发送消息、订阅流式事件，不新建本地聊天系统_
  - _需求：3_

- [x] 6. 侧边栏 chat 与 BA 历史
  - 侧边栏支持新建来源为 `browser_extension` 的 BA session
  - 支持继续浏览器助手历史 session、加载历史消息、发送消息、流式展示、停止任务
  - 消息、智能体回复和浏览器执行记录写入 BA 历史
  - BA Web 历史列表展示“来自浏览器助手”来源标识
  - 侧边栏失败重试时保留输入框草稿
  - _完成标准：侧边栏发起的对话可在 BA Web 中继续查看和继续对话_
  - _需求：3, 9_

- [x] 7. 移除侧边栏历史与新建入口
  - 删除侧边栏右上角历史会话按钮
  - 删除侧边栏右上角新建会话按钮
  - 侧边栏不再请求或渲染浏览器助手历史列表
  - BA Web 中浏览器助手历史保持不变
  - 用户在无 group 的 tab 点击助手即创建新的 Blade group 和临时上下文
  - 用户在已有 group 的 tab 点击助手即恢复该 group 的当前会话
  - _完成标准：侧边栏顶部只保留当前会话/页面标题、设置入口和必要状态；不存在插件内历史/新建会话交互_
  - _需求：3_

- [x] 8. 当前页面上下文与 Blade group 绑定
  - 打开侧边栏时，立即创建或恢复当前 tab 所属 Blade group 的助手临时上下文
  - 打开侧边栏后立刻复用既有浏览器控制视觉反馈，显示顶部 `Blade` tab group / 页面连接提示
  - 用户未发送消息时不创建 BA session，不写入 BA 历史
  - 用户发送第一条消息时，创建 `browser_extension` session 并绑定当前 Blade group
  - 当前 Blade group 已有关联非空 session 时，重新打开助手应恢复该 session
  - 首次读取或操作当前页面时展示轻量提示
  - 复用或扩展现有 `/api/browser/ws` 将当前 Blade group 绑定到 BA session
  - sidePanel 查询当前 active tab 只用于开始或恢复当前 group 助手
  - 用户切换到非 group tab 时，不显示旧 group 的侧边栏内容
  - 停止控制时解除 group 绑定并同步侧边栏、BA session、页面视觉指示
  - _完成标准：打开助手即显示当前页面已连接；未对话不产生空历史；一个 session 绑定一个 Blade group；切换到非 group tab 不显示助手内容_
  - _需求：4, 5, 6_

- [x] 9. MVP group 执行链路适配
  - 保持 background.js 作为 WebSocket、页面控制、debugger attach 的执行中枢
  - sidePanel 不直接读取网页、不直接截图、不直接 attach debugger
  - 所有读取、截图、点击、输入、导航都使用 server 下发的绑定 `group_id` 与目标 `tab_id`
  - 截图目标必须属于绑定 group，不能猜当前 active tab
  - content script 的鼠标、意图气泡、停止按钮消息只发给绑定 group 内目标 tab
  - agent 操作产生的新 tab 自动加入当前 session 的 Blade group
  - 同一 group 内任意 tab 打开侧边栏时显示同一 session 内容
  - 用户自己打开的新 tab 不属于旧 group，不自动显示侧边栏内容
  - sidePanel 关闭时不自动停止任务，页面停止入口和 BA 历史仍然有效
  - _完成标准：sidePanel 加入后，现有 read/screenshot/click/type/navigate 能力仍按绑定 group / tab 正确执行_
  - _需求：5, 6_

- [x] 10. 执行反馈复用与事件一致性
  - 侧边栏消费 BA 现有流式投影事件
  - 复用 BA 对话中的浏览器工具调用和执行结果展示
  - 复用插件页面鼠标、意图气泡、停止按钮
  - 如现有事件缺字段，补充绑定页面、等待确认、停止原因等 metadata
  - BA Web 和侧边栏查看同一 session 时，执行事件语义一致
  - _完成标准：用户在侧边栏和 BA Web 看到的是同一套执行历史_
  - _需求：6_

- [x] 11. 安全确认与敏感页面策略
  - 定义高风险动作确认协议与确认事件持久化
  - 高风险动作包括提交表单、付款、删除、发送消息/邮件、上传/下载、授权登录、修改权限配置
  - 建立敏感页面判断与强确认策略
  - 在提示词和工具层加入网页内容不可信输入边界
  - 覆盖网页 prompt injection、token 泄露、防绕过确认等测试
  - _完成标准：高风险动作不会在用户无确认时执行；网页内容不能绕过用户指令和确认机制_
  - _需求：7_

- [x] 12. 企业部署与灰度开关
  - 支持构建时注入默认 BA URL、OAuth client、功能开关
  - 支持固定 extension id 与私有分发说明
  - 增加 side panel / OAuth / popup fallback 功能开关
  - 更新插件下载与安装说明
  - 权限收敛不作为 MVP 前置条件；MVP 可先保持现有权限，后续再评估 `<all_urls>` 收敛
  - _完成标准：内部 dogfood 可通过开关启用侧边栏，并可回退旧 popup_
  - _需求：8_

- [ ] 13. MVP 验证与回归
  - 验证首次安装无需手填 token 完成登录
  - 验证 Chrome 重启、电脑重启后保持登录
  - 验证任意网页 30 秒内打开侧边栏并发起任务
  - 验证侧边栏会话只显示浏览器助手会话
  - 验证侧边栏任务出现在 BA 历史并可继续
  - 验证用户切换 tab 后不会误操作新页面
  - 验证 agent 打开新 tab 后不会自动接管
  - 验证停止控制后智能体无法继续操作页面
  - [x] 根据手动测试记录补齐 BA 授权确认页
  - [x] 根据手动测试记录修复侧边栏工具 JSON 原样输出问题
  - [x] 根据手动测试记录增强当前 tab 绑定与断线重连注册
  - [x] 根据手动测试记录补齐浏览器助手会话来源元数据与历史列表识别
  - [x] 根据手动测试记录优化侧边栏聊天布局
  - [x] 将侧边栏 chat 主体迁移为优先复用 `@blade-hq/agent-kit/chat` 的 `ChatView`
  - [x] 增加 extension chat adapter，处理 token、BA URL、socket 初始化、session source 和 tab 绑定
  - [x] 将历史、新建、设置迁移到右上角图标入口
  - [x] 将账号、退出、BA URL 设置移动到设置面板内
  - [x] 修复连接中状态不自动刷新，background 状态变化后通知 sidePanel
  - [x] 移除登录后持续显示的说明性 empty state
  - [x] 新增 React sidePanel 目标实现文件，明确复用 `@blade-hq/agent-kit/chat` 的落点
  - [x] 将 React sidePanel 接入 Vite 构建，并将 manifest 主入口切到本地打包产物
  - [x] React sidePanel 支持创建 `browser_extension` session、注册到 agent-kit session store、绑定当前 tab
  - [x] React sidePanel 支持通过 extension endpoint 加载浏览器助手历史会话
  - [x] 根据新一轮测试记录补齐 React 设置面板的登录、退出、BA URL 修改功能
  - [x] 根据新一轮测试记录补齐未登录态登录入口
  - [x] 根据新一轮测试记录将 header 产品名改为当前会话/页面标题，避免与 Chrome side panel 标题重复
  - [x] 根据新一轮测试记录将历史、新建、设置改为图标按钮
  - [x] 根据新一轮测试记录降低 React sidePanel 内 ChatView 字号
  - [x] 根据新一轮测试记录显示当前页面连接状态，并在非绑定 tab 隐藏当前会话 ChatView
  - [x] 根据新一轮测试记录让历史列表接口错误可见，避免静默空列表
  - [x] 根据最新确认调整为 tab 级临时助手上下文：打开助手立即连接当前 tab，但首条消息前不创建 BA session
  - [x] 打开助手后立即复用既有顶部 `Blade` tab group / 页面连接提示
  - [x] 建立 `tabId -> pending context / sessionId` 映射，回到同一 tab 再打开助手时恢复该 tab 的非空会话
  - [x] 用户打开新 tab 后不自动显示其他 tab 的助手内容；只有在新 tab 主动点击插件图标才打开该 tab 的助手
  - [x] 首条消息发送路径中延迟创建 session、绑定当前 tab、注册到 agent-kit store，并避免空 session 写入 BA 历史
  - [x] 历史列表过滤空临时上下文，仅展示已有实际对话的 `browser_extension` session
  - [x] 根据最新需求删除侧边栏历史会话按钮与新建会话按钮
  - [x] 根据最新需求改为一个助手 session 绑定一个 Blade group
  - [x] agent 操作打开的新 tab 自动加入当前 session 的 Blade group
  - [x] 同一 Blade group 内多个 tab 打开侧边栏时显示同一 session 内容
  - [x] 用户自己打开的新 tab 不显示旧 group 的侧边栏内容
  - [x] 修复 sidePanel 可见性与 Chrome window 级 side panel 行为不一致的问题
  - [x] 优化 active tab 切换时的 sidePanel 关闭路径，先禁用 tab 级 sidePanel 再关闭 window 级 panel，减少可见延迟
  - [x] 退出登录时保留 group 助手上下文，重新登录后恢复当前页面绑定；BA URL 修改仍清理绑定
  - [x] agent 打开的新 tab 加入 group 后主动启用并打开同组 sidePanel
  - [x] 首条消息注入浏览器助手运行上下文，提醒智能体优先操作当前网页
  - [x] 侧边栏 composer 显示当前网页已绑定提示，降低用户和智能体把侧边栏当普通 BA 对话的概率
  - [x] 稳定侧边栏 chat 滚动锚点，缓解等待用户回答时页面上下跳动
  - [x] 优化登录、设置、页面状态条和 pending 态 UI，使其更贴近 BA Web 风格
  - [x] 将侧边栏用户可见文案从 `tab`、`会话组`、`绑定` 等内部术语改为“当前网页”“这个对话”“在当前网页继续”等业务语言
  - [x] 优化授权登录页文案，用“阅读当前网页 / 操作当前网页 / 保存对话记录”的短文案说明核心能力
  - [x] 授权登录页用一句话补充权限边界：不读取全部浏览器历史，不在未打开助手的网页上自动操作
  - [x] 退出登录后将未登录态的“连接设置”和“继续使用浏览器助手”合并为一个分块，并将连接地址设置放在登录入口之前
  - [x] 退出登录再登录后，如果当前网页仍属于原浏览器助手上下文，自动恢复原对话界面并避免显示“未绑定/当前 tab 不会接管”的中间页
  - [x] 调整非当前网页提示，使用“这个对话正在另一页继续 / 在当前网页继续”等用户可理解文案
  - [x] 优化登录、设置、页面连接、临时输入态和非当前网页提示的轻量 UI，避免多层卡片堆叠
  - [x] 修改 React sidePanel 后重新构建 `browser-extension/dist`，确保 Chrome 重新加载插件时使用最新界面
  - [x] 缩小侧边栏消息正文、输入文字、输入区留白和操作按钮，且样式限定在 sidePanel 命名空间内
  - [x] 将浏览器助手运行协议迁移到 `_runtime_content`，确保公开消息正文始终只含用户输入
  - [x] 补充运行协议展示隔离和模型上下文恢复测试
  - [ ] 复测本轮手动测试发现的问题
  - _完成标准：MVP 验收指标全部通过，并记录手动验证结果_
  - _需求：9, 10, 11_

## MVP 不做 / 后续增强

- [ ] 后续 1. 跨 group 多任务编排
  - 一个用户同时管理多个 Blade group 的任务概览
  - group 合并、拆分、迁移 session
  - 侧边栏内跨 group 搜索和切换
  - 跨域继续执行时展示更完整的页面组拓扑
  - _说明：MVP 只做一个 session 对应一个 Blade group，不做跨 group 编排_

- [ ] 后续 2. 权限收敛
  - 评估从 `<all_urls>` 收敛到 `activeTab`、`sidePanel`、`scripting` 等更窄权限的可行性
  - 逐项验证 content script 注入、截图、CDP/debugger attach、跨域页面操作是否受影响
  - _说明：MVP 可先保持现有权限，避免打断已验证的执行层_

- [ ] 后续 3. 更完整的会话管理
  - 会话搜索、归档、删除、置顶
  - 浏览器助手会话与 BA 全部历史的高级筛选
  - _说明：MVP 不在侧边栏提供历史列表；历史管理在 BA Web 中完成_

- [ ] 后续 4. 扩展 chat 能力
  - 文件上传
  - 多模型切换
  - 复杂工作流编辑
  - _说明：MVP 只做文本对话、流式展示、停止任务和浏览器执行反馈_
