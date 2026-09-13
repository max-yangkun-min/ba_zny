# 技术设计文档 · 会话多用户

> 需求：[requirements.md](requirements.md)
> 关联：[260724-multi-user-collab](../260724-multi-user-collab/design.md)（项目成员只读协作，本设计是它明确留下的"后续迭代"）、[260901-chat-rooms](../260901-chat-rooms/design.md)（群聊，另一件事）

## 1. 设计结论

不新增编排层、不新增会话生命周期，在现有 session 上加两样东西：

- **参与者**：一张 `session_participant` 表，把访问级别从两档扩到三档。
- **发言人**：历史条目顶层的 `author` 字段，加上"发给模型的那一份"与"展示的那一份"分离。

其余全部是现有机制的复用：并发发言复用已有的 `chat:append` 待处理队列，名单感知复用 ContextProjector，权限判定复用已有的解析器（扩一档，不新造）。

```mermaid
graph LR
    U1[所有者] --> S
    U2[参与者] --> S
    U3[参与者] --> S
    V[viewer<br/>项目成员/分享链接] -.只读.-> S
    S[一个 session<br/>一份历史 · 一个工作区 · 一个执行现场] --> A[智能体]
```

**一个前提判断**：协作会话的价值恰恰在于所有人共享同一个执行现场——看得见工具调用、计划、产物。所以它不是"只有一个智能体的群聊"，做成群聊会把整套会话投影丢掉。群聊是另一件事，见 `260901-chat-rooms`。

## 2. 消息作者

> 群聊 spec 依赖本节。两处必须是同一套实现，不允许各写一份。

```python
@dataclass(frozen=True, slots=True)
class MessageAuthor:
    kind: Literal["user", "agent"]
    id: str
    display_name: str
    avatar_url: str | None
```

落库位置是**历史条目的顶层字段**，不是 `message.content` 里的文本：

```jsonc
{
  "kind": "message",
  "loop_name": "root",
  "author": { "kind": "user", "id": "u_123", "display_name": "张三", "avatar_url": "..." },
  "message": {
    "role": "user",
    "content": "这个报销单谁看一下",
    "_display_content": "这个报销单谁看一下",
    "_runtime_content": "<message from=\"张三\">这个报销单谁看一下</message>"
  }
}
```

`JsonlHistoryStore._normalize_entry`（`host/sessions/history.py:639`）对未知顶层键原样透传，`client_request_id` 已经是这么用的，加 `author` 零改动。

`_display_content` / `_runtime_content` 的分离是现成机制：`sessions/context.py:413` 重建 LLM 消息时用 `_runtime_content` 覆盖 `content`，投影侧读 `_display_content`。这正好满足需求 2.4（作者出现在发给模型的内容里、不出现在展示内容里），同时避开 CLAUDE.md 的"禁止把提示词拼进用户输入"——包裹的是消息自身的元数据，不是运行时状态注入（后者走 Context contribution，见 §6）。

两条边界：

- **单参与者会话不写 `_runtime_content`。** 发给模型的内容与今天逐字节相同。既避免无谓的行为漂移，也保住 provider 前缀缓存（`orchestrator/chat.py:900` 附近的注释专门讲了这笔账：命中缓存的价格只有未命中的十分之一）。
- **`_runtime_content` 可能已被占用**（浏览器助手协议前缀，`orchestrator/chat.py:944`）。附加作者时必须包在已有改写之外，不覆盖、不丢失（需求 2.8）。

## 3. 访问级别

现状是两档，且分散在两处：`_resolve_session_access_level`（`server/socketio_handlers.py:429`）返回 `owner` / `viewer`；REST 侧是 `_get_owned_session` / `_get_readable_session` 两个函数（`routes/sessions_helpers.py:374/397`）。

新增 `participant`，夹在中间：

| 级别 | 来源 | 读历史 | 看 Context 正文 | 发消息 | 打断 | 改会话配置 / 回溯 | 加人删会话 |
|---|---|---|---|---|---|---|---|
| `owner` | `session.user_id` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `participant` | `session_participant` 表 | ✓ | ✓ | ✓ | ✓ | ✗ | ✗ |
| `viewer` | `session.shared` 或项目成员 | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ |
| 无 | — | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |

