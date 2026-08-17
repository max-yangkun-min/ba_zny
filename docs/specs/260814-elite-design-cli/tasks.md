# 实施计划 —— `blade elite-design` 与专业设计原型面板

> 按"可交付的用户价值"拆分，尽量每个 PR ≤8 文件（CLAUDE.md）。建议顺序：内置 solution → CLI → 前端 Studio 集成 → show 面板路由。
>
> 实现状态（在干净 main 上直接开发，非 PR）：Task 1–4 已完成并提交；验证见文末。

- [x] 1. 内置 elite-design solution
  - 从 `product_design/src/agent/solution/` 迁移 designer 角色（role.yaml + AGENTS.md.j2）与 spec-builder 技能（SKILL.md + validate_spec.py）到 `host/src/blade_agent/host/solutions/builtin/elite-design/`
  - 写 `solution.yaml`（id: elite-design，role: elite-design-designer），角色/技能 id 对齐 product_design（ROLE_ID / SKILL_NAME 语义）
  - 加入 `REQUIRED_BUILTIN_SOLUTION_IDS`
  - 复核 SKILL.md 字符数 ≤20000（含行号前缀）
  - 与 app-dev 的 `product-design` SKILL 收敛（评审决定并存/抽共享）
  - 测试：`scan_builtin` 能加载、id 可解析
  - _需求：5.1, 5.2, 5.3, 5.4_

- [x] 2. CLI `elite-design create / send`
  - 抽取 `chat.go` 建会话+首轮公共逻辑为可复用函数
  - `internal/cmd/elite_design.go`：`newEliteDesignCmd()` + `create`（固定 solution_id=elite-design）+ `send`（等价 chat send）
  - `root.go` 注册 `newEliteDesignCmd()`
  - solution 缺失/未注册时明确报错（需求 1.4）
  - 敲定 `create` 是否允许省略 prompt（待确认决策 2）
  - 测试：`elite_design_test.go` 覆盖请求体 solution_id、send 参数校验/running 冲突
  - _需求：1.1–1.5, 2.1–2.4_

- [x] 3. Studio 集成进 apps/web 并分配 URL
  - 迁移 `product_design` 的 `src/spec|render|player|views|export` 到 `apps/web/src/components/elite-design/`（本体不放进 `src/agent/` 树，避免 browser-extension 别名越界）
  - 新增页面/路由 `/elite-design/:sessionId`（`App.tsx` 注册，鉴权包裹）
  - 数据读取改走 `@/agent` 的 BladeClient（`apiFetch`/`apiFetchText` 读 `product-spec/spec.json`、`screens/*.html`），删除 product_design 自带 token/baseUrl/IndexedDB 会话层
  - 字体/Tailwind 用 `apps/web/public/` 本地副本（离线）
  - 空态：spec 未生成时显示"原型尚未生成"（需求 3.3）
  - 明暗主题适配
  - _需求：4.1–4.4, 3.3_

- [x] 4. `show` 命令 + 专属面板路由
  - CLI `elite-design show <session_id>`：输出带 `_meta.ui`（target=preview, resourceUri=/elite-design/<sid>, title=专业设计原型）的 JSON
  - 前端 `ui-store.ts`：`ActiveRightTab` 增加 `"elite-design"`；RightPanel 增加「专业设计」专属 tab（iframe `/elite-design/:sid`，参考 vibe-preview）
  - `event-bridge.ts`：新增 `isEliteDesignPreview(ui)` 判定（URL 前缀 `/elite-design/`），命中则路由到 elite-design tab + autoJump/未读，`continue`；按 session_id 去重
  - 判定函数放 `src/agent/`（不反向 import `@/components`）
  - 测试：`show` JSON 结构；面板出现/聚焦/去重
  - _需求：3.1, 3.2, 3.4, 3.5_

- [x] 5. 一致性与覆盖面验证
  - `_meta.ui` 抽取被 `show` 输出触发：已用 host `extract_tool_ui_payload` 端到端验证（模拟命令工具 output 包裹 → 抽出 ui、剥离 _meta）
  - 流式/历史同结果：`show` 的路由分支与既有 app-dev/pushArtifact 逻辑同处 event-bridge 的 turn.blocks 循环，两通道共用，继承一致性
  - `/chat` 与软件工厂：RightPanel 为共享组件，「专业设计」页签同时加入基础 tab 与 workspace 排序
  - daemon 原生路径：本分支（干净 main）不含 daemon 原生智能体，不适用
  - _需求：6.1, 6.2, 6.3_

- [ ] 6. 构建与联调（部署时执行）
  - `dist/blade` 为 git-ignore 的构建产物，部署/CI 时按 Linux 架构重建注入沙盒（CLAUDE.md 容器调试三条），不入库
  - 未做：需运行完整服务端 + 沙盒 + 浏览器的**实机联调**（create→send→show→右侧面板出现原型）。live `create` 需 PAT/鉴权环境，本次未起完整栈
  - _需求：全部_

## 验证状态

已通过：
- 内置 solution：`scan_builtin` 加载、id 可解析、`validate_spec.py` 自动豁免原生编译；solution/session 回归 75 项通过
- CLI：`go build` 通过；`elite_design_test.go` 3 项通过；`show` stdout→host `_meta.ui` 抽取端到端验证
- 前端：`pnpm -r typecheck`（含 browser-extension）通过、`pnpm build` 通过、`ui-meta.test.ts` 5 项通过

未做（需实机）：完整服务端+沙盒+浏览器的可视联调；`dist/blade` 重建注入。

## 与设计的偏差（实现中确定）
- 内置 solution 未加入 `REQUIRED_BUILTIN_SOLUTION_IDS`（该集合仅 general_chat；对齐 app-dev 的做法），而是加入 `BUILTIN_SOLUTION_IDS`（区分内置/用户 solution 的实际判据）。缺失时 `create` 会明确报错，满足需求 1.4。
- `create` 额外传 `biz_role_id=elite-design-designer`（携带角色指纹、供记忆域）；路由校验只要求存在 solution 引用，接受该字段。
- 「专业设计」tab 由 `show` 触发后出现（`eliteDesignPreviewUri` 非空），符合"git 初始化后才有"的心智；判据用 URL 前缀 `/elite-design/` 而非 title。
- Studio 集成时额外迁移了 `studio.css`（视图组件依赖的布局类），并把全局 `body/html/.app` 规则收敛到 `.elite-studio-root` 作用域，避免污染 apps/web。App.tsx 用 `lazy`（页面是 default export）而非 `lazyNamed`。
