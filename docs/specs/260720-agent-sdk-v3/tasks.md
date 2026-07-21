# 实施计划：Agent SDK v3

本文档是 design.md「实施前置」要求的迁移清单与任务拆分。清单在动工前评审，作为 commit 4（apps/web 切换）的执行依据与验收依据。

## 一、迁移清单

### 统计口径

- 消费文件数 = `web/apps/web/src` 下 `.ts` / `.tsx` 中引用该符号的文件数，由 grep 统计。
- `@blade-hq/agent-kit` 被 **194 个** apps/web 源码文件引用（design.md 数字复核通过）。
- 通用短名导出（如 `list` / `get`）无法用 grep 直接归因，已改用 namespace 导入名（`xxxApi`）统计。

### 1.1 公开 subpath（11 个 + 3 个别名）

| subpath | 消费文件数 | 目标归属 | 说明 |
| --- | --- | --- | --- |
| `/react` | 186 | 拆分 | 绝大部分符号迁 apps/web，仅会话相关进 agent-react |
| `/chat` | 13 | 拆分 | 基础消息渲染进 SDK，第一方能力迁 apps/web |
| `/plan` | 5 | 迁 apps/web | 规划模式是第一方能力 |
| `/session` | 4 | 迁 apps/web | |
| `/workspace` | 2 | 迁 apps/web | |
| `/client` | 1 | 进 SDK | 由 agent-client 取代 |
| `/cards/register` | 1 | 迁 apps/web | |
| `/devtools/bridge-devtools` | 1 | 迁 apps/web | 内部调试工具，禁止进 SDK（CLAUDE.md 约定） |
| `/connection` | 0 | 删除 | 无消费者 |
| `/api/sessions` | 0 | 删除 | 与 `/react` 重复导出 |
| `/api/published-apps` | 0 | 删除 | 同上 |
| `/style.css` | 0 | 重建 | SDK 侧样式随 ChatView 重新组织 |
| `/components/session`、`/components/workspace` | 0 | 删除 | `/session`、`/workspace` 的历史别名 |

### 1.2 模块级全局 store（13 个）

全部**废除模块级单例**；状态归属 AgentSession 实例或 apps/web 自有 store。

| store | 消费文件数 | 目标归属 |
| --- | --- | --- |
| `session-store` | 56 | 会话核心状态进 `AgentSession`；第一方字段迁 apps/web |
| `ui-store` | 30 | 迁 apps/web |
| `chat-store` | 16 | 并入 `AgentSession` 状态机 |
| `auth-store` | 14 | 迁 apps/web（SDK 侧只保留 `client.auth`） |
| `runtime-features-store` | 8 | 迁 apps/web |
| `ui-bridge-store` | 7 | 页面协作能力进 SDK（`onCommand`），store 本身迁 apps/web |
| `connection-store` | 4 | 并入 `AgentSession.connection` |
| `runtime-store` | 2 | 迁 apps/web |
| `task-store` | 2 | 迁 apps/web |
| `background-store` | 1 | 迁 apps/web |
| `gis-store` | 1 | 迁 apps/web |
| `answer-callback-store` | 0 | 删除 |
| `card-state-store` | 0 | 删除 |

`bootstrap.ts`（装配 13 个 store）与 `client-aware.ts` 一并删除。

### 1.3 react/api 模块（21 个）

**无一进入 SDK 公共面**（design.md 决策 4：长尾接口看 Swagger）。

| 模块 | 消费文件数 | 目标归属 |
| --- | --- | --- |
| `sessions` | 46 | 会话相关方法进 agent-client；其余迁 apps/web |
| `skills` | 9 | 迁 apps/web |
| `solutions` | 7 | 迁 apps/web |
| `prod-solution` | 5 | 迁 apps/web |
| `published-apps` | 4 | 迁 apps/web |
| `user-preferences` | 3 | 迁 apps/web |
| `memories` | 2 | 迁 apps/web |
| `app-dev-templates`、`scenarios`、`scheduled-tasks`、`env-buckets`、`api-keys`、`model-config`、`auth` | 各 1 | 迁 apps/web |
| `models`、`registry`、`gis-api`、`partner-skill`、`session-skill` | 0 | 删除 |
| `client`（`apiFetch` / `apiFetchResponse`） | 34 / 13 | 迁 apps/web（第一方 token+cookie 装配层，CLAUDE.md 约定的裸 fetch 替代品必须保留） |
| `socket` | 类型 only | 并入 agent-client |

### 1.4 client/resources（16 个）

