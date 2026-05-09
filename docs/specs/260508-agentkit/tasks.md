# 实施计划

> 需求见 [requirements.md](./requirements.md)；设计见 [design.md](./design.md)。

## Wave A — 文档与契约（spec）

- [x] 1. 建立与本仓库一致的 spec 三件套（`requirements.md` / `design.md` / `tasks.md`），并删除旧的多文件碎片命名
  - _需求：需求 3_

## Wave B — 前端：凭证与包

- [x] 2. `auth-resolve` + `configureClient({ auth })` + Socket `resolveSocketToken` 与 REST 对齐
  - **文件**：`web/packages/core/src/api/auth-resolve.ts`、`client.ts`、`socket.ts`
  - _需求：需求 2_
- [x] 3. 新增 `AgentKitProvider` 并自 `web/packages/core` 主入口导出
  - **文件**：`web/packages/core/src/react/AgentKitProvider.tsx`、`web/packages/core/src/index.ts`
  - _需求：需求 2_
- [x] 4. 新增 npm 包 `@bladeai/agent-kit`（子路径 `client` / `react` / `ui` 等）
  - **目录**：`web/packages/agent-kit/`
  - _需求：需求 1_

## Wave C — Dogfood 与锁文件

- [x] 5. `apps/web` 全部改为依赖 `@bladeai/agent-kit`，不再直接引用 `@bladeai/agent-core`
  - _需求：需求 1（D-04）_
- [x] 6. 更新 `web/pnpm-lock.yaml`（与本 workspace 一致）
  - _需求：需求 1_

## Wave D — Python REST（v1）

- [x] 7. workspace 包 `blade-agent-kit`：最小 REST 客户端 + 根 `pyproject.toml` members + ruff `src`
  - **目录**：`agent-kit-python/`
  - _需求：需求 5_

## 后续（未纳入首航完成定义）

- [ ] 8. 填写 [design.md §5.4](./design.md) Casdoor Keys **验证记录**
  - _需求：需求 4_
- [ ] 9. （可选）`createAgentSocket` 工厂化与单测友好封装
- [ ] 10. （可选）主应用根节点统一改为 `AgentKitProvider`（与 `main.tsx` 手写初始化二选一文档化）
- [ ] 11. （P1）统一错误体 + `request_id`（FastAPI 全局 handler）
- [ ] 12. （P1）OpenAPI → TS 类型/codegen
- [ ] 13. （P2）Python Socket.IO 客户端
- [ ] 14. （可选）ESLint `no-restricted-imports` 禁止 `apps/web` 引用 `@bladeai/agent-core`
