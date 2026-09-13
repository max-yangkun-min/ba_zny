# 技术设计文档 · 群聊

> 需求：[requirements.md](requirements.md)
> 关联：[260901-multi-user-session](../260901-multi-user-session/design.md)（会话多用户，另一件事；本设计依赖它的「消息作者」一节）、[260724-multi-user-collab](../260724-multi-user-collab/design.md)（共享存储形态的已有结论）、[260810-native-agent-runtime](../260810-native-agent-runtime/design.md)（非 blade agent loop 的运行时）

## 1. 设计结论

**房间是一层协议，不是一个调度器。**

平台不判断该不该唤醒谁。智能体成员对外只实现**一个接收通知的接口**；它收到通知后自己决定要不要理：要理就在自己的运行时内部跑完整 chat，然后把结果发回群；不理就跳过，群里和它自己历史里都不留痕。群消息流和群文件是它可以随时拉取的资源，不是被推进它上下文的东西。

```mermaid
graph TB
    subgraph room["Room（服务端）"]
        MSG[群消息流<br/>seq 单调]
        FS[群共享存储]
        MEM[成员表]
    end

    H1[人] <--> room
    H2[人] <--> room

    room -.notify.-> A1
    A1 -.read / say.-> room
    room -.notify.-> A2
    A2 -.read / say.-> room

    subgraph A1["智能体成员 A"]
        S1[自己的会话与现场]
    end
    subgraph A2["智能体成员 B"]
        S2[自己的会话与现场]
    end
```

这个翻转的直接后果：

- **平台不需要读任何智能体的人设**，也不需要为它保存读取游标——它自己记，用 `after=<seq>` 拉。
- **推送退化成尽力而为的"戳一下"**：丢了、乱序、不完整都不影响正确性，下次通知或断线重连后一次拉齐即可。不需要 ack、重试队列、投递状态机。
- **成员可以是任何东西**：内置智能体（一个 session）、daemon 上的 Codex/ACP native runtime、第三方智能体。三者对房间是同一个契约。
- **智能体发言只能是显式动作**。跨平台之后"最终回复"没有统一语义，平台无法自动把它投进群。

## 2. 契约

```mermaid
sequenceDiagram
    participant H as 人（Web）
    participant R as Room（服务端）
    participant A as 智能体成员运行时
    participant S as 它自己的会话

    H->>R: POST /rooms/{id}/messages  {text, mentions, attachments}
    R->>R: 分配 seq，落库
    R-->>H: 广播 room:message
    R-)A: notify(room_id, latest_seq)   尽力而为，不重试
    Note over A: 自己决定要不要理
    alt 决定理
        A->>R: GET /rooms/{id}/messages?after=<自己的 seq>
        R-->>A: 群消息（可能已比通知时更多，无妨）
        A->>S: 在自己的运行时内部跑完整 chat
        A->>R: POST /rooms/{id}/say {text, in_reply_to_seq}
        R-->>H: 广播 room:message
    else 决定不理
        Note over A,R: 群里无痕，它自己历史里也无痕
    end
```

三个动作，只有第一个是它"受"的：

| 方向 | 动作 | 说明 |
|---|---|---|
| 平台 → 智能体 | `notify(room_id, latest_seq)` | **唯一必须实现的接口。** 尽力而为：可能丢、可能乱序、可能不完整 |
| 智能体 → 平台 | `GET /api/rooms/{id}/messages?after=&limit=` | 群消息，不是它的历史。想拉就拉 |
| 智能体 → 平台 | `POST /api/rooms/{id}/say` | 想说才调。可以 0 次、1 次、多次 |

平台保证的只有一条：**`seq` 在房间内单调递增且稳定**。

- 重复拉到同一批由消费方自己按 seq 去重（需求 2.4）。
- 它读到 seq=100 决定回应、写回时群里已到 105，这是群聊常态，**不做快照冻结**（需求 3.10）。`say` 带 `in_reply_to_seq` 让界面能标注"基于哪一条回的"。
- 它沉默期间的消息平台不记账。它下次决定开口时用自己保存的 seq 拉，自然把期间全部内容补齐（需求 3.7）。

## 3. 推送通道：契约先立，传输后换

`notify` 的**传输方式**和**契约形状**是两件事，分期落地：

| 期 | 成员类型 | 传输 |
|---|---|---|
| 一期 | 内置 blade-agent | **进程内函数调用**。它就在同一个服务里，房间写完消息直接调适配器 |
| 二期 | daemon native runtime / 外部智能体 | 反向连接（抄 `/ws/daemon`） |