> `participant` 行的第 6、7 列**待用户最终确认**。三种取法（发消息+打断 / 只发消息 / 全平权）改的都是同一个解析器的返回值判定。

### 3.1 收口，不逐入口打补丁

`_get_owned_session` 有约 100 处调用：`routes/sessions.py` 35、`solution_name.py` 13、`skill_data.py` 10、`sessions_files.py` 9、`skills.py` 7、`remote_computers.py` 5、`session_extra_info.py` 4…… 逐个改必然漏，而漏掉的表现是"某个接口对参与者莫名 403"，不会报错到任何测试里。这正是 CLAUDE.md 说的"发现改了一个入口漏了另一个时，回到领域概念统一贯通"。

做法分两步提交：

1. **收口且行为不变**：两个 REST helper 换成一个 `require_session_access(engine, session_id, user_id, need: AccessLevel)`，内部复用与 Socket.IO 侧同一个解析函数。**所有调用点显式声明 `need=owner`**，此时行为与今天完全一致，是一次纯重构。
2. **逐条放宽**：单独一次提交，按接口语义把该放宽的改成 `need=participant`。放宽名单在评审里列全，不在实现时临时决定。

顺序反过来做必然出现"某个接口对参与者莫名 403"，正着做即使有遗漏也是偏严不偏松。

### 3.2 放宽名单（评审时逐条确认）

| 类别 | 代表接口 | 目标级别 |
|---|---|---|
| 读历史与投影 | `GET /sessions/{id}/messages`、`session:subscribe`（full） | participant |
| 读工作区文件 | `sessions_files.py` 的 `ls` / 下载 / 预览 | participant |
| 发言 | `chat:send`、`chat:append`、`chat:queue:list` | participant |
| 打断 | `chat:stop` | participant |
| 队列取消 | `chat:queue:cancel` | 本人的可取消，他人的 owner-only |
| 会话配置 | 改模型、切模式、`chat:compact` | owner |
| 历史改写 | 回溯、checkpoint、what-if | owner |
| 状态订阅 | `session:subscribe`（status 模式） | owner |
| 成员与生命周期 | 加人、移人、删会话、导出 | owner |

### 3.3 Socket.IO 侧的两处细节

**`chat:send` 的抢跑校验结构要保留。** `socketio_chat_handlers.py:397` 在 payload 校验之前就 `asyncio.create_task(_require_session_owner(...))` 抢跑，结果供后面 `asyncio.shield` 取用，同时挂在 `_pending_chat_send_ownership` 上供 `chat:stop` 做排队消息的归属核验。改造只把判定档位从 `owner` 换成 `>= participant`，结构不动；`_pending_chat_send_ownership` 里的语义随之变成"发送者有权发言"。

**参与者进主房间。** `session:subscribe`（`socketio_handlers.py:875`）当前按 `access_level == "owner"` 选 `session_id` 还是 `shared_viewer_room`。参与者必须进主房间——`SocketBridge._viewer_safe_events`（`bridge.py:884`）会把 Context 条目的 `message` 剥掉，参与者需要完整现场（需求 1.2）。

## 4. 参与者数据模型

```python
class SessionParticipant(Base):
    __tablename__ = "session_participant"
    __table_args__ = (
        sa.UniqueConstraint("session_id", "user_id", name="idx_session_participant_uniq"),
        sa.Index("idx_session_participant_user", "user_id"),
    )
    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    session_id = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    added_by = sa.Column(sa.Text, nullable=False)
    added_at = sa.Column(sa.DateTime, nullable=False)
```

- `session.user_id` 保留为所有者指针不动。**所有者不写进参与者表**——这与 `260724` 的项目成员表做法相反（那边把 owner 也写成一行以便统一查询），因为这里 `session.user_id` 已经在几十处被直接读，没有统一的查询收益。参与者判定 = `session.user_id == uid or 存在参与行`。
- 可添加人选沿用 `routes/_org_directory.py` 的同组织用户目录（mock 模式读 `oauth_config`，真实模式查 bo 的 `/api/v1/me/org/members`，空组织与空组织不算同组织）。不新造用户可见性规则（需求 1.8）。
- 移除是硬删（撤销权限），历史消息不动（需求 1.5）。

## 5. 并发发言

