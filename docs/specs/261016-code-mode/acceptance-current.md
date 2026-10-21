# #3660 本轮实现与验收

## 2026-10-19：真实智能体自主纠错与应用工具交付通过

使用同一应用用户已绑定的本机 BA 授权，在私有隔离数据库副本执行真实模型试跑；没有改变生产任务或额度。目录中的实际模型 ID 为 `upstream/deepseek-4.1-flash`，来源 ID 修复为25位。会话 `2026-1019-0800-5rc2au7w` 中，测试只提交带错误的初始程序，没有提供修正代码：

1. 智能体原样运行 `const sample: number = "21"; text(sample * 2);`，返回真实 TS2322、第1行第7列、`precheck_error`，`calls=[]`。
2. 同一会话智能体自行改为数值字面量21，未使用force，执行成功，显式输出 `[42]`。
3. 智能体继续通过 Code Mode 调用本人应用的 `send_user_message`、`save_artifact`、`submit_research`，保存固定报告revision并正式交付。三次调用审计耗时47/43/28 ms。

原始程序、诊断、实际输出、调用审计和正式交付见[真实模型证据](evidence/real-agent-correction-20261019.json)。会话创建及Code Mode实际执行已证实；此前“由测试提交修正代码”的证据缺口已补齐。没有调用市场源，此试跑不代表真实行情策略研究通过。测试过程中最初两次lazy_tool_search错误也保留在私有原始记录，不将其省略解释为全程无错误。

**仍待验证：同一真实会话的浏览器运行/停止/流式/刷新/历史闭环。** 当前只有实际SDK流式消费及持久交付，不把它升级为页面验收。下方为此前检查记录，状态以本节为准。

## 2026-10-19 补充：性能拆分证据已补齐，真实会话两项仍待执行

新增独立测量脚本，在 dev16 与真实沙盒测试相同的 `blade-sandbox:v2610.0.0-beta.49` 镜像中执行。临时容器禁网、脚本只读挂载；结束自动移除，未修改 BA/runner、账号或模型配置，也未调用模型和行情。

- Node v24.20.0 / Python 3.12.14，10,000 行受控数据，JSON 319,010 字节 / JSONL 319,000 字节；每项预热 5 次、计时 30 次，保留全部样本、中位数和 P95。
- 每次测量后校验输出；跨语言输入 SHA-256 和完整筛选结果一致，均为 100 个候选。断言、环境准备及统计不计入计时。
- 代码：[测量说明](../../examples/code-mode/engine-benchmark/README.md)；[原始样本、镜像 ID 与脚本哈希](evidence/transport-breakdown-dev16-20261019.json)。本地 Windows 另通过 10 次采样及跨语言一致性检查、Ruff 与 Node 语法检查。

| 独立成本（中位数 / P95，ms） | Node | Python |
| --- | --- | --- |
| JSON 编码 | 1.853 / 3.003 | 4.883 / 4.982 |
| JSON 解码 | 2.565 / 8.474 | 4.724 / 5.311 |
| JSONL 编码 | 2.421 / 3.163 | 32.270 / 32.836 |
| JSONL 解码 | 3.912 / 4.277 | 18.077 / 19.864 |
| 普通 JSON 字节文件写入 | 0.688 / 1.571 | 0.721 / 1.379 |
| 普通 JSON 字节文件读取 | 0.214 / 0.242 | 0.038 / 0.074 |
| 文件写入并 fsync | 3.490 / 42.193 | 3.711 / 54.877 |
| 纯筛选计算 | 0.092 / 0.113 | 0.378 / 0.389 |

另记录 UTF-8 转换、摘要编码和 JSONL 文件读写。文件测量为**预热页缓存与容器可写层**，不是冷盘或持久卷基准；fsync 不包含父目录同步。JSONL 与 JSON 的编解码算法不同，微基准不含 MCP/Pydantic 校验、网络、沙盒启动或模型等待，不能逐项相加估计端到端耗时，也不能据此宣称文件路径模式更快。此前真实工具 235/237 ms 的总耗时记录与本拆分分别保留，不相互替代。

| 本次三项缺口 | 最新状态 |
| --- | --- |
| 智能体自主诊断、修正与重试 | **未验证**；用户表示可以连接浏览器并登录，尚未取得实际会话证据 |
| 同一真实模型会话运行、停止、流式、刷新与历史 | **未验证**；当前环境未提供可操作的浏览器连接，不用 fixture 补签 |
| 独立 JSON 编解码、文件 I/O 与计算拆分 | **已补齐**；真实沙盒镜像中的隔离微基准，边界如上 |

