# 实施计划 · 会话多用户

> 需求：[requirements.md](requirements.md) · 设计：[design.md](design.md)
>
> 每个编号大致对应一个 PR，控制在 8 个变更文件量级。任务 2 天然会碰很多文件，在 PR 描述里说清为什么不拆。

- [ ] 1. 消息作者的形状与投影字段
  - `MessageAuthor` 落在 host 层（群聊 spec 也用它）
  - `TurnProjection` 加**可选** `author`：`host/projections/types.py` 与 `agent-client/src/schemas/projection.ts`
  - `agent-client` 里加共享判定 `shouldShowAuthor()`，两侧 UI 都从这里取
  - `pnpm gen:types:check` 过
  - _需求：2.1、5.3_

- [ ] 2. 访问级别收口（纯重构，行为不变）
  - 三档 `AccessLevel`，Socket.IO 与 REST 共用同一个解析函数
  - `_get_owned_session` / `_get_readable_session` 换成 `require_session_access(..., need=)`
  - **所有调用点显式声明 `need=owner`**，改前改后行为完全一致
  - 跑全量回归断言无行为变化
  - _需求：1.2、1.3、1.4_

- [ ] 3. 参与者数据模型与管理接口
  - `session_participant` 表 + store 层增删查
  - REST：列出 / 添加 / 移除参与者
  - 可添加人选取自 `routes/_org_directory.py` 同组织目录
  - 移除后立即撤销发言与订阅，历史消息保留
  - _需求：1.1、1.5、1.8_

- [ ] 4. 逐条放宽访问级别
  - 按 design.md §3.2 的放宽名单逐个改 `need=participant`
  - `session:subscribe` full 模式让参与者进主房间（不是 `shared_viewer_room`）
  - `chat:send` 保留抢跑校验结构，只换判定档位
  - 全矩阵测试：`owner`/`participant`/`viewer`/无 × 每个改过的入口，REST 与 Socket.IO 各一遍
  - _需求：1.2、1.3、1.6、1.7_

- [ ] 5. 作者落库与双通道投影
  - `chat:send` 写入顶层 `author`；多参与者时写 `_runtime_content` 包裹，单参与者不写
  - `_runtime_content` 已被占用时叠加而非覆盖
  - 流式：`orchestrator/chat.py` 与 `core/runtime/loop.py` 的 `user:message` 负载带 `author`，`builder.ts:onUserMessage` 消费
  - 历史：`_history_dispatch.py` 的 `role == "user"` 分支读顶层 `author`
  - 集群转发路径带上新字段
  - 双通道对拍测试 + 存量历史（无 `author`）测试
  - _需求：2.1、2.3、2.4、2.5、2.7、2.8、5.1、5.2、5.4_

- [ ] 6. 并发发言
  - `chat:send` 命中活跃执行时降级为入队，不再报 "Session already has an active chat"
  - 回执区分 `delivery: "started" | "queued"`
  - `pending_chat_message` 加 `author_id`；`drain_chat_messages` 返回带作者的结构（保持 `limit(1)` 行为）
  - `loop.py:_inject_pending_user_messages` 按作者分别包裹
  - `chat:queue:list` 返回作者；`chat:queue:cancel` 本人可取消自己的
  - 并发测试用确定性调度，不用 sleep
  - _需求：3.1、3.2、3.3、3.4、3.5、3.6、2.6_

- [ ] 7. 参与者名单 Context
  - 以 `prompting/builtin/connected_computers.py` 为模板新增 contribution
  - `form="diff"`；无变化返回 `Absent`；单参与者不注入
  - _需求：4.1、4.2、4.3、4.4_

- [ ] 8. 两侧聊天 UI
  - `agent-react` 与 `apps/web` 的 `UserMessageBubble` 同时改：多参与者时显示头像与展示名
  - 判定共享、样式各自实现；SDK 先行
  - `apps/web/src/agent/` 不得反向 import `@/components/`
  - _需求：2.2、2.3、5.3_

- [ ] 9. 参与者管理界面
  - 会话设置里的加人 / 移人 / 名单，仅内置 Web，不进 SDK
  - _需求：1.1、1.5、1.8_
