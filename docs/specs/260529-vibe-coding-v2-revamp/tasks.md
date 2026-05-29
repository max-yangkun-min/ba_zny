# 实施计划 — Vibe Coding V2 优化与替换 V1

> 配合 requirements.md / design.md。垂直切片，逐任务验证。提示词全文已获用户批准。

- [x] 1. 模板机制与端口约定（host 模板侧）
  - **文件**: `coding_templates/electron-app/`（删除）、`coding_templates/basic-app/frontend/vite.config.ts`、`host/.../vibe-coding-v2/roles/default/init/run.sh`、`server/src/blade_agent/services/app_publish.py`
  - **做什么**: 删除 electron 模板；模板端口改为前端 5000 / 后端 5001（去掉 5173/80，proxy target 指向 `localhost:5001`）；`init/run.sh` 改为把模板铺进 `$WORKSPACE_DIR/.code_templates/<name>/` 而非工作区根；`.code_templates` 加入发布强制排除列表
  - **完成标准**: init 后工作区根不含 frontend/backend、`.code_templates/basic-app/` 存在；vite.config 无 5173/80；发布快照不含 `.code_templates`；ruff + 相关单测通过
  - **关联决策**: D-01, D-02

- [x] 2. 用户访问地址检测与端口表渲染（server + host）
  - **文件**: `server/src/blade_agent/server/socketio_handlers.py`、会话级运行时存储、`host/src/blade_agent/host/solutions/prompt_renderer.py`、`host/src/blade_agent/host/orchestrator/prompt.py`
  - **做什么**: socket `connect`/`session:subscribe` 时从握手 environ（`HTTP_X_FORWARDED_HOST` 优先 → `HTTP_HOST`/`HTTP_ORIGIN`，proto 决定 scheme）取 access host，写入 session 运行时（每次连接刷新、不持久化）；`build_prompt` 时读运行时 host，给每个端口项渲染 `access_url`（`http://<host>:<host_port>`）
  - **完成标准**: host 提取单测（优先级/回退/proto/换连接刷新）通过；端口表渲染 `access_url` 快照测试通过；ruby 行数检查通过
  - **关联决策**: D-03

- [x] 3. `blade ui` CLI 命令（cli）
  - **文件**: `cli/internal/cmd/ui.go`（新增）、`cli/internal/cmd/root.go`
  - **做什么**: 新增 `blade ui`，支持 `--url`（默认 target=preview）/ `--html`（默认 target=inline，读文件、200KB 上限、不注入 Tailwind）/ `--inline` / `--preview` / `--title` / `--height`；`--url` 与 `--html` 互斥；输出带 `_meta.ui` 的 JSON 到 stdout；`root.go` 注册
  - **完成标准**: `cd cli && make test` 通过；各参数组合 stdout JSON 正确；补一条「stdout 能被 `extract_tool_ui_payload` 提取」的契约测试
  - **关联决策**: D-04, D-05

- [x] 4. 入口切换到 V2（web）
  - **文件**: `web/apps/web/src/pages/HomePage.tsx`
  - **做什么**: `isAppDevMode` 分支改为 `sessionsApi.createSessionWithRequest({ intent, solution_id: "vibe-coding-v2", model })`，导航 `/sol/vibe-coding-v2/sess/:id`；移除该分支对 V1 `createVibeCodingSession` 的调用（V1 其余代码保留不动）
  - **完成标准**: `pnpm lint` + `pnpm typecheck` 通过；从首页「应用开发」创建会进入 V2 Solution 会话
  - **关联决策**: D-06

- [x] 5. 提示词全文更新（host，收尾）
  - **文件**: `host/.../vibe-coding-v2/roles/default/AGENTS.md.j2`
  - **做什么**: 按 design.md 第三节已批准全文替换：项目结构 + 选择模板清单（basic-app）+ 端口表（用 `access_url`）+ 前后端通信（已配 5001）+ 连通性自测（localhost）+ `blade ui` 用法 + 发布上线（原样）
  - **完成标准**: 渲染快照测试通过（端口表正确引用任务 2 的 `access_url`）；内容与第三节一致
  - **关联决策**: D-02, D-03, D-05, D-07
  - **依赖**: 任务 1（模板名）、任务 2（access_url 变量）、任务 3（blade ui 命令）
