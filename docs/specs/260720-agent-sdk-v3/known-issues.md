# 遗留问题

## 版本校验只放在 Socket.IO 握手，REST 接口不校验

### 决定

版本把关**只在 Socket.IO 握手这一条通道**做；所有 REST 接口一律不校验 SDK 版本。

理由：REST 通道存在**合法的「未声明」调用者**——本方案决策 4 就是让第三方用原生
`fetch` + `client.token` 直接调长尾接口（不带任何 SDK 标头），curl 与 Swagger 调试
同理。在 REST 上校验版本，要么误伤这些合法调用，要么形同虚设。而 Socket.IO 握手是
受控通道，连它的只有聊天客户端，没有「合法的裸调用者」，是唯一适合把关的地方。

这也覆盖了需求 7 想防的主要风险：旧客户端用不兼容的协议连新 Server，在**握手阶段**
就被挡住，而不是握手成功后在事件格式上崩。

> 与需求 7.4 的偏差：7.4 曾要求版本不匹配文案「同时出现在 REST 错误响应」。本决定
> 取消 REST 侧校验，因此不再有 REST 版本错误响应；文案出现在 Socket.IO 连接拒绝原因、
> `/api/version`（SDK 侧读取）与（有 UI 时）ChatView / `<blade-chat>` 提示中。

### 双向校验现状（commit 1 已实现）

- **方向一（新 SDK vs 旧 Server）**：SDK 建立会话前请求 `GET /api/version`；接口不存在
  （404/不可达）或正式版版本号低于下限时抛 `VersionMismatchError`。预发布版不拦截。
- **方向二（旧客户端 vs 新 Server）**：Server 在 Socket.IO 握手校验 auth 里的 `sdk` /
  `sdk_version`，声明为旧包名 `agent-kit` 或版本过低的，以带原因的连接拒绝返回。

## 「未声明即拒绝」暂缓到 commit 4

### 现状

Socket.IO 握手校验目前只处理**已声明**身份的客户端：声明为旧包名或版本过低 → 拒绝；
**未声明**（握手 auth 里没有 `sdk` 字段）→ 放行。

尚未实现需求 7.3 的另一半：**「未声明」的握手也应被拒绝**（用于抓旧 agent-kit——它的
代码不会声明版本）。

### 为什么现在不能开

需求 7.3 想拦的旧 agent-kit，其唯一特征是「握手里没有 SDK 声明」（沉默）。但在本 PR
合并前的这条分支上，**第一方 apps/web 自己也在用 agent-kit**：它的 socket 走
`getSocket()` → agent-kit `client/socket.ts`，握手 auth 只有 `{ token }`，无 `sdk` 字段。

因此 apps/web 的握手和「外部旧 agent-kit」的握手**字节一致、都沉默**，Server 无法区分。
此刻打开「未声明即拒绝」会连同 apps/web 一起拦掉。

这不是发布策略问题（自家 SDK 与后端最终确实同步发布），而是**重构分步进行**造成的
过渡窗口：服务端在 commit 1 就是新的（带拒绝逻辑），apps/web 要到 commit 4 才切到新
SDK、开始声明身份。窗口期内两者不同步。

### 打开条件

**commit 4**（apps/web 切换到新 SDK）之后，apps/web 开始声明 `agent-client/2.0.0`，
「沉默的只剩外部旧包」，此时打开「未声明即拒绝」才安全。届时规则就是「握手必须带
合法且达标的版本字段，否则拒」——旧 agent-kit 靠缺字段被拦，apps/web 靠声明达标放行，
甚至不用特判包名。

### 打开前的验收项（并入 commit 4）

翻开开关前，必须枚举**所有**连 Socket.IO 的第一方入口并确认它们都声明身份：apps/web
聊天、`<blade-chat>` / IIFE embed、browser-extension、solution-app 内嵌页……漏一个，
开关一开那个页面就连不上。

**额外发现（2026-07-21）**：`agent-kit-python` 的握手同样沉默（`auth={"token"}`，
`_socket.py`），开开关会把它一起拦掉。且它不能简单声明自己的版本号（1.1.x 会被
统一的 `min_sdk: 2.0.0` 阈值误杀）——需要先给服务端按 SDK 名称分阈值（如
`agent-kit-python` 单独一条最低版本线），Python SDK 再开始声明身份，最后才能开
「未声明即拒绝」。三步缺一不可。

> 相关设计：design.md 决策 6「版本握手」。本文件补充两点其未言明的约束：
> （1）版本校验只放 Socket.IO，REST 不校验；（2)「第一方走装配层不受影响」这一豁免
> 要到 commit 4 apps/web 声明身份后才成立。

## 实施期新增遗留（2026-07-21）

### browser-extension 经路径别名消费第一方 agent 层
迁移清单当初只盘点了 apps/web，漏了同 workspace 的 browser-extension（3 个文件、9 个符号）。
现通过 vite/tsconfig 别名 `#blade-agent-ui` → `web/apps/web/src/agent` 跨包引用源码树，
bare 依赖沿文件物理位置从 apps/web 的 node_modules 解析。可用但不优雅；
后续应把第一方 agent 层抽成独立 workspace 私有包。

### apps/web 内部仍以 store 镜像为主
dogfooding 边界定在「REST/Socket/投影全部走 agent-client，event-bridge 作为装配层
把事件镜像进第一方 store」。use-chat/chat-store 尚未改为逐会话 AgentSession 实例
（185 个消费文件之上再动每会话状态语义，回归风险超出单 PR 可控范围）。后续迭代方向：
用 `client.hub.connect()` 的 AgentSession 取代 chat-store 的会话态。

### README 代码示例未逐字过 tsc
公共面校验已覆盖「每个声明有文档 + 报告一致 + exports map」；
「README 代码块逐块编译」暂未实现（多数示例是片段，需要包装策略），列为后续增强。

### 历史 Solution 应用的 agent-kit 别名保留
`solution_layout_builder.py` 生成的 vite 配置仍将 `@blade-hq/agent-kit/react` 别名到
共享运行时 shim——这是历史已生成 Solution 应用源码里的 import 说明符，运行时实际
消费的是 apps/web 注入的 `__BLADE_LAYOUT_SHARED__.AgentKitReact`（barrel 等价），
不依赖已删除的 npm 包。说明符出于历史应用兼容保留，不改。