仅 `sessions`、`auth`、`headless` 进入 agent-client 类型化公共面。
`api-keys`、`app-dev-templates`、`env-buckets`、`gis`、`memories`、`models`、`published-apps`、`registry`、`runs`、`scenarios`、`skills`、`solutions`、`user-preferences` 共 13 个**一律删除**，接入方对照 Swagger 用原生 `fetch` + `client.token` 调用。

### 1.5 组件目录

| 目录 | 文件数 | 目标归属 |
| --- | --- | --- |
| `components/chat` | 45 | 拆分：基础消息渲染 / 输入框进 SDK，分享、技能同步、模型选择等迁 apps/web |
| `components/card` | 31 | 迁 apps/web |
| `components/plan` | 13 | 迁 apps/web |
| `components/session` | 6 | 迁 apps/web |
| `components/workspace` | 4 | 迁 apps/web |
| `components/markdown`、`components/ai-elements` | 各 3 | 进 SDK（基础渲染层，需带 XSS 消毒用例） |
| `components/connection` | 3 | 迁 apps/web |
| `components/model`、`components/ui` | 各 1 | 迁 apps/web |
| `asr` | 4 | 迁 apps/web |
| `cards`、`devtools` | 1 / 6 | 迁 apps/web（devtools 禁止进 SDK） |
| `hooks` | 17 | 拆分：`useChat` 等会话钩子由 `useAgentSession` 取代，其余迁 apps/web |
| `lib` | 17 | 拆分：消息处理工具进 SDK，第一方工具迁 apps/web |
| `schemas` | 18 | 拆分：协议 schema 进 agent-client，业务 schema 迁 apps/web |
| `sockets` | 2 | 并入 agent-client |
| `types` | 2 | 拆分 |

### 1.6 复核结论：设计判断成立

- 16 个 client resource 中 13 个（81%）无第三方场景，判断「绝大多数 REST 接口接入方用不上」成立。
- 21 个 react/api 模块中 5 个在 apps/web 内**零消费**，属于历史遗留，直接删除。
- `apiFetch` / `apiFetchResponse` 是第一方 token/cookie 装配层，**必须随 apps/web 保留**，不进 SDK 公共面。

## 二、任务拆分

### 前置 0：ChatView spike（不占 commit）✅ 已完成（结论见 design.md 决策 3）

- [x] 0.1 搭建可运行 spike：Shadow DOM 内 Portal/弹层、字体与图标资源加载、暗色主题
- [x] 0.2 验证多实例挂载/销毁无内存泄漏（Playwright 多实例/卸载重挂用例）
- [x] 0.3 实测 IIFE 产物 raw / gzip 体积（1011KB / 303KB gzip），结论已回填 design.md
  - _需求：3.1、3.2_
- [x] 0.4 spike 通过，无需回退方案（`blade-agent.js` 首版只出 `BladeAgent`，`<blade-chat>` 延后），结论写入 design.md

### Commit 1：`feat(sdk): 新增 agent-client 核心包与版本握手` ✅ 已完成

- [x] 1.1 建包 `@blade-hq/agent-client`（仅依赖 `socket.io-client` + `arktype`）
- [x] 1.2 移植 PR #1293 的 `BladeClient` / `AgentSession` / `SessionHub` / projection 合流层
- [x] 1.3 按新设计收敛公共面：删除 `client.api` 逃生舱与 13 个长尾 resource（models/runs/skills…），暴露 `client.token`
- [x] 1.4 生命周期语义随移植的用例一并覆盖：重复 connect 引用计数、`dispose()` 后无回调、token/baseUrl 热更新、加载期流式事件去重
  - _需求：4.1、4.2、4.3、4.4_
- [x] 1.5 Server 新增 `GET /api/version`（无需鉴权）返回 `{ version, min_sdk }`
- [x] 1.6 Client → Server 校验：版本 API 404/不可达或正式版 < `1.1.1` 时抛 `VersionMismatchError`；预发布版不拦截；结果缓存、失败不缓存、`setBaseUrl` 后重探
- [x] 1.7 Server → Client 校验：**只在 Socket.IO 握手**校验 `sdk`/`sdk_version`，声明为旧包名/低版本 → 连接拒绝；**REST 一律不校验版本**（长尾接口用原生 fetch，不带标头）。「未声明即拒绝」暂缓到 commit 4，见 [known-issues.md](known-issues.md)
  - _需求：7.1、7.2、7.3（7.3「未声明」部分与 7.4「REST 错误响应」部分见 known-issues 说明）_
- [x] 1.8 移植 #1293 单元用例（实际 77 条）+ 新增版本握手 16 条，合计 agent-client 93 条 + Server 20 条全绿

