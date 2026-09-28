# 后台唤醒边界与可见说明

解决 #2954。生产 beta.87 的实际链路是：会话完成 → 30 分钟空闲回收沙盒 → 页面重连启动沙盒 → 旧后台静态服务器被合成为 lost → 隐藏的内部消息启动约 100 秒续跑。

## 行为

- 只有 succeeded / failed 这种确定的任务结果可以主动唤醒空闲会话。lost 只说明进程失联，没有结果；cancelled 表示已停止。两者仍保留真实任务状态和后续运行中的上下文通知，但不单独触发模型运行，不把 lost 一律声称为正常休眠。
- 正常后台结果仍经现有 Registry 的 take / mark / unmark 递送。唤醒入口只领取触发本轮的确定结果；忽略项不被错误确认已送达，进入已有运行后仍可由 loop 正常消费。
- 每次后台唤醒的输入都带来源标记。聊天中显示一张小卡片：「后台任务已结束」「助手已自动继续处理结果」。卡片没有用户头像、编辑/重试/回溯按钮，不成为用户提问导航点。内部任务 ID、日志路径与提示词仍不直接展示。

## 实现与覆盖

1. Engine、Registry 轮询和运行时释放共用 WAKE_STATUSES 判断哪些终态仍需自动处理。lost/cancelled 不维持轮询或阻止空闲运行时释放，磁盘通知留待下一次 active loop 读取；无唤醒结果的完成回调在既有会话占用保护下主动复用运行时释放入口，避免仅修改“允许释放”的判断却没有后续调用。不修改 reaper、超时或容器状态模型。运行中 loop 的通知递送保持不变；不新增 daemon 专属行为。
2. 仅任务完成回调使用 `start_reason="background-completion"`；定时任务、协作空间、看板通知继续使用原有 `background`，不生成完成卡片。ChatRequest 已有 start_reason，orchestrator 将 completion 来源写入输入消息的 `_start_reason`，同时在现有 user:message 事件带 start_reason。不新增消息事件或握手规则。
3. Python / Go / SDK 历史投影与 SDK 流式投影都将该标记转成现有 system_notification block，notification_type=bg:wakeup；原始输入文本仍用于模型与内部消息判定。仅识别新写入的明确来源，不反向猜测旧历史的文本含义。
4. agent-client 提供唯一的卡片判定；agent-react 提供卡片组件，内置 Web 完整、精简和开发者消息视图直接消费。浏览器扩展复用 Web 的同一实现。普通内部提醒继续隐藏；导航仍排除内部输入。

## 验证

回归覆盖 lost/cancelled 不唤醒、成功/失败唤醒、混合队列只确认实际领取项；真实 orchestrator 同时生成持久化来源与实时来源；三种历史投影与实时投影保留相同的卡片 block；Web 和 SDK 均渲染一张卡片且不暴露提示词/用户操作。运行相关 Python、Go、前端检查及浏览器卡片验证。

Python 仅在已有收尾路径增加线性内存过滤和常量字段赋值，没有新增同步 IO；失联收尾复用现有异步运行时释放与连接断开入口，不调用模型；用大队列过滤计时补充功能证据。

## 非目标

不自动重启临时服务，不修改空闲回收时长，不新增环境变量，不实现 #1989 的 Inbox / ChatLease 重构，不迁移旧历史，不部署生产。

## 验收记录

- Python：Registry、runtime、orchestrator chat/engine、history builder、Socket.IO projection 共 210 用例通过，4 个既有环境相关用例跳过。
- Go：`go test ./internal/host/projections` 通过，新增来源标记历史投影验证。
- 前端：SDK 双通道/内部消息、SDK 可见性/导航、Web 分组/开发者视图共 135 用例通过；全 workspace 类型检查、生产构建、API 报告与体积门禁通过。
- Chrome：用实际 Web / SDK MessageList 加入生产同形状的后台输入；分别从 raw user:message 和持久化 history 重建消息，切换两种输入后两侧各显示一张卡片。卡片无原始日志路径和用户操作按钮。此为真实组件与投影的受控验收，没有在生产触发新任务或重跑 30 分钟休眠。
- Engine 唤醒筛选处理 10000 条 lost 通知，100 次中位 0.142 ms、最大 0.180 ms（不含后续异步连接释放）；无模型调用。该数据是本机内存路径耗时，不代表生产总请求延迟。

- 主分支同步后的原生编译检查：526 个 Python 模块通过；失联/取消通知不再维持 poller，释放后可由新 Registry 从磁盘读取的回归通过。

- 精简视图：行投影在用户文本转换前识别唤醒标记，渲染同一共享卡片；补充行投影与 DOM 回归，确认没有内部指令或用户操作。