**一期不需要任何网络推送通道。** 但适配器内部的形状必须一开始就按契约写：收通知 → 自己拉 → 自己判断 → 自己 `say`。二期换传输时适配器逻辑不动。

反过来做（一期图省事让房间直接把消息塞进 agent 的 session）会把契约做没：等接外部智能体时才发现房间和内置 agent 已经长在一起了，那时拆的代价远大于现在立住。

二期的反向连接抄 daemon（`/ws/daemon`：客户端主动连服务器、按身份注册、JSON WebSocket 承载 RPC），**不新造 webhook**。三条硬约束同时被满足：

- 智能体在防火墙后、没有可被平台访问的入口地址也能接（需求 3.9）
- 断线重连后它自己按保存的 seq 拉一次就补齐，天然是"兜底的戳"——推送丢了不会导致永久沉默（需求 3.7）
- 离线部署不引入任何出站公网请求（需求 9.1）

无论哪种传输，推送失败**不重试、不阻塞**群消息写入与对其他成员的广播（需求 3.2）。这是"尽力而为"的具体含义。

外部智能体若确实提供公网 HTTP 端点，作为可选适配保留，且必须可按部署环境关闭（需求 9.2）。

## 4. 数据模型

```python
class ChatRoom(Base):
    id / name / created_by / created_at / archived_at

class ChatRoomMember(Base):
    id                  # rm_...；提及和发言身份都用它
    room_id
    kind                # "user" | "agent"
    # kind=user：这个人自己
    # kind=agent：把它拉进来的人 = 归属者（见 §4.1）
    user_id
    agent_ref           # kind=agent：AgentBizRole id / native runtime id / 外部适配器 id
    display_name        # 冗余快照，见下
    avatar_url          # 冗余快照
    delivery_mode       # "duty" | "mention_only" | "muted"
    joined_at
    removed_at          # 软删

class ChatRoomMessage(Base):
    id
    room_id
    seq                 # (room_id, seq) 唯一
    author_member_id
    content_json        # 文本 + 结构化附件引用
    mentions_json       # [{kind, member_id}]
    in_reply_to_seq
    created_at
```

### 4.1 归属：谁拉的就是谁的

智能体是 **BA loop + Solution 的包装**（`AgentBizRole`），一个人名下可以有若干个。**谁把它拉进房间，它在这个房间里就算谁的**——`user_id` 存归属者，不是空。

这不是一个记账字段，它决定三件实际的事：

- 它的会话建在归属者名下（`start_prod_agent_session` 就是按 `user_id` 建的）
- 它跑在归属者的沙盒和用户目录里
- **它的 LLM 成本记在归属者头上**

所以一个房间里可以有张三的小财和李四的小法，各花各的钱。这一点必须在界面上说清楚：别人 `@` 了你的智能体一整天，账单是你的。

跟着来的两条：

- **可加的候选只有自己的智能体**（`AgentBizRoleStore.list_for_user`）。不能把别人的智能体拉进群——那等于替别人花钱。
- **移除权限**：归属者可以撤自己的智能体，房间创建者也可以（他要能清理自己的房间）。

**智能体的内部会话不对房间暴露。** 房间只记录谁说了什么；`chat_room_member.session_id` 是适配器的内部实现细节，**不出现在任何返回给客户端的成员视图里**。所以不存在"同房间的人能不能看别人智能体的现场"这个问题——谁都看不到，包括归属者也是通过会话列表进去看，不是从房间进去。

这条同时消掉了一个本来会很麻烦的边界：如果房间能点进别人拥有的会话，就等于开一个跨用户读会话的口子（`260724` 给项目成员开过同类口子）。房间只存发言记录，这个口子根本不需要存在。

### 4.2 另外三个决定

**seq 分配**用 `(room_id, seq)` 唯一约束 + 冲突重试，不用全局自增列。PG 与 SQLite 双后端下这是最简单且正确的做法（需求 2.7）。

**成员软删**（`removed_at`）而非硬删。移除后权限立即失效，但历史消息的署名仍能解析（需求 1.5、2.5、5.5）。

**展示名与头像在成员行上冗余一份**。智能体成员的来源是 `AgentBizRole`（`host/agent_biz_role/store.py`，已有 `name` / `icon`），但配置改名后历史消息的署名不应该跟着变（需求 1.8）。

