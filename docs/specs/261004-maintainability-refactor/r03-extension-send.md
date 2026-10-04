# R03：扩展首发与后续消息共用 SDK 发送契约

关联：Related to #3240；本切片对应 #3243。

## 设计与边界

首发由侧栏完成「确保会话、绑定当前任务标签」的宿主准备，再连接现有 AgentSession 并调用 send。ChatSendOptions 原样进入 SDK 映射，model 的空值按后续 ChatPanel 的方式转换为 undefined；mode 保持 executing。后续发送的 onBeforeSend 复用同一准备函数。创建成功、绑定失败时缓存成功创建的 ID，重试不重新创建；创建失败允许重试。缓存按任务 groupId 与 openedAt 隔离。

后台 sidepanel:command 仍拥有控制权与发送请求，保持窗口/标签归属检查、暂停检查、命令白名单和 runWithControl。chat:send 在这个可信边界添加已有 buildBrowserRuntimeContext，使用标准 app_context 传输，与 message 分开。app_context 使用明确的包装语义：browser_extension.runtime_context 是后台快照，application 完整保留调用方原 app_context（缺省为 null）；不覆盖或假定调用方字段含义。chat:append 的当前协议只有正文与请求身份，不接收 app_context；它与队列命令保持原 payload，运行中不伪称刷新冻结 Context。

删除已无消费者的 sidepanel:sendMessage 窄化分支。没有删除普通 REST endpoint：覆盖扫描确认 bot:submitTask 仍调用 ba-client.chat.send，此外 resumeBrowser 与网页内 AskUserAnswer 也需要它。该保留经本轮 Picker 确认；不扩大 REST 权限、不迁移整个 bot 链路。释放首发的 SDK observer 不停止已被后台接受的 server-owned run。

非目标：共享 ChatInput/HomeInput、协议升级、REST 权限或运行生命周期重写、CI 接线（R19 负责）、远程发布。

## 验证

- sidepanel-sdk-contract.test.ts 执行实际 SidePanelApp 首发 callback 与真实 AgentSession；比较首发和后续消息的 model、thinking_override（含 false）、reasoning_level、kb_ids、topic_asset_refs 和正文，并验证两次都经过 sidepanel:command 和正确窗口
- sidepanel-send-contract.test.mjs 覆盖创建一次、绑定失败复用、创建失败重试、暂停、并发准备、正文与 Context 分离、原 app_context 保留、移出任务组、后台接受不依赖侧栏观察、真实 runWithControl/drainControl 接管等待、append/队列边界
- sidepanel-window 与 bg-control/bot-overlay-stage2 回归通过，覆盖窗口隔离、暂停/续跑、AskUserAnswer 与标签生命周期
- pnpm extension typecheck 和完整生产 build（聊天、ARIA、Socket 三份构建）通过；依赖按冻结 lockfile 从官方 registry 安装，未改 lockfile；最终 typecheck/build 使用官方 pnpm 10.33.0 复验

已知验证限制：sidepanel-smoke 的原有 create_socket_bridge 源码断言仍指向已退役 Python 路径，当前基线的 extension_chat.py 已无该符号，交 R19 接线/退役断言。真实 Chromium state 测试完成编译，但默认 Playwright binary 未安装；系统 Chromium 启动被 Unix socket 沙箱权限阻挡，获准重试后仍遇到执行器挂载错误，未报告浏览器运行通过。

可复现命令（仓库根）：

- node --test browser-extension/tests/sidepanel-send-contract.test.mjs browser-extension/tests/sidepanel-window.test.mjs browser-extension/tests/bg-control.test.mjs browser-extension/tests/bot-overlay-stage2.test.mjs
- web/packages/agent-client/node_modules/.bin/vitest run browser-extension/tests/sidepanel-sdk-contract.test.ts --root .
- cd web && pnpm --filter @blade/browser-extension typecheck && pnpm --filter @blade/browser-extension build
