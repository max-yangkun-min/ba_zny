# 实施计划

按"先打地基（类型生成 + 后端 schema）→ 再造结构（SDK 包重组）→ 再迁移消费方（apps/web）"的垂直切片拆分。每个任务可独立运行验证、独立 commit。

---

- [x] **1. 后端 socket schemas + OAuth mock + OpenAPI 链路打通**
  - **文件**：
    - 新建 `server/src/blade_agent/server/socket_schemas/__init__.py`（按 design §4.1 路由表）
    - 新建 `server/src/blade_agent/server/scripts/gen_socket_types.py`（输出 `.socket-events-schema.json`）
    - 新建 `configs/oauth_config.mock.yaml`（最小 mock，committed）
    - 修改 `server/src/blade_agent/server/socketio_handlers.py`：在核心 handler 顶部加 schema 校验（校验失败 emit `system:error`，不 raise）
    - 修改 `.gitignore`：确保 `oauth_config.mock.yaml` 不被排除
  - **做什么**：把 5 个 client→server + 8 个 server→client 核心事件抽出 Pydantic 模型；写一个能在最小环境（含 mock OAuth）启动后端并通过 `/openapi.json` 的脚本入口；写一个 Python 生成器输出中间 JSON Schema 清单。
  - **完成标准**：
    - `OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml uv run uvicorn blade_agent.server.app:create_app --factory --port 8020` 启动成功
    - `curl -fsS http://localhost:8020/openapi.json` 返回非空 JSON
    - `uv run python -m blade_agent.server.scripts.gen_socket_types` 输出合法 JSON 到 stdout
    - 现有 `uv run pytest server/tests` 不回归
  - **关联决策**：D-03, D-04, D-05

- [x] **2. 新 SDK 骨架：`@blade-hq/agent-kit` 双子包 + 类型生成管线**
  - **文件**：
    - 重写 `web/packages/agent-kit/package.json`（按 design §2.3 完整 exports / publishConfig / peerDeps）
    - 新建 `web/packages/agent-kit/tsup.config.ts`、`tsconfig.json`
    - 新建 `web/packages/agent-kit/scripts/gen-types.mjs`（驱动 `openapi-typescript` + 消费 task 1 的 JSON Schema → 拼装 `socket-events.ts`）
    - 新建空骨架：`src/client/{index.ts, blade-client.ts, rest.ts, socket.ts, auth.ts}`
    - 新建空骨架：`src/react/{index.ts, bootstrap.ts, provider.tsx, context.ts}`
    - 新建 `src/client/types/{rest.ts, socket-events.ts, index.ts}`（首次生成产物，committed）
    - 修改 `web/pnpm-workspace.yaml`：暂不删除 `@bladeai/agent-core`，保持并存以便逐步迁移
  - **做什么**：建立目录结构、安装 `openapi-typescript` 和 `json-schema-to-typescript`，跑通"启后端 → 生成 rest.ts + socket-events.ts"端到端流程。`BladeClient` 实现 §5.2 的 json/text/blob/formData/fetch/buildAuthedUrl 全部基础方法。`createSocket` 返回 `Socket<ServerToClientEvents, ClientToServerEvents>` 强类型实例。
  - **完成标准**：
    - `pnpm -F @blade-hq/agent-kit gen:types` 在 task 1 后端运行时成功，产物可 commit
    - `pnpm -F @blade-hq/agent-kit typecheck` 通过（含 `socket-events.ts` ACK 签名）
    - 写最小 test：`new BladeClient({ baseUrl, token }).json('GET', '/api/...')` mock fetch 验证 Authorization 头和 credentials
    - `pnpm -F @blade-hq/agent-kit test` 通过
  - **关联决策**：D-01, D-02, D-04, D-06, D-07, D-10