已准备[真实会话验收清单](real-session-checklist.md)，明确原始错误由工具诊断、修正必须由真实模型产生，以及同会话刷新/取消/历史的证据要求。真实会话两项执行前，整体仍不能标记完整验收通过。下方为本次补充前的复核记录。

## 2026-10-19 复核：核心代码已实现，完整交付仍有待办

通过认证 GitHub CLI 重新读取正文和评论：issue 仍 OPEN，正文最后更新于 `2026-10-16T06:59:12Z`，没有新增评论。公开网页未能读取，以认证接口取得的正文为核对依据。本地 HEAD `291d5f0`；BA 及共享 SDK 相比实现提交 `61a7d87` 无新增改动。dev16 BA/runner 仍运行 `blade-agent:code-mode-61a7d87-dev16`，公开版本 `2610.0.0-dev.61a7d87`。

**本轮没有发现缺失的核心执行入口或上述约定的功能回归；不能把现有隔离测试统称为真实智能体与界面的完整验收，也尚未完成正式合入。** 下方 10 月 16 日的“通过”应按每一行的实际测试边界解读。

| 要求 | 源码与本轮核对 | 判断 |
| --- | --- | --- |
| 官方 TS strict 预检查、行列诊断、错误零嵌套调用 | `runtime/runtime.mjs` 的 `createProgram/getPreEmitDiagnostics`；Node 26 项及 Go codemode 回归 | 已实现，复验通过 |
| 默认执行与显式 force、语法/类型/工具错误分开 | `tools/code_mode.go`、runtime 状态及实际领域 schema 校验；不自动 force、不要求额外审批 | 已实现，复验通过 |
| 禁止静态/动态/嵌套/类型 import，force 不绕过 | 官方 TS AST 遍历，默认/force 用例断言零调用 | 已实现，复验通过 |
| 三域、真实 codeName、输入/输出 schema、缺省 any | `lazytools/typescript.go` 与 `codemode.Declarations` 共用工具定义；已有 schema 保持精确返回类型 | 已实现，复验通过 |
| 普通 lazy 与 Code Mode 的身份、权限和调用入口一致 | `tools/lazy.go:runLazy`、sessionmcp admission/撤销；真实隔离沙盒同时调用普通和程序入口 | 已实现，复验通过 |
| Go 宿主与沙盒 Node/V8、Promise/循环/函数和显式输出 | `codemode/run.go`、`tools/code_mode.go`、受控 10,000 行程序 | 已实现，复验通过 |
| Skill mcp.json、依赖启动、真实 Python、structuredContent | 真实 Skill 示例、Python MCP 与 TS 后续处理；同次 PID 复用，结束/取消清理 | 已实现，复验通过 |
| 原始数据留程序与审计、模型只收摘要/引用 | 本轮 319,010 字节输入，1,298 字节面向模型的执行结果体，七次工具调用；逐调用审计实际读取校验 | 已实现，复验通过；没有实际调用模型 |
| 取消、已完成动作保留、用户/会话隔离 | CPU 与在途 Python 取消、进程清理；`TestStopRunPreservesConfirmedCodeModeAudit`、sessionmcp 隔离/撤销 | 已实现，复验通过 |
| 智能体自主修正并重试 | sandbox test 由测试程序先提交错误代码、再提交正确代码 | 接口可重试已证实；真实智能体自主纠错尚未验证 |
| 流式、历史、停止与共享 SDK 界面 | 共享渲染器和 Go 投影均接通；已有四项浏览器测试显式使用 mock-server、seedSampleSession；runner/JSONL 另有实际持久化测试 | 代码及分层契约已覆盖；同一个真实模型会话的完整页面闭环尚未验证 |
| JSON 与文件引用的性能证据 | 本轮 JSON 入参 319,025 字节 / 235 ms，文件路径入参 42 字节 / 237 ms，结果均 100 项；程序约 6.65 秒 | 尺寸、调用耗时与一致性已记录；没有独立拆分 JSON 编解码和文件 I/O 成本，不据此宣称文件模式加速 |
| 源码参考与执行引擎选型 | design-revision 记录实际阅读的 Codex/pi 提交、差异、Goja/Node 隔离基准与官方 TS 检查成本 | 已有设计和实测，不沿用旧 PR 的完成结论 |
| 正式交付 | 当前为本地独立分支及 dev16 部署；用户此前要求不推送、不提交 PR | 尚未合入；不在本轮擅自创建 PR 或关闭 issue |