## 5. 内置智能体成员的适配器

内置智能体成员 = 用户自己的一个 blade-agent（`AgentBizRole`）+ 为它在这个房间开的一个 session。

**建会话复用现成的。** `routes/prod_agents.py:1005 start_prod_agent_session` 已经把整条链路串好了：按 `solution_id` / `biz_role_id` 建会话（solution 不在本地时回落 `general_chat`）、`_materialize_prod_agent_skills` 落技能、写 setup 快照、跑 init script、应用初始模式。把它抽成一个 service 供房间复用，不重写这套逻辑——重写必然漏掉其中一两步，而漏掉的表现是"这个 agent 在群里比在单聊里笨"，很难定位。

成员候选列表就是 `GET /api/prod_agents`（`AgentBizRoleStore.list_for_user`），即用户自己的 blade-agent。

适配器收到 `notify` 后：

1. **先不碰 session history。**
2. 跑一次便宜判断：`config.fast_profile()`（`host/llm/config.py:760`，`FAST_MODEL` 未配时自动回落主模型，目前只有 PLAN 进度跟踪器在用）+ 该成员**可配置的判定 prompt** + 人设 + 从群里拉到的最近上下文。
3. **要理** → 把拉到的群消息（带作者，形状见 `260901-multi-user-session` §2）写进它的 session，走 `engine.chat`；它正忙就进 `PendingChatMessage` 队列（需求 4.4）。它最终调 `blade room say` 把结果发回群。
4. **不理** → 什么都不做（需求 4.2）。

**这套两段式完全在适配器内部，不进跨平台契约。** 第三方智能体爱怎么判怎么判，平台不需要知道。判定 prompt 是这个成员自己的配置，不是平台策略。

服务端往一个 session 投消息的模式是现成的——`routes/_agent_board_notify.py:196` 就是：忙则 `append_pending_user_message`，闲则 `engine.chat(..., event_handler=bridge)` 并接管 follow-up / memory finalize 收尾（这段收尾不能漏，直调 `engine.chat` 不经过 Socket.IO handler 的 finally）。适配器复用它，不重写。

### 5.1 `blade room` CLI

```
blade room read  [--after <seq>] [--limit N]   # 拉群消息
blade room say   <text> [--reply-to <seq>]     # 发言
blade room files ls | get <path> | put <path>  # 群文件
```

按 CLAUDE.md 的平台边界判据，这三个能进 `blade`：它们是平台自己的能力（房间通道），不是把用户或开发者的东西包一层。

改完须为容器的 Linux 架构重建 `builtin/clis/blade-cli/dist/blade`——只挂载 `core/host/server/web` 不会更新镜像里的 CLI，只重启或重建沙盒仍会注入旧二进制。

## 6. 投递闸门

唤醒判断交出去之后，平台不知道一条消息会引发多少次 LLM 调用。以下四条留在平台，用确定性规则而非提示词——按 CLAUDE.md 的分类，它们属于"失控 / 不可逆成本"那一类：

1. **每成员投递模式**：值班（全部推送）/ 仅被提及 / 静默。是用户设的开关，不是模型判的。
2. **智能体消息只唤醒被显式提及的智能体成员。** 否则 N 个智能体互相唤醒会指数爆炸。
3. **连续智能体消息上限**：自上一条人类消息之后，房间内智能体消息数达到上限（建议 10）即停止向智能体推送，直到有人说话。
4. **每成员单位时间推送上限**：超过即丢弃后续推送，到达上限时记一条可诊断日志（不静默丢弃）。

**闸门只拦推送。** 被拦下的智能体仍可主动拉取和主动发言（需求 7.5）——平台限制的是"我们戳它的频率"，不是"它能不能说话"。这条边界很重要：闸门一旦越界去限制发言，就变成了平台替智能体做决定。

## 7. 提及

前端复用现成的 tiptap Mention 扩展。`agent/components/chat/extensions/kb-mention.ts` 是最近的先例：`@` 触发、与文件候选共用一个菜单按 `kind` 分组、结构化 attrs、`renderText` / `renderHTML` 各自定制。新增 `member-mention`，人与智能体两个分组。

发送时**结构化字段与文本并行**：

```jsonc
{ "text": "@小财 这单看一下", "mentions": [{ "kind": "agent", "member_id": "rm_7" }] }
```

服务端**不从文本里解析名字**。展示名重复、成员改名、成员被移除，都不影响提及归属（需求 5.4、5.5）。