- [x] **3. core → agent-kit 代码迁移：resources + stores + hooks + components**
  - **文件**：
    - 把 `web/packages/core/src/api/*` 按 design §5.3 迁移矩阵搬到 `web/packages/agent-kit/src/client/resources/*`，每个 resource 用 BladeClient 实例方法重写（不再读 useAuthStore）
    - 把 `web/packages/core/src/stores/*` 搬到 `web/packages/agent-kit/src/react/stores/*`，加 `_client` 字段 + `setClient` action
    - 把 `web/packages/core/src/hooks/*` 搬到 `web/packages/agent-kit/src/react/hooks/*`，改用 `useBladeClient()` 取实例
    - 把 `web/packages/core/src/components/*` 搬到 `web/packages/agent-kit/src/react/components/*`
    - 把 `web/packages/core/src/devtools/*` 搬到 `web/packages/agent-kit/src/react/devtools/*`
    - 把 `web/packages/core/src/asr/*` 搬到 `web/packages/agent-kit/src/react/asr/*`
    - 新建 `web/packages/agent-kit/src/react/sockets/event-bridge.ts`：把原 `socket.ts` 中"事件 → store action"的桥接逻辑抽出
    - 实现 `bootstrapBladeClient` + `attachClientToStores` + `bridgeSocketEvents`
    - 删除 `web/packages/core/` 整个目录
    - 更新 `pnpm-workspace.yaml`，移除 `@bladeai/agent-core`
  - **做什么**：所有功能搬家，client 子包零 React 依赖（grep `useAuthStore|zustand` 应零匹配于 `src/client/`），react 子包通过 bootstrap 注入 client 到 stores，socket 事件桥接到 store action。
  - **完成标准**：
    - `grep -rE "useAuthStore|from 'zustand'" web/packages/agent-kit/src/client/` 零匹配
    - `pnpm -F @blade-hq/agent-kit typecheck` 通过
    - `pnpm -F @blade-hq/agent-kit test` 通过（迁移原 core 的 test 文件）
    - 包目录 `web/packages/core` 不存在
  - **关联决策**：D-01, D-02, D-08, D-11

- [x] **4. apps/web 迁移：所有 import 改名 + 同步 bootstrap**
  - **文件**：
    - `web/apps/web/src/main.tsx`：删除 `setBaseUrl()` / `attachHostBridgeListener()` 调用，改为 `bootstrapBladeClient({ baseUrl })` + `<BladeClientProvider>`
    - 全仓库批量替换：`from "@bladeai/agent-core"` → `from "@blade-hq/agent-kit/react"`；`from "@blade-hq/agent-kit"`（根）→ `from "@blade-hq/agent-kit/react"`；其他 subpath 按 design §2.3 调整
    - 保留 `import "@blade-hq/agent-kit/cards/register"` 等 side-effect
    - 业务代码中的裸 `fetch(` / `from "socket.io-client"` 全部改为通过 SDK；少数合理 fetch 用 `// SDK-EXEMPT` 标注
  - **做什么**：让 apps/web 完成 dogfooding 迁移。
  - **完成标准**：
    - `rg "from ['\"]socket\.io-client['\"]" web/apps/web/src` 零匹配
    - `rg "\bfetch\(" web/apps/web/src --type ts --type tsx | rg -v "SDK-EXEMPT"` 零匹配
    - `rg "@bladeai/agent-core" web/apps/web/src` 零匹配
    - `pnpm -F @agent/web typecheck` 通过
    - `pnpm -F @agent/web build` 通过
  - **关联决策**：D-08

- [ ] **5. CI 守护 + 端到端验证**
  - **文件**：
    - 修改 `.github/workflows/web.yml`（或对应 web CI 文件）：增加 design §8.1 的 step（OAuth mock → 起后端 → curl 等待 → 生成 → diff 校验）
    - README/agent-kit 顶部加 SDK 简介（subpath exports / bootstrap / 认证两种模式），不含发布说明（D-10）
  - **做什么**：CI 实测可跑，apps/web 端到端手测核心流程。
  - **完成标准**：
    - CI 在干净环境跑通 gen:types + diff exit-code 0
    - 故意修改 server schema 后不 regen 类型，CI 应失败（手动验证一次）
    - 本地 `pnpm -F @agent/web dev`：新建会话 → 发送消息 → 流式响应 → 结束 工作正常
    - 计划模式、技能浏览、API Keys 管理工作正常
    - Node REPL 端到端：`new BladeClient({ baseUrl, token: 'sk-blade-...' })` + `client.sessions.list()` 返回正常（手动验证 D-07 第三方场景）
  - **关联决策**：D-07, D-08, D-09

---

## 任务依赖

```
1 (后端 schemas + OAuth mock)
  ↓
2 (新 SDK 骨架 + 类型生成管线)
  ↓
3 (core → agent-kit 代码迁移)
  ↓
4 (apps/web 迁移)
  ↓
5 (CI 守护 + 端到端)
```

每个任务完成后独立 commit，便于回滚和 review。