今天的行为：会话已有执行中对话时 `chat:send` 直接回 `system:error: Session already has an active chat`；前端靠本地 `isStreaming` 决定走 `send` 还是 `append`，且已有"append 时没有活跃对话则降级为 send"的兜底（`socketio_handlers.py:1156`）。

多人场景下本地 `isStreaming` 必然不准（别人触发的执行你本地不一定知道），所以补上**反方向的降级**：

```
chat:send  + 空闲  → 启动执行   {"status":"accepted","delivery":"started"}
chat:send  + 繁忙  → 入队       {"status":"accepted","delivery":"queued"}   ← 新增
chat:append+ 繁忙  → 入队       （现状）
chat:append+ 空闲  → 启动执行   （现状，已有兜底）
```

两个方向凑齐之后前端不再需要猜，`send` 永远安全。

**排队消息带作者。** `PendingChatMessage`（`server/auth.py:234`，表 `pending_chat_message`）加 `author_id`；`drain_chat_messages` 的返回从 `list[str]` 变成带作者的结构；`core/runtime/loop.py:609 _inject_pending_user_messages` 按作者分别包裹：

```
<user-supplement>
<message from="张三">先别动数据库</message>
<message from="李四">同意，等我确认完</message>
</user-supplement>
```

注意 `drain_chat_messages` 当前 `limit(1)`（一次只取一条）——改结构时保持这个行为，不要顺手改成取全部，那是另一件事。

**原子性不用改。** `_chat_send_lock(session_id)`（`socketio_chat_handlers.py:718`）已经把"等待上一轮收尾 → 检查 → 认领"串行化了，并发发言只是让这段从"罕见竞态"变成"常态路径"，逻辑本身正确。

## 6. 参与者名单 Context

名单走标准 Context contribution，**不拼进用户输入**。以 `prompting/builtin/connected_computers.py` 为模板：

- `form="diff"`，名单无变化返回 `Absent`，不产生新注入（需求 4.2、4.3）
- 单参与者不注入（需求 4.4）
- `AssembleContext` 已有 `user_id`，名单需要新的解析入口传进来

**不动用户画像。** `host/user_profile.py` 按会话所有者解析并拼进 system prompt。多人会话里它仍只反映所有者，这是对的——画像是会话的配置，不是每条消息的属性。参与者身份由消息作者和名单 Context 表达，两者不冲突。

## 7. 投影双通道

作者字段必须两条通道产出一致。CLAUDE.md 明确点名这是本仓库返工最多的一类缺陷。

| 通道 | 位置 | 改动 |
|---|---|---|
| 流式（首条） | `orchestrator/chat.py:992` emit `user:message` → `agent-client/src/shared/projection/builder.ts:618 onUserMessage` | 事件负载加 `author`，builder 写进 `TurnProjection` |
| 流式（中途补充） | `core/runtime/loop.py:637` emit `user:message` | 同上 |
| 历史 | `host/projections/_history_dispatch.py:430`（`role == "user"` 分支） | 从条目顶层读 `author` |

`TurnProjection`（`host/projections/types.py` 与 `agent-client/src/schemas/projection.ts:65`）加**可选** `author`。可选是为了存量历史：改造前的条目没有这个字段，投影出 `author=None`，前端按"作者未知"渲染（需求 2.7）。

集群转发路径（`socket_session_route_proxy` / `session_route_proxy`）要一并带上新字段（需求 5.4）。

## 8. 前端

`UserMessageBubble.tsx` 在 `apps/web/src/agent/components/chat/` 和 `packages/agent-react/src/components/` 各有一份——CLAUDE.md 点名的那道裂缝（#1597 的 bug 就长在这里）。按仓库规则：

- **"该显示成什么"的判定共享**：`shouldShowAuthor(turn, participantCount)` 这类逻辑放进 `agent-client`，两侧都从这里取；样式和排版各自实现。
- **两侧同时改**，新增共享能力先做进 SDK 再让内置 Web 用。
- 头像与展示名从参与者名单解析，不逐条消息查用户表。
- `apps/web/src/agent/` 下**不得反向 import `@/components/`**——`browser-extension` 经 `#blade-agent-ui` 只映射 `src/agent/`，反向依赖在扩展里会挂。

