# 全项目 CI 瘦身审计（#3565）

> 首批历史记录：本文件描述已合并的 #3567。完整瘦身的当前方案见 [完整方案](design-full.md)；后续不调整并行度，以减少测试量与无关触发为目标。

基线：`ea861209e4b4e19abecac1f2273f37564189d1ad`。本 PR 先交付可独立验证的重复准备清理和 SDK 触发收窄；**不关闭 #3565**。全项目测试价值清理、套件并行化及三次同条件前后采样仍是后续工作，不能把这轮配置改动视为整个 issue 验收完成。

## 设计与质量边界

- Python 六片仍为 `-n 4 --dist loadfile`，保留 collection 并集校验、耗时 baseline 校验、独立串行例外与离线限制。默认用例、marker、baseline 均不改。
- 六片不再构建 `/tmp/blade` 或预编译 Go history fixture。`test_runner_history_parity.py` 的两个跨语言用例都是 `process`；legacy MCP CLI fixture 的消费者也为 `process`；依赖 PATH 中 blade 的后台 daemon 用例也为 `process`。它们在快速门禁里先跳过，不会执行 fixture。Go 工具链及私有依赖准备暂留，避免与这轮编译清理混淆。
- 跨语言 Context、turns、技能上传、加密互通仍由 `validate-web` 执行；完整 process 集合仍在 `scheduled-slow` 每周一及手动运行，CLI 构建保留在该流程。原生 smoke 的 CLI 准备保留。`local_check.sh` 不再为快速阶段预编译 history，后续 process 阶段仍执行。
- IIFE 的源码输入为 agent-react、agent-client 和 ui；样式生成通过 ui 的 shadow/theme/scoped CSS 与 `@source` 扫描共享组件。IIFE 不导入 apps/web、desktop、agent-vue 或 app-preview。React 18 gate 同样只消费 agent-react 及其共享依赖。锁文件、workspace、根 package、基础 TS 配置、安装 hook 与门禁自身的修改仍触发这两项；E2E 测试修改也触发。
- `validate-web` 的综合检查不收窄，所有宿主类型、扩展构建、SDK 打包、首屏及 dist 大小检查继续保留。新增 SDK workspace 依赖时必须同步 `sdk_embed` 过滤器。
- Windows 安装包 PR gate 不迁移、不收窄 CLI 触发；安装从整个 workspace 改为 desktop 及依赖闭包。desktop 只有外部 npm 依赖，安装 hook 仍由根 package 执行；daemon 二进制仍单独由 Go 构建并传给打包器。
- required `ci` 汇总的依赖和失败/取消判定不改；无关路径的正常 skip 仍与失败区分。

## 全项目检查清单