本轮重新执行：Windows Node **26/26**、三个 Go 包通过；dev16 四个核心 Go 包全量通过，另定向执行真实 Docker/Python 与 runner 取消历史用例通过。初次 Linux 定向命令未把私有 Node 加入 PATH，部分 runtime 用例跳过，serverapi 的筛选没有匹配测试；随后加入正确 PATH 并完整重跑 codemode/lazytools/sessionmcp/serverapi，不能把初次筛选命令当作这些用例已通过。日志 `/opt/blade-code-mode/recheck-3660-20261019{,-core}.log`，摘要见 [10 月 19 日复核证据](evidence/recheck-dev16-20261019.json)。八个关键源码按 Git LF 归一化后与 dev16 构建目录一致；runtime 源码 checkout 与已部署文件均为 CRLF，字节差异来自换行格式，内容一致。

**仍需补齐**：真实智能体自主纠错的执行证据、一个真实会话贯通运行/停止/流式/刷新历史的证据，以及独立的 JSON 序列化/文件 I/O 耗时拆分。前两项是验收证据不足，不据此声称引擎没有相应能力。正式 PR/合入按用户后续安排执行。Trade Advisor 应用授权、真实行情、通达信 Token 或申万历史覆盖均不属于本 issue 的通用能力验收前置。

本轮只读审查、隔离测试和记录更新，没有修改或重部署 BA/应用业务代码，没有调用模型、行情源或更改生产账号。

## 2026-10-16 隔离实现与验收记录

核对：2026-10-16，GitHub 正文更新时间 `2026-10-16T06:59:12Z`，与用户贴文一致。只验收 BA 通用能力；Trade Advisor、应用授权和真实行情不作为本项前置。旧 PR #3674 关闭未合并，其记录不是本轮完成证据。不推送、不创建 PR、不修改 issue 状态。

## 实现与证据矩阵

| issue 验收场景 | 实现与本轮证据 | 状态与边界 |
| --- | --- | --- |
| 发现与命名空间调用 | `lazytools.Binding/ProgramPath`、`Dispatcher.runLazy`；真实 Docker 通过搜索调用 session、Skill、platform 三域 | 通过；不猜测示例名称 |
| 缺参数、类型、工具名、语法 | 官方 TS strict；Node `runtime.test.mjs` 与 Go codemode 集成 | 通过；错误含行列，前置工具零调用 |
| 修正后重试 | 同一 Dispatcher 先运行错误的市场 → Python 参数链，再运行正确链路 | 通过；无需用户介入 |
| 显式 force | Go `TestForceKeepsRuntimeToolValidation`、Node force/parse 用例 | 通过；不能越过解析、输入 schema、身份或权限 |
| 输出类型贯通 | `TypeScript`、`Declarations`、真实 Python MCP schema；错误跨工具传参先阻断 | 通过；不能静态表达的约束留给真实 schema 校验 |
| 缺失输出 schema | `ReturnType`、`TestMissingOutputSchemaAllowsCrossToolFields` | 通过；`Promise<any>`，有 schema 的工具仍保留明确类型 |
| 批量与模型可见数据 | 10,000 行、319,010 字节；七次真实工具调用，结果体约 1,298 字节 | 通过；完整 JSON 存审计，不自动放入模型结果 |
| TS → Python → TS | `TestCodeModeDockerPython` 真实 Node、Python MCP、平台文件读写 | 通过；100 个候选，JSON/文件两路径结果一致，约 3.63 秒；不是真实行情 |
| Skill 包与环境 | 实际加载 SKILL.md/mcp.json/launch.py/pyproject.toml；测试专用 PID 探针 | 通过；同次程序 PID 相同，结束后连接清理；没有跨次内存复用 |
| 大数据文件传递 | 上述 Python JSON 入参 319,025 字节，对照文件路径入参 42 字节 | 通过；文件始终在该沙盒，不能把字节对照视为端到端加速比例 |
| 工具失败与取消 | Go bridge caught error、CPU 取消、真实 Python 未结束调用取消；PID 在 `/proc` 中消失，调用审计为 interrupted | 通过；停止未确认仍使用 stop_unconfirmed，不宣称已终止 |
| 取消后保留已完成动作 | 内部区分 `Canceled` 与表示状态未确认的 `Interrupted`；`TestStopRunPreservesConfirmedCodeModeAudit` | 通过；真实 runner/Redis/JSONL 路径保存结果，不被“已停止”覆盖；工具执行体为受控结果 |
| 身份与权限 | 普通/程序请求核对同一 session；`sessionmcp/program_test.go` 的用户/会话隔离与撤销测试 | 通过；真实 Python 沙盒结合受控业务服务，不冒称生产账号登录验收 |
| 禁止 import | 官方 TS AST，静态/动态/嵌套/类型导入及模块导出，默认与 force | 通过；Node 26/26，导入场景前置工具零调用 |
| 流式、历史、共享 SDK | Go 投影标签、runner 历史保留、React SDK 标签与折叠；Playwright 桌面/手机/停止/取消审计 | 4/4 通过；协议 fixture，不是生产模型会话 |
| 引擎选型 | [隔离基准源码](../../examples/code-mode/engine-benchmark/README.md)、[dev16 原始结果](evidence/engine-benchmark-dev16.json) | 已实测 Goja/Node 同负载与官方 TS 检查成本；不纳入 Goja 产品依赖 |

