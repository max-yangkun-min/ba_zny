# Codex 审查报告

审查时间：2026-05-23
审查方式：mcp__codex__codex，read-only sandbox，高推理强度
结论：**no（不可进入实现），需要先修订 design.md**

## 严重缺陷（已在 design.md 修正）

### 1. Provider/attachClient 时序不成立
**问题**：把 store 注入放到 `useEffect`，但首屏 `hydrateFromCookie()` / store action / socket reconnect 都可能在 attach 前执行。
**证据**：`apps/web/src/main.tsx:44,45,152,158`, `stores/auth-store.ts:73,91`
**修正**：design §6/§7 改为"同步 bootstrap"模式 —— 在 `createRoot().render()` 前同步 `new BladeClient()` 并 `attachClient()`，Provider 只承载 context 不做初始化。

### 2. Socket 事件清单不完整
**问题**：design §4.1 漏掉 `turn:start/patch/end`、`task:updated/synced`、`artifact:created/updated`、`bg:started/tasks_completed`、`skills:changed`、`session:rewind` 等关键流式事件。若 TypedSocket 按已列事件名收紧，现有 `socket.ts` 编译失败。
**证据**：`socket.ts:364-642`, `bridge.py:13,27,155,181`
**修正**：design §4.1 改为列全 22+8=30 个事件，未精确建模的 payload=unknown。

### 3. chat:send schema 错了
**问题**：design 写的是 `{session_id, text, mode}`，真实 payload 是 `{session_id, message, mode, askuser_answer?, model?, whatif?, replay_decision?, runtime_env?}`，mode 是 planning/executing。
**证据**：`socketio_handlers.py:532,539,607,763`, `socket.ts:918,926`
**修正**：以后端 handler 实际读取的字段为准，删除 design 中的协议示例错误。

### 4. _request 太简单
**问题**：固定 JSON content-type + json() 返回，覆盖不了 text / blob / FormData / multipart upload / credentials omit / query-token URL。
**证据**：`api/client.ts:156,166`, `api/sessions.ts:261,446,574,605`, `vibe-coding.ts:179,191`
**修正**：design §5.1 BladeClient 暴露 `json/text/blob/response/formData/buildAuthedUrl` 等基础能力。

### 5. exports 删除现有运行入口
**问题**：apps/web 通过 root + `cards/register` + `chat` + `plan` + `session` + `workspace` + `devtools/bridge-devtools` 多个 subpath 使用 SDK。design 只留 `/client` `/react`。
**证据**：`main.tsx:16,17,219`, `agent-kit/package.json:20`
**修正**：design §2.3 改为 `/client` `/react` 为新主入口，同时**保留** `cards/register` / `devtools/bridge-devtools` 等 side-effect 入口；root export 移除（apps/web 改为显式 import from `/react`）。

### 6. CI 缺少 OAuth mock 配置
**问题**：`create_app()` eager 加载 OAuth 配置，`configs/oauth_config.yaml` 被 gitignore，CI 干净环境会启动失败。
**证据**：`app.py:270`, `auth_setup.py:120,125`, `.gitignore:4`
**修正**：design §8.1 增加 CI step 显式设置 `OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml` 并指定临时 `WORKSPACE_PATH`。

## 中等问题（已在 design.md 修正）

### 7. client 子包要避免依赖 store
**问题**：现有 `core/api/client.ts` 直接 `useAuthStore.getState()`，搬到 `/client` 会把 Zustand 拖入纯网络层。
**修正**：design §5/§6 规定 client 子包只从 `BladeClientOptions` 读 baseUrl/token/fetch；现有 auth-store 读取代码迁移到 `/react` 的薄适配层。

### 8. Socket ACK 类型缺失
**问题**：`chat:compact` 用 ACK callback，gis 也返回 dict。`(payload) => void` 签名无法表达。
**证据**：`socket.ts:946,955`, `socketio_handlers.py:916,1009,1053`
**修正**：design §4.3 事件表支持 `(payload, ack) => void` 签名，对 ACK 事件单独标注。

### 9. ASR binary 不能由 Pydantic JSON Schema 生成
**问题**：`asr:audio` payload 含 ArrayBuffer/bytes，不是 JSON。
**证据**：`use-voice-input.ts:294,309`, `socketio_handlers.py:1237,1247,1261`
**修正**：design §4 明确 ASR 事件类型手写，列为 raw-binary escape hatch。

### 10. pnpm workspace dev 路径
**问题**：exports 指向 `dist/*`，但 workspace dev 时未必先 build。Vite 解析可能失败。
**修正**：design §2.3 增加 `publishConfig` 模式 + `exports` 同时含 `"source": "./src/<sub>/index.ts"`（pnpm/Vite 友好），dev 走源码，发布时切到 dist。

### 11. resource 映射清单不完整
**问题**：只列 sessions/skills/memories/models/api-keys。实际还有 scenarios / software-factory / solutions / vibe-coding / licenses / registry / env / partner-skill / user-preferences。
**修正**：design §5.3 增加完整迁移矩阵表。

## 评估总结

design.md 已根据上述 11 项问题修订完成，进入下一阶段（tasks 拆分 + Codex 编码）。