| 套件/步骤 | 保护的行为与消费者 | 本轮决定与理由 |
| --- | --- | --- |
| Python Ruff / Pyright | Python 服务、协议类型与静态错误 | 保留 |
| Python 六片 + 串行例外 | 默认离线业务回归、SQLite；仓库路径例外 | 保留所有用例；移除六份 CLI 构建和六份 history 预编译 |
| duration / collection 校验 | 六片与默认集合一致，无重复；耗时基线可读 | 保留；未删改测试不刷新 baseline |
| PG portability / lifecycle | 生产 PG schema、生命周期与结算 | 保留；SQLite 不能替代 |
| native smoke | 原生扩展交付、保留源码、legacy MCP | 保留独立触发与 CLI 构建；源码测试不能替代 |
| CLI test / vet / 六平台编译 | 沙盒 CLI 和 daemon 跨平台编译 | 保留；桌面、后端与沙盒均消费 |
| BA test / blade_dev / vet / routes / build | Go 运行循环、网关、历史、路由配置与开发授权 | 保留；Python parity 不是 Go 完整回归的替代 |
| daemonrpc | Go 模块之间共用 RPC 协议 | 保留 BA gate 与本地检查入口 |
| browserd test / vet / 双 Linux 编译 | 沙盒浏览器协议及两架构注入产物 | 保留 |
| Windows history guard | Python/Go 侧车锁互通 | 保留；Linux 不覆盖 Win32 锁语义 |
| Web 五套单测 | client/react/vue/app-preview/内置 Web | 保留原串行方式；未获 CPU/内存证据前不并行叠加 Vitest worker |
| Web API report / gen types | SDK 公开 API 与 REST 类型漂移 | 保留；后端 server 改动继续触发 |
| Web lint / compatibility / typecheck | Web、SDK、扩展与 workspace 类型消费者 | 保留宽触发 |
| Web build / first-screen / dist / packed SDK | 冷启动、构建产物和真实打包消费者 | 保留，不能用总 dist 大小替代首屏检查 |
| 扩展 release-version / build / unit | 商店版本规则、扩展宿主及离线 smoke | 保留 Web 综合检查中的入口 |
| React 18 compatibility | SDK 的 React 18 接入方 | 按共享 SDK 输入触发；宿主页面不再触发 |
| blade-chat E2E | IIFE、Shadow DOM 与静态嵌入冻结契约 | 同上；测试文件与构建输入继续触发 |
| PA build / test / Docker startup | 独立 PA 的 SDK 消费及生产启动 | 保留已有应用依赖闭包安装；镜像构建语义不改 |
| Trade Advisor build / test | 独立应用、client/react/ui 消费链 | 保留已有应用依赖闭包安装 |
| Windows installer typecheck / test / pack | Electron 壳、Go daemon 和真实安装产物 | 保留完整安装包，仅收窄 npm 安装范围 |
| weekly process | 真实子进程、信号、冷编译及进程生命周期 | 保留每周和手动入口，不新迁移步骤 |
| weekly staticlint | staticcheck、deadcode 及平台/tag 组合 | 保留三个 Go 模块固定版本工具 |
| release workflows | 原生交付、镜像、多架构与版本发布 | 不修改；本 issue 禁止改变发版/部署 |

## 触发矩阵

下表是单一路径修改的预期；多路径 PR 取并集。CI 配置自身会触发全 gate。

| 代表路径 | Python（含 PG） | Web 综合 | React 18 / embed | Go / Windows / 独立应用 |
| --- | --- | --- | --- | --- |
| docs/guide.md | 跳过 | 跳过 | 跳过 | 跳过 |
| host/src/blade_agent/host/memory/store.py | 执行 | 跳过 | 跳过 | 跳过 |
| server/src/blade_agent/server/routes/sessions.py | 执行 | 执行 | 跳过（SDK 源码未变） | 跳过 |
| ba/internal/runner/loop/loop.go | 跳过 | 跳过 | 跳过 | BA |
| builtin/clis/blade-cli/internal/cmd/root.go | 执行 | 跳过 | 跳过 | CLI + Windows installer |
| web/apps/web/src/App.tsx | 跳过 | 执行 | 跳过 | 跳过 |
| browser-extension/src/sidepanel/chat-surface.tsx | 跳过 | 执行 | 跳过 | 扩展在 Web 综合门禁中 |
| web/packages/agent-client/src/index.ts | 跳过 | 执行 | 执行 | PA + Trade Advisor |
| web/packages/agent-react/src/chat/chat-view.tsx | 跳过 | 执行 | 执行 | Trade Advisor |
| web/packages/ui/src/styles/theme.css | 跳过 | 执行 | 执行 | Trade Advisor |
| web/e2e-sdk/tests/contract.spec.ts | 跳过 | 执行 | 执行 | 跳过 |
| apps/personal-agent/src/server.ts | 跳过 | 跳过 | 跳过 | PA |
| apps/trade-advisor/src/App.tsx | 跳过 | 跳过 | 跳过 | Trade Advisor |
| web/apps/desktop/src/main/index.ts | 跳过 | 执行 | 跳过 | Windows installer |
| web/pnpm-lock.yaml | 跳过 | 执行 | 执行 | PA + Trade Advisor + Windows installer |