## 本轮命令与限制

- Node 运行时：`node --test runtime.test.mjs`，26/26 通过。
- 最新 Go 全量：dev16 `go test -p 2 -timeout 5m ./...` 全部通过，日志 `recheck-3660-go-all.log`；包含本轮取消历史与名称投影修复。沿用 umask 022、移除 DAC_OVERRIDE/DAC_READ_SEARCH 的验证环境。
- 真实沙盒：dev16 `go test -tags acceptance -p 2 ./internal/runner/tools -run '^TestCodeModeDockerPython$' -v -count=1 -timeout 5m`，通过；记录 `/opt/blade-code-mode/recheck-3660-sandbox.log`。后续增加已确认取消的内部字段，须以最后一次复验为最终依据。
- Go 相关五包与沙盒的 race：`go test -race -tags acceptance -p 2 ./internal/runner/tools ./internal/runner/loop ./internal/host/sessionmcp ./internal/host/lazytools ./internal/runner/serverapi -timeout 5m`，通过，日志 `recheck-3660-final-race.log`。使用既有 Linux 文件权限测试可观察的权限环境，无改测试绕过。
- Windows codemode/lazytools/serverapi 通过；sessionmcp 全量因创建符号链接所需权限而失败，不记通过，由 Linux 实测补足。
- 已确认取消历史保留与原普通停止路径，Windows 定向两项通过。Go 历史投影包通过。
- 共享 React SDK 全套 806 通过、21 跳过，构建通过。跳过项没有视为通过。
- 浏览器 `pnpm exec playwright test --config=playwright.local.config.ts tests/code-mode.spec.ts`：4/4 通过，包含取消后流式与刷新历史的原始 JSON、已完成动作和审计引用；测试不再预填中文显示标签。使用本机 Chrome/Playwright，未将当前环境缺失的共享 `chrome` 命令记为可用。

## 部署与结论

本轮源码提交 `61a7d87a26e30ab4b750038ef1f038b6c2875b73`，部署镜像 `blade-agent:code-mode-61a7d87-dev16`；BA 与四个 SDK 的版本为 `2610.0.0-dev.61a7d87`。备份 `/opt/box-deploy/backups/ba-code-mode-61a7d87-20261016T093523Z/`。用户、OAuth、偏好、API key、SDK 授权、持久挂载比对一致；官方迁移、HTTP 健康、runner ready 通过。

七个关键 Go 文件与服务器构建目录哈希一致；容器 BA/runner 二进制与构建产物一致；四个 SDK 公开下载哈希一致，离线独立消费者通过严格声明、JS 及 CSS 解析检查。构建与网页通过，桌面/手机匿名入口正常到达原 OAuth 登录页，无脚本错误和横向溢出。部署后真实 BSS 沙盒命令、文件写读删除及容器移除通过（约 5.14 秒），日志 `deployed-sandbox-smoke-61a7d87.log`；烟测脚本静态 source 标签未更新，其版本身份不作为本轮依据。

**结论：本轮 #3660 的 BA 通用能力实现与约定验收通过，已更新 dev16，待后续正式合入；不创建 PR、不修改 issue 状态。** 没有将旧 PR 的实验算作本轮通过，也没有以 Trade Advisor 授权未完成阻断 BA。

限制仍保留：浏览器业务操作为受控协议，生产匿名入口实测不能当作生产真实模型登录验收；本轮未主动回滚生产，同一 cutover 的前次真实失败恢复见总报告。Trade Advisor 后续能力不属于本项完成结论。