参与者管理入口（加人 / 移人 / 名单）属于内置 Web 的会话设置，不进 SDK。

## 9. 安全

- 参与者是**被所有者显式加入**的，不是靠猜或靠项目关系自动获得写权限。跨用户隔离边界没有被放宽，只是多了一条显式授权路径。
- 按 CLAUDE.md，参与者按"可信但会犯错的协作者"对待。误操作风险（比如两个人同时改一个文件）用提示词、工具反馈和可恢复检查解决，不加服务端强制。
- 唯一触碰硬边界的是"非所有者能写入他人拥有的会话"，通过 §3 的收口保证：默认拒绝、显式放宽、全矩阵测试。

## 10. 测试策略

按 CLAUDE.md 并行约定：可重复、默认离线、适合 `loadfile`，不依赖执行顺序 / 全局状态 / 固定端口，文件与库放 `tmp_path`，不用长 `sleep` 等状态变化。

1. **双通道对拍**：同一条带作者消息，流式投影与 REST 历史投影字段逐一相等。用参数化对拍，不要两处各写断言。
2. **存量历史**：无 `author` 的 JSONL 加载后正常投影，不报错、不丢消息。
3. **访问级别全矩阵**：`owner` / `participant` / `viewer` / 无 × 每个改过档位的入口。REST 与 Socket.IO 是两条独立路径，各测一遍。
4. **收口是纯重构**：第一步提交后跑全量回归，断言行为与改前完全一致。
5. **并发发言**：两条 `chat:send` 同时到达空闲会话 → 恰好一条 `started`、一条 `queued`；到达繁忙会话 → 两条都 `queued` 且都不报错。用确定性调度注入，不用 sleep。
6. **`_runtime_content` 叠加**：已有浏览器助手前缀的消息再附加作者，两者都在且顺序正确。
7. **名单 Context**：无变化不产生新注入；单参与者不注入；增删成员产生增量。

## 11. 覆盖面自查

按 `.claude/skills/coverage-scan/SKILL.md`。

**入口**（REST 与 Socket.IO 是两条独立路径）
- Socket.IO：`chat:send`、`chat:append`、`chat:stop`、`chat:compact`、`chat:queue:list`、`chat:queue:cancel`、`session:subscribe`、`session:subscribe_batch`
- REST：约 100 处 `_get_owned_session` / `_get_readable_session`
- 不经路由：`app.py` 启动恢复、`scheduler.py` 后台任务、`routes/_agent_board_notify.py` 服务端主动投消息、`gis_analysis.py` 与 `extension_chat.py` 的 `engine.chat` 直调
- 两个 runtime：sandbox 与 daemon（`is_daemon_backed` 分支在 `chat:send` 里就有三处）
- 集群：`socket_session_route_proxy` / `session_route_proxy` 跨服务转发

**消费方**
- 生成的 REST 类型：`cd web/packages/agent-client && pnpm gen:types:check`（CI 会跑）
- 两个 SDK：`agent-client`、`agent-kit-python/src/blade_agent_kit/payloads.py`
- 两份聊天 UI：`apps/web/src/agent/components/chat/`、`packages/agent-react/src/components/`
- 第三个消费者：`browser-extension`（`#blade-agent-ui` 只映射 `src/agent/`）
- Go CLI：`builtin/clis/blade-cli` 的 `chat` 子命令（历史聚合读取）
- 流式与历史两条通道

**输入形态**（查 `workspace/.sessions.db` 与真实会话 JSONL，不凭空列举）
- 无 `author` 的存量条目、`_runtime_content` 已被占用的条目、多模态 content 数组、被 `mark_deprecated` 的条目、compaction 之后的条目、`replay` 状态的会话

**时序**：停止 / 取消、重启恢复、同会话并发发言、组件卸载、加载态竞态、部分失败回滚。

## 12. 本设计不做什么

- **不做历史数据迁移。** 存量会话按单参与者、作者未知处理。
- **不改用户画像机制**（§6）。
- **不做参与者之间的实时协同编辑**（谁在输入、光标位置等）。
- **不放宽项目成员的权限。** 项目成员仍是 `viewer`，要发言必须被显式加为参与者。
- **不加任何版本校验。** 契约演进靠可选字段。