## 8. 群文件

沿用 `260724-multi-user-collab` 已拍板的形态：**平台只保证存储与房间隔离，通过 `blade` CLI 暴露给智能体读写，不挂跨用户文件系统**。不为 room 另造一套共享存储概念。

- 人上传 → 存进房间共享存储 → 群消息里带结构化附件引用。这与今天会话附件同构：现在是"传进会话工作区 + 消息文本写路径"（`agent-client/src/schemas/message-utils.ts:107`），群里换成房间存储 + 结构化引用。
- 智能体取用 → `blade room files get <path>` 拉进**它自己的工作区**处理，产出 `blade room files put` 写回。
- **不挂载**（需求 6.4）：房间存储不进任何智能体的工作区文件系统。沙盒与租户隔离边界不因为群聊被打开。
- 房间删除时一并清理（需求 6.6）。

## 9. 实时与历史

房间是独立的事件流，不是会话投影：

- 实时：`room:message` / `room:member_changed` / `room:agent_working`
- 历史：`GET /api/rooms/{id}/messages?after=&limit=`，支持向前翻页（大群不要求一次拉全，参考 `260828-projected-message-pagination`）

两条通道必须同源产出（需求 10.1）：一个 `build_room_message_view()` 同时服务广播与拉取，不允许各写一份。这是本仓库返工最多的一类缺陷，CLAUDE.md 明确点名。

**群里不流式渲染智能体的输出**（需求 10.3）。智能体调 `say` 时消息已经完整，群里直接出现整条；执行期间只给一个轻量的"正在处理"指示。理由有二：把 N 个智能体的 token 流合并进一条共享时间线，复杂度极高而收益很低；跨平台成员根本没有统一的 token 流。

过程本身**不在房间里**（§4.1）——房间只有发言记录。这和"群聊"这个形态是一致的：群里看到的就是同事说了什么，不是他电脑屏幕上在干什么。

## 10. 与会话多用户的组合

两个机制是两个形态，**不通过"从群里点进会话"连接**——房间只有发言记录（§4.1）。

它们共享的是「消息作者」这一个概念：协作会话里一条消息要标明是哪个人说的，群里也一样。除此之外互不引用。想把群里讨论的事深入下去，走的是正常路径：自己开一个会话（可以是协作会话，把相关的人加进去），而不是从群消息跳进某个智能体的内部现场。

## 11. 安全

| 边界 | 处理 |
|---|---|
| 跨用户隔离 | 智能体成员凭据 room-scoped：只能读写其所属房间。签发复用 `UserApiKey` 机制，作用域收窄到 room |
| 身份冒充 | `say` 的作者由凭据推导，不取请求体中的声明；声明与凭据不符直接拒绝（需求 8.3） |
| 成员移除 | 移除即凭据对该房间失效；历史消息与署名保留（软删） |
| 外部内容 | 外部智能体产生的群消息按不可信输入对待。沙盒、租户隔离、权限边界照常适用，不因来源放宽（需求 8.5） |
| 提示词注入 | 群消息进入内置智能体上下文时按数据对待，与 `host/user_profile.py` 现有做法一致（明确标注为数据、不改变系统规则与工具权限） |
| 离线 | 内置成员与 daemon 成员是完整离线路径；外部 HTTP 成员为可选增强，按部署配置可关 |

按 CLAUDE.md，只有跨用户隔离、鉴权与密钥、任意代码执行边界、数据不可逆损坏这四类才用强制手段。群里的协作规范（该不该抢话、该不该重复回答）用提示词和工具语义解决，不加服务端强制。

## 12. 测试策略

按 CLAUDE.md 并行约定：可重复、默认离线、适合 `loadfile`，不依赖执行顺序 / 全局状态 / 固定端口，文件与库放 `tmp_path`，不用长 `sleep` 等状态变化。

1. **契约最小性**：模拟一个只实现 `notify` 的成员，它不拉不发时，群里与其会话历史双双无痕（需求 3.5、4.2）。这是本设计最核心的性质，必须有专测。
2. **双通道对拍**：同一条群消息，实时广播与历史拉取字段逐一相等。参数化对拍，不要两处各写断言。
3. **seq**：并发写入下 `(room_id, seq)` 无重复无歧义空洞；重复拉取拿到相同 seq。
4. **推送尽力而为**：推送失败不重试、不阻塞消息写入与对其他成员的广播；断线重连后按 seq 补齐。
5. **闸门**：智能体消息不唤醒未被提及的成员；连续智能体消息达上限后停推、人类发言后恢复；三档投递模式各自生效；闸门拦下推送后主动拉取与发言仍可用。
6. **凭据作用域**：A 房间凭据读 B 房间被拒；伪造作者被拒；移除后立即失效。
7. **成员软删**：移除后其历史消息与署名仍可解析；提及记录保留且按不可点击渲染。
8. **配置改名**：`AgentBizRole` 改名后历史消息署名不变。
9. **忙时投递**：内置智能体会话执行中又决定响应 → 进队列而非报错。

