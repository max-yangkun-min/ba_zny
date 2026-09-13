# 实施计划 · 群聊

> 需求：[requirements.md](requirements.md) · 设计：[design.md](design.md)
>
> 每个编号大致对应一个 PR，控制在 8 个变更文件量级。

## 一期 · `/group-chat` 可用，能拉人和自己的 blade-agent

实现顺序：**先把人聊通（1–5），再接 agent（6–9）**。房间跑起来之后再挂适配器，适配器出问题时能立刻分清是房间的问题还是 agent 的问题。

- [ ] 1. 房间与成员数据层
  - `chat_room` / `chat_room_member` 表与 store
  - REST：建房 / 我的房间列表 / 详情 / 加成员 / 移成员（软删 `removed_at`）
  - 展示名与头像在成员行上冗余快照，来源配置改名不影响历史署名
  - 成员候选两个来源：同组织的人（`routes/_org_directory.py`）、自己的 blade-agent（`GET /api/prod_agents`）
  - 无智能体成员的房间是合法状态
  - _需求：1.1–1.6、1.8_

- [ ] 2. 群消息流
  - `chat_room_message` 表，`(room_id, seq)` 唯一 + 冲突重试分配 seq
  - `POST /rooms/{id}/messages`、`GET /rooms/{id}/messages?after=&limit=`（支持向前翻页）
  - 单一 `build_room_message_view()` 同时服务广播与拉取
  - Socket.IO：`room:message` / `room:member_changed`，房间订阅与退订
  - 对拍测试：广播与拉取字段逐一相等；并发写入 seq 无重复无歧义空洞
  - _需求：2.1–2.7、10.1、10.2_

- [ ] 3. 前端路由与房间壳
  - `/group-chat`（房间列表 + 新建）、`/group-chat/:roomId`（房间内），挂在 `App.tsx` 的 wouter Switch 里
  - 侧栏入口
  - `pnpm gen:types:check` 过
  - _需求：1.1、1.3_

- [ ] 4. 消息界面
  - 消息列表（作者头像 + 展示名 + 时间）、输入框、实时接收
  - 成员面板：查看 / 加人 / 移人
  - _需求：1.2、1.5、2.1_

- [ ] 5. 提及
  - tiptap `member-mention` 扩展，人与智能体分组，参照 `kb-mention.ts`
  - 结构化 `mentions` 与文本并行发送，服务端不解析文本名字
  - 展示名重复、成员改名、成员被移除的渲染
  - _需求：5.1、5.2、5.4、5.5_

- [ ] 6. agent 成员的会话
  - 把 `routes/prod_agents.py:start_prod_agent_session` 抽成 service（技能落地、setup 快照、init script、初始模式一步不少）
  - 加 agent 成员时用它建会话并绑定到成员行
  - 移除成员时会话如何处置（建议保留，仅解绑）
  - _需求：4.1、1.2_

- [ ] 7. 契约接口
  - `GET /rooms/{id}/messages?after=`（成员身份校验）
  - `POST /rooms/{id}/say`：作者由调用身份推导，拒绝伪造；`in_reply_to_seq` 落库
  - 不为智能体保存游标；不冻结快照
  - **依赖**：`260901-multi-user-session` 的「消息作者」形状
  - _需求：3.3、3.4、3.6、3.8、3.10、8.3_

- [ ] 8. 内置 agent 适配器（进程内 notify）
  - 收到 `notify` 先不碰 history
  - `config.fast_profile()` + 该成员可配置的判定 prompt + 人设 + 拉到的群上下文，判断要不要理
  - 要理 → 写进 session 并复用 `_agent_board_notify.py` 的投递模式（忙则 `append_pending_user_message`、闲则 `engine.chat`，**必须接管 follow-up / memory finalize 收尾**）
  - 不理 → 群里与自身历史双双无痕（**专门测这条，这是本设计最核心的性质**）
  - 形状按契约写：收通知 → 自己拉 → 自己判断 → 自己 `say`，二期换传输时逻辑不动
  - _需求：3.1、3.2、3.5、3.7、4.2、4.3、4.4、9.1_

- [ ] 9. 投递闸门与 agent 呈现
  - 每成员投递模式三档（值班 / 仅被提及 / 静默）
  - 智能体消息只唤醒被显式提及的成员
  - 连续智能体消息上限，人类发言后恢复
  - 每成员单位时间推送上限，到顶记可诊断日志
  - 闸门只拦推送，不拦主动拉取与主动发言
  - 群里轻量"正在处理"指示（不流式渲染输出）
  - 成员视图不返回 `session_id`——智能体的内部会话不对房间暴露
  - _需求：7.1–7.5、4.5、10.3_

## 二期 · 群文件

- [ ] 10. 房间共享存储
  - 上传 / 列出 / 下载 / 写回，全部校验房间成员身份
  - 结构化附件引用进群消息；不挂载进任何工作区
  - 房间删除时清理
  - _需求：6.1、6.4、6.5、6.6_

- [ ] 11. `blade room` CLI
  - `read` / `say` / `files ls|get|put`
  - 改完须为容器的 Linux 架构重建 `builtin/clis/blade-cli/dist/blade`
  - _需求：3.3、3.4、6.2、6.3_

## 三期 · 跨平台成员

- [ ] 12. 反向连接传输
  - 抄 `/ws/daemon` 的形态：智能体侧主动连、按身份注册、JSON WebSocket
  - `notify(room_id, latest_seq)` 尽力而为：不重试、不阻塞
  - 适配器逻辑不动，只换传输
  - _需求：3.1、3.2、3.7、3.9_

- [ ] 13. room-scoped 凭据
  - 复用 `UserApiKey`，作用域收窄到 room
  - 跨房间访问、伪造作者、移除后失效的测试
  - _需求：8.1、8.2、8.4_

- [ ] 14. daemon native runtime 成员与外部适配
  - 把 `260810-native-agent-runtime` 的 runtime 接成房间成员
  - 可选的公网 HTTP 端点适配，部署配置可关闭
  - 离线部署全链路可用性验证
  - _需求：8.5、9.1、9.2_

- [ ] 15. 凭据与成员管理界面
  - 接入凭据签发、查看、吊销；投递模式设置入口
  - _需求：7.1、8.1、8.4_