## 测试价值审查与剩余工作

本轮不删除/合并测试。`test_orchestrator_prompt.py` 的工具名、模式过滤、路径、Context 与 system prompt 分离保护真实契约，应保留；其中 OfficeCLI/DuckDB/RenderHtml/update_plan 的逐句方法文案需要另行去重，保留工具存在性与提示按可用工具门控的行为验证。删改后必须串行刷新 baseline，不能在本 PR 顺带删除而漏掉刷新。

`test_chrome_cli.py` 的源码断言质量有限，但 select 重复 value/disabled/multiple、历史导航 bfcache、daemon 异常及对话框失败上报均记载真实回归。不能因它们是字符串断言就删除，应先在真实 Chromium/daemon 上建立更小的行为替代。该文件目前没有整体 process marker，帮助/诊断子进程检查也在默认快速集合中；需要基于实际耗时和行为风险逐项审查，不能因使用 subprocess 就整组迁走。

本轮没有移动重检查、改变 autouse fixture、调整 worker 数或修复偶发失败。认证/CLI 超时继续引用 #3327、#3181、#3416、#2489、#3561。后续需补全测试组级审计、同缓存条件三次前后采样（含失败与重跑）、CPU/内存采样，然后才能决定五套前端单测并行化与 Windows 触发收窄。

## 证据

历史样本来自 GitHub `gh run view --json jobs,createdAt,updatedAt,attempt`。以下 job 总时间为非 skipped job 的 `completedAt - startedAt` 之和，不是账单分钟；端到端列包含排队与重跑间隔。三次均为 attempt 2，改动范围不同，只用于说明成本，不作为同条件优化验收。

| CI run | 端到端秒（含重跑间隔） | job 总秒 | 六片可删除的编译步骤总秒 | Web job 秒 |
| --- | ---: | ---: | ---: | ---: |
| [38530134493](https://github.com/blade-hq/blade-agent/actions/runs/38530134493) | 417 | 1348 | 49 | 232 |
| [38527986116](https://github.com/blade-hq/blade-agent/actions/runs/38527986116) | 896 | 1342 | 52 | 196 |
| [38532327363](https://github.com/blade-hq/blade-agent/actions/runs/38532327363) | 437 | 1102 | 41 | 203 |

本地校验：`compact_test_durations.py --check` 通过；`check_test_shards.py` 验证 7305 个用例（六片 1217/1217/1217/1217/1218/1218 加独立串行 1）。实际 collection 比 issue 当时记录的 7297 多，不用旧数量替代当前校验。CLI/history 消费者的默认模式运行为 **19 passed, 5 skipped**；五个 process 用例在 fixture 执行前跳过。

桌面验证：pnpm 10.33.0 的依赖闭包安装、typecheck 与五个文件的 **50 个单测**通过；宿主/SDK/共享 UI/锁文件/workflow 共 12 个代表路径的 SDK 触发判断符合矩阵。`bash -n local_check.sh`、相关 Ruff 与 `git diff --check` 通过。Windows 实际打包由 PR workflow 验证，本地 macOS 结果不代替它。

审计还发现 [scheduled-slow 38198960589](https://github.com/blade-hq/blade-agent/actions/runs/38198960589) 为 **18 failed / 204 passed / 4 skipped**，前两次定期运行也失败。最新日志有旧 `run_spec` 断言、Context 预期、entrypoint 信号/超时等不同根因；已用 #3566 单独跟踪当前 main 重现和行为修复，不能宣称 weekly process 已健康。本轮没有新增迁移步骤，也不以该定期流程替代现有 PR gate。

提交钩子实际验证 **548 个模块原生编译通过**。同时暴露本地维护改动的成本：`BUILD_CONFIG_PATHS` 把 CI workflow、local_check 和 pre-commit 也当作全量原生重编译输入；该成本记入后续清单，待与实际构建输入一起收敛。
