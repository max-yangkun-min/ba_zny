# 长会话历史发言定位（#2722）— 需求

本目录记录 #2722 的完整设计：目录接口、按 `entry_id` 定位、前端定位时序与验证。
它替代 PR #2697 / #2723 的复杂导航方案（客户端连续翻页 + generation/revision/seek 状态机），
承接 #2675 的用户价值。

## 目标

长会话里，用户点「消息历史」侧栏里一条**已经翻过去的**发言，页面要能加载到那一段
并定位到它；点已经加载的发言则立刻滚过去。整条链路只允许一次定位请求。

## 术语

- **用户发言（utterance）**：在消息列表里渲染成用户消息的轮，包括根循环的
  `role == "user"` 轮与 AskUserQuestion 的回答（它以助手轮落盘，但渲染成用户消息）。
- **目录（turn index）**：当前分支上全部可导航用户发言的轻量列表（`entry_id` + 标题 + 时间）。
- **定位（locate）**：把消息窗口整段换成「从这条发言到最新」。

## 验收标准（EARS）

### 目录

1. WHEN 客户端请求 `GET /api/sessions/{session_id}/turn-index` THEN 服务端 SHALL 按历史顺序
   返回**当前分支**上全部可导航用户发言的 `entry_id`、`preview`、`created_at`。
2. 目录 SHALL 排除子循环发言与平台写入的内部提示（`<system-reminder>` /
   `<system-notification>` / 旧版 fork 上下文），因为它们在消息列表里不渲染，列进侧栏就是
   点了没有对应行的死条目。
3. 目录 SHALL 保留没有文字的发言（只发一张图的发言渲染得出来），`preview` 回空串。
4. WHEN 用户发言的正文被外部化（`__FILE__:` 引用）THEN 目录 SHALL 按单条读回正文再判内部提示，
   SHALL NOT 为整份历史物化外部化内容。
5. WHEN 请求携带 `from_entry_id` 且该发言属于当前分支 THEN `GET /turns` SHALL 返回从这条发言
   开始、一直到最新的窗口，并 SHALL 给出能继续沿用既有 `before` 分页的顶部游标。
6. IF `from_entry_id` 在本会话历史里根本不存在 THEN 服务端 SHALL 返回 404（`entry_not_found`）；
   IF 它存在但不在当前分支（rewind / checkout 之后）THEN 服务端 SHALL 返回 409
   （`entry_not_in_branch`）。两者 SHALL NOT 返回空窗口。
7. IF 请求同时给出 `before` 与 `from_entry_id` THEN 服务端 SHALL 返回 400。
8. 目录与定位 SHALL 复用同一份分支投影与同一套稳定 id（目录的 `entry_id` 就是 `/turns` 的 `turn_id`）。
9. WHEN 标准镜像接收携带 `from_entry_id` 的 `/turns` 请求 THEN 服务端 SHALL 返回定位窗口。

   > 原实现要求网关把它整条交给 Python handler（Go 会忽略该参数并返回最新一页）。该分流已被
   > #2865 取消：Go handler 已实现同等的切片与 404/409/400 语义，`/turns` 全形态归 Go。
   > 本条约束回归为行为层面——只要窗口正确，由哪一侧实现不再是指定项。

### 客户端定位时序

10. WHEN 用户点击一条**已加载**的发言 THEN 客户端 SHALL NOT 发出任何网络请求，SHALL 直接
    滚动到对应行并短暂高亮。
11. WHEN 用户点击一条**不在当前窗口**的发言 THEN 客户端 SHALL 只发一次定位请求；成功后
    SHALL 提交返回的窗口、滚动到目标并高亮，无需用户再点一次。
12. WHILE 定位请求在途，SHALL 保留当前消息窗口可见，并 SHALL 有不展开也看得见的加载反馈。
13. IF 定位失败（请求失败，或窗口换了但目标行始终没出现）THEN 客户端 SHALL 保留原窗口、
    SHALL NOT 滚动到别处、SHALL 给出可重试提示，并 SHALL 重新拉一次目录（目录可能已过期）。
14. IF 会话切换、timeline 被整体重写（rewind / checkout）、或用户点了另一条发言
    THEN 在途定位结果 SHALL 被丢弃，SHALL NOT 覆盖当前窗口或滚动。
15. 目录 SHALL 在首次打开、当前会话最新一条用户发言变化、以及 timeline 被重写后重新获取；
    往前翻页补进更早的发言 SHALL NOT 触发重取、也 SHALL NOT 作废正在进行的定位。
16. 内置 Web 与 agent-react SHALL 接入同一份定位时序实现（`useTurnNavigation`），
    SHALL NOT 各写一份。
17. WHEN 宿主没有导航数据源（纯 LLM 会话、精简 / 开发者列表）THEN SDK SHALL NOT 请求目录、
    SHALL NOT 渲染导航轨道。
18. WHEN 会话是分享页的 token 伪会话（`share:<token>`）THEN 内置 Web SHALL NOT 请求目录接口，
    并 SHALL 用已加载窗口推出导航条目（分享页历史本来就是整份加载的）。
19. 定位完成后继续向上滚动 SHALL 仍走原有 `before` 无限翻页，语义不变。

## 不做

- 不新增 by-id / around-id / 双向分页协议；不改现有 `before` 顶部无限滚动。
- 不新增 generation / revision / seek 状态机；只保留必要的请求过期判断。
- 不在 Go 侧写第二份投影实现（这条路由只有 Python 一份，按既有做法走 nginx 交给 Python）。
- 不处理 #2666、#2665、#2667、#2664、#2581。
- 不扩展 daemon 行为，不改 SDK/Server 版本握手。