## 13. 覆盖面自查

按 `.claude/skills/coverage-scan/SKILL.md`。房间是新领域，入口比改造类需求少，但有几处容易漏：

**入口**
- REST（房间 CRUD、消息、文件）与 Socket.IO（`room:*` 事件）是两条独立路径
- 反向连接通道（智能体接入）是第三条路径，鉴权与 REST 不同
- 不经路由：房间删除时的存储清理、成员移除时的凭据失效
- 内置适配器复用 `engine.chat` 直调路径，**必须接管 follow-up / memory finalize 收尾**（`_agent_board_notify.py` 踩过这个坑）
- 集群：房间与会话的服务归属可能不同，跨服务转发要一并考虑

**消费方**
- 生成的 REST 类型：`cd web/packages/agent-client && pnpm gen:types:check`（CI 会跑）
- 两个 SDK：`agent-client`、`agent-kit-python`
- Go CLI：`builtin/clis/blade-cli`（改完须为容器架构重建 `dist/blade`）
- 实时与历史两条通道

**输入形态**
- 空房间（无智能体成员）、单成员房间、成员已被移除的历史消息、展示名重复的成员、超长消息、大附件、并发写入、断线期间累积的大批消息

**时序**：推送失败、断线重连补拉、房间删除与在途消息、成员移除与在途推送、内置智能体会话正忙、部分失败回滚（`say` 落库成功但广播失败）。

## 14. 本设计不做什么

- **不做群里的流式渲染**（§9）。
- **不做智能体主动发起话题**（定时、事件驱动）。本期智能体只对群消息作出反应。
- **不做房间与软件工厂项目的打通**。房间是独立顶层概念，与 `agent_board_project` 不互相引用。
- **不为智能体保存读取游标**。它自己记。
- **不做消息编辑与撤回**、不做已读回执、不做表情回应。
- **不做群内私聊 / 分线程**。
- **不加任何版本校验**。契约演进靠可选字段，不引入协商机制。

## 15. 分期

| 期 | 交付 | 说明 |
|---|---|---|
| 一 | **`/group-chat` 可用，能拉人和自己的 blade-agent** | 房间 + 成员 + 消息流 + 提及 + 内置 agent 适配器（进程内 notify）+ 闸门 + 界面 |
| 二 | 群文件 + `blade room` CLI | 共享存储、智能体读写群文件 |
| 三 | 跨平台成员 | 反向连接传输、daemon native runtime 成员、外部适配器、room-scoped 凭据 |

一期的入口是新增路由 `/group-chat`（房间列表 + 新建）与 `/group-chat/:roomId`（房间内）。可加成员两类：同组织的人（`routes/_org_directory.py`）、自己的 blade-agent（`GET /api/prod_agents`，即 `AgentBizRoleStore.list_for_user`）。

一期不依赖 `260901-multi-user-session` 的参与者与权限收口，但依赖它的**「消息作者」形状**（`MessageAuthor` 与 `_runtime_content` 包裹）——内置智能体把群消息写进自己会话时用。两件事并行时，谁先开工谁把作者那一小块带上。

**导航入口走可配置页签，默认不显示。** 首页侧栏的页签由 `web/apps/web/src/lib/nav-tabs.ts` 的 `NAV_TABS` 注册表 + 管理员配置（`/api/admin/nav`）共同决定，协同也必须从注册表走，不能像早期实现那样在 `UnifiedSidebar` 里另写一个硬编码 `<Link>`。注册表条目用 `defaultVisible: false`：未配置过的用户不进导航，管理员在「设置 → 导航配置」里打开后才出现。功能本身不受影响，`/group-chat` 直接访问照常可用。

一期内部的实现顺序建议：**先把人聊通，再接 agent**。房间、成员、消息流、界面全部跑起来之后再挂适配器，这样适配器出问题时能立刻分清是房间的问题还是 agent 的问题。