> 验收：agent-client `pnpm typecheck` / `biome lint` / `vitest`（93）+ `pnpm build` 通过；
> Server `ruff` + `pytest`（sdk_version 20 + socketio/health 回归 53）通过；web 全量 typecheck/lint/test 绿。

### Commit 2：`feat(sdk): 新增 agent-react 绑定与 ChatView` ✅ 已完成

- [x] 2.1 `BladeProvider` / `useBladeClient` / `useAgentSession`（`useSyncExternalStore`）
- [x] 2.2 按 1.5 节拆分结论重建 ChatView 共享层
- [x] 2.3 确定并落地公共 props 清单与第一方扩展点（slot/renderers）边界
- [x] 2.4 自动建会话语义：`sessionId` > `createOptions` > 默认新建，重复挂载不重复建会话
  - _需求：3.1、4.5_
- [x] 2.5 ChatView 渲染冒烟测试 + React 18/19 matrix 进 CI

### Commit 3：`feat(sdk): 新增 blade-agent.js 静态产物` ✅ 已完成（e2e 10/10 绿）

- [x] 3.1 `<blade-chat>` 自定义元素 + 全局 `BladeAgent` 对象（含 `BladeClient` 全量能力）
- [x] 3.2 IIFE 单文件构建（内联 CSS + Shadow DOM），脚本 URL 从自身 `src` 推导以兼容反代子路径
- [x] 3.3 后端静态托管路由：内容 hash 文件名（强缓存）+ `/sdk/blade-agent.js` 稳定别名（短缓存）
- [x] 3.4 核实后为空操作：main 上 CORS 与 Socket.IO origin 已全开（design.md 决策 5 已更新），后端零改动；托管走 apps/web/public/sdk/ 随前端 dist
  - _需求：2.1、2.3、2.4_
- [x] 3.5 Playwright：加载、渲染、多实例隔离、卸载释放、attribute 更新
- [x] 3.6 Playwright：登录取消 / 弹窗拦截 / token 过期的界面反馈 + XSS 消毒用例
  - _需求：2.5、2.6、2.7_
- [x] 3.7 跨域全链路验收（两个不同 origin 服务）+ 最小 Vue fixture
  - _需求：2.3、3.2_

### Commit 4：`refactor(web): apps/web 切换至新 SDK` ✅ 已完成（含 browser-extension 改址）

- [x] 4.1 装配层 `apps/web/src/agent/app-socket.ts`：镜像 AgentSession 状态到第一方 store
- [x] 4.2 按 1.3 节迁移 21 个 api 模块（5 个删除）至 `apps/web/src/agent/`
- [x] 4.3 按 1.2 节废除 13 个模块级 store（2 个删除）
- [x] 4.4 按 1.5 节迁移组件目录，第一方能力改用 SDK 扩展点
- [x] 4.5 按 1.1 节逐一改址 11 个 subpath 的消费方（约 194 文件）
  - _需求：5.1、5.2_
- [ ] 4.6 人工回归 Factory V3 主链路（流式 + 历史两通道）——**PR 合并前必做，待人工执行**

### Commit 5：`docs(sdk): SDK 文档与公共面校验`

- [x] 5.1 两包 README（含长尾接口 `client.token` + 原生 fetch 示例与同源告警）
- [x] 5.2 公共面报告（scripts/public-api-report.mjs，TS 编译器实现，细到类成员）提交并进 CI（pnpm api:check）
- [x] 5.3 机器可读 manifest：公共声明 ↔ README anchor 映射校验
- [x] 5.4 `exports` map 已纳入校验（README 代码示例过 tsc 见遗留）
  - _需求：1.1、1.3、6.1、6.2、6.3_
- [x] 5.5 迁移路径文档（agent-kit 1.1.0 + ≤1.1.0 Server / 新 SDK + ≥1.1.1 Server，不支持交叉）
  - _需求：5.4_
- [ ] 5.6 public-skills 配套更新（外部仓库，本 PR 合并后另行提交）

### Commit 6：`chore(sdk): 删除 agent-kit` ✅ 已完成

- [x] 6.1 删除 `web/packages/agent-kit`，清理 workspace 引用
- [x] 6.2 全量 `pnpm typecheck` / `pnpm lint` / `pnpm lint:compat` / `pnpm test` / vite build / ruff / pyright / pytest 通过（唯一失败 test_bo_token_integration 为环境依赖型，clean main 同样失败）
  - _需求：5.3_

## 三、执行约束

- 每个 commit 必须通过全量 `pnpm typecheck` / `pnpm lint` / `pnpm test`，不只是可构建。
- 本仓库 squash merge，commit 边界仅服务评审期分段阅读。
- 若评审体量不可接受，commit 1–3（纯新增为主）可拆出先行合并。
