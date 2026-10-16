# 验证记录

## 运行时

- `go -C ba test ./internal/runner/loop ./internal/runner/llm ./internal/runner ./internal/server ./internal/host/projections ./internal/runner/tools -count=1 -timeout=150s`：六个包通过。覆盖已有暂停、停止、模型重试、历史和队列逻辑。
- `go -C ba test -race ./internal/runner/loop ./internal/runner/llm -run '^TestSteer|^TestStopSettles|^TestLateTool' -count=1 -timeout=60s`：验证一秒截止、连续输入不延长等待、可用结果优先、Bash/Edit/lazy/子智能体的自动结果交付、批次执行顺序、半成品参数丢弃与原工具归属以及引导后停止时的结果收尾。
- `TestLateToolResultReplacesPendingPairAndMergesSteers`：迟到结果回到原调用配对位置，相邻 user 合并，原历史数据保持不变。

## 真实执行

`go -C ba test -tags integration ./internal/runner/tools -run '^TestSteerRealCurlAndLazy$' -v -count=1 -timeout=60s`

隔离的 `python:3.12-bookworm` 容器内执行真实 curl，HTTP 服务用可控信号扣住 response；lazy 路径经过生产 Dispatcher、lazy 路由及 serverapi HTTP 客户端调用受控插件服务。模型输出和业务准备服务由测试固定，以便判断消息与工具结果的时序。

| 场景 | 首次验证结果 |
| --- | --- |
| curl 请求已到服务端，收到新消息 | 约 1.219 秒后下一次模型请求已包含新方向，此时 HTTP response 仍未释放 |
| lazy tool 请求已到服务端，收到新消息 | 约 1.215 秒后下一次模型请求已包含新方向，此时工具 HTTP response 仍未释放 |
| 释放 response | 两种场景真实结果均自动进入后续模型请求，HTTP 请求计数均为 1 |

耗时包括沿用的 200ms 命令观察间隔和一秒等待窗口。容器随测试清理。本验证覆盖真实命令/HTTP 与生产调度和工具入口；BSS 部署连接未在本次测试中启动，curl 的测试执行适配器将命令送入隔离 Docker 容器。

## 共享 SDK 与界面

- agent-client 全套：654 项通过，2 项沿用跳过；补充迟到结果历史归属后，相关 117 项再次通过。
- agent-react 全套：805 项通过，21 项沿用跳过。覆盖轻输入、富输入、ChatPanel、ChatView、消息历史与展示。
- 两个 SDK 包 typecheck 通过；`pnpm api:update` 无 API 名单差异。
- `pnpm --filter @agent/web build` 与 `pnpm dist:check` 通过：dist 30.6 MB，首屏静态闭包 3.98 MB，沿用当前体积门禁。
- 浏览器使用真实 UserMessageBubble、ChatInput 和产品 CSS，左右同时展示浅/深主题：待确认正文灰色，确认正文为各主题正常正文色，无消息下方“发送中”行。临时预览文件已清理。
- macOS / Windows 平台快捷键回归验证提示与实际 Cmd / Ctrl + Enter 一致；Enter 传引导意图。富输入与轻输入共用同一平台判断。

本期调整已有运行中发送入口的默认意图，附件、引用等输入沿用当前准入规则。改动在共享 SDK 内完成，Web、扩展与嵌入 ChatView 消费同一实现；未对扩展和外部嵌入宿主做单独浏览器登录验收。

- 最终相关 Go 回归再次通过：loop 114.541s、llm 71.125s、server 24.309s。最后的结果提交收口与停止收尾经 race 回归通过。
- `go vet` 与前端 lint 通过；lint 沿用现有 warning，新增代码无 lint error。
- 嵌入式 SDK 浏览器回归：58 项全部通过；同步 PA 无边框外观与圆角 fixture，验证主题变量和宿主普通 CSS 覆盖继续生效。消息确认色继续使用公开的 user-msg-fg 变量。
- 终审修正：依赖工具由历史所有者在前序结果与工作目录确认后启动，最终提交及等待用户回答先收齐 pending 工具。新增确认成功/失败、最终提交/提问暂停四个场景；修复前版本通过 Go overlay 复现四项失败，修复后相关 race 回归通过（18.193s），真实 curl/lazy 再次通过且每项 HTTP 请求仍为 1。
- 上述收口后的执行循环全量回归通过（117.170s），Go vet 通过。
- 收尾等待期间再次发送引导消息：最终提交与提问暂停两种场景都能在工具 response 仍被扣住时再次进入模型；相关 race 回归通过（20.254s），Go vet 通过。
- 依赖资格审计：pause/terminal 阻止执行必须传递到第三个及后续工具；新增两种控制结果的三调用链用例，以及排队工具启动时间用例。旧版本通过 overlay 复现三项失败，修复后相关 race 回归通过（23.040s），Go vet 通过。尚未启动的 pending 占位省略执行耗时。
- 绑定应用的 SDK：运行中引导/排队沿用本轮已接纳的应用上下文，新一轮发送仍读取 getContext；两种发送意图回归通过。agent-client 全套 657 项通过，2 项沿用跳过。
- pending 标识改为平台消息元数据，不从工具正文推断。Go 和 SDK 历史投影验证同前缀真实 JSON 结果仍为完成，LLM 配对验证保留真实结果；相关三个 Go 包 race、Go vet、前端 lint 均通过。
- 快速工具的统一输入边界：普通结果、terminal、pause 都在结束回复前消费已接收输入，最后一回合自动留出处理新消息的下一步。新增三个零等待场景在旧版本全部复现输入未交付；修复后相关 race 全部通过（23.433s），快速场景重复三轮 race 通过（2.551s），Go vet 通过。
- 错误清理所有权：模型请求报错时先由 finalizer 记录 pending 工具结果，再关闭工具资源。新增单工具/三工具错误回归在旧版本复现遗留 pending，修复后相关 race 通过（27.689s），Go vet 通过。
- 三工具链停止：旧版本与修复后均能取消未启动后继、记录三个最终结果并结束运行，实际执行调用仅一个；取消分支绕过依赖等待，无需增加顺序放行逻辑。
- SDK 文本分段输入：字符串和纯 text 数组均可默认引导，分段按 SDK 语义拼接；混合图片数组不会被当作文本忽略附件。Server 全量通过（17.972s），相关入口与附件准入回归、Go vet 通过。
- 工具自身 panic 或历史写入本身失败后的 outcome 恢复另由 #3691 跟踪；本期完成正常迟到结果、模型错误和用户停止的收尾。
- 排队快捷键提示复用提交条件：关闭运行中发送的宿主、运行中带附件/引用和其他不可提交状态不再显示提示；轻输入与富输入相关 29 项回归、前端 lint 通过。
