# 验证证据

> 下文为已关闭且未合并的 PR #3674 历史实验记录，不是本轮新版准出证据。#3660 在 2026-10-16 更新了禁止 import、能力分域和缺省 any 约定。本轮自身的命令、提交、实际沙盒及部署状态统一记录在 [验收报告](../../验收报告.md)，不得沿用此页的测试数量宣称新版完成。

## 检查结果

- `cd ba && go test ./...`：全量通过。
- `cd ba && go vet ./...`：通过。
- 相关 Go 包 `-race` 检查：通过。
- Node 运行时 12 项回归：通过。
- `uvx ruff check docs/examples/code-mode/strategy/python`：通过。
- Blade daemon MCP/stdio 相关测试：通过。

## 本地端到端

2026-10-16，macOS arm64 Docker 上运行隔离的 linux/amd64 沙盒（存在架构模拟开销），镜像 `blade-sandbox:v2610.0.0-beta.49`，Node 24.20.0。测试编译本分支的 Blade daemon，使用生产 Dispatcher、沙盒 stdio 通道与包传输；不改已部署环境。

```bash
npm ci --prefix ba/internal/runner/codemode/runtime --ignore-scripts --bin-links=false
npm test --prefix ba/internal/runner/codemode/runtime
cd ba
go test -tags acceptance ./internal/runner/tools -run TestCodeModeDockerPython -v -count=1 -timeout 5m
```

真实加载 `docs/examples/code-mode/strategy/mcp.json`；包内 launch.py 使用 Python venv/pip 准备依赖，然后运行 MCP SDK 1.30.0 的真实 Python server.py。测试环境使用公开 PyPI 准备依赖；生产不覆盖部署方的 pip 配置，离线包需预装依赖/缓存。首次验证发现镜像没有 uv、全量重装已有依赖很慢，示例因此用 Python 自带 venv 并复用镜像已安装的库。

| 场景 | 已观察结果 |
| --- | --- |
| Skill 绑定/搜索 | attach_skill 返回实际 inputSchema/outputSchema、codeName 与 declaration；后续 lazy search 找到同一工具 |
| 跨工具类型错误 | 将行情的 bars 转成 string[] 传给 Python bars，在执行前报错；市场端调用数为 0 |
| TS → Go → Python → TS | 10,000 条受控样本，行情结构化响应 319,010 字节，Python 返回后由 TS 比较 JSON 与文件计算结果 |
| 直接 JSON 参数 | 319,025 字节，首次 Python 调用约 655 ms（包含进程/库启动） |
| 沙盒 JSONL 文件引用 | 42 字节参数，同一 Python 进程约 31 ms；与 JSON 调用都选出 100 项 |
| 模型输出 | 606 字节，只有 analyzed、selected、fileSelected 与调用审计引用；不自动返回原始数组 |
| 程序耗时 | 整段约 2.44 s（含沙盒运行库准备/检查、首次 Python 启动） |
| 审计 | 每次工具的完整参数、响应、状态、耗时保存于当前业务目录 `.blade/code-mode/<run>/N.json` |
| 资源回收 | 程序完成后 Python session 已释放；程序写出 ready 标记后进入真实 CPU 死循环，再取消，返回 interrupted 并确认关闭进程 |

新增审查回归：导入模块看不到 ba/text/artifact；模块直接写 stdout 伪造工具请求被签名校验拒绝，真实工具调用为 0；tuple 的最小长度/可选位置、额外项和闭合空对象参数都通过真实 TS 检查器验证。

另有本地进程回归：缺必填项、参数类型、工具名称、返回字段、跨工具传参、语法错误均零调用；显式 force 仍不能运行语法错误程序，运行时参数校验仍拒绝错误输入；Promise.all、循环、函数、本地 .mts 模块可用。Go 集成验证 100,000 项原始结果完整保留在审计，模型只有数量摘要；捕获工具失败后可继续程序。sessionmcp 回归覆盖身份、撤权、真实 schema 校验、结构化回复不被 20,000 文本预算截断。

## 执行引擎比较

macOS arm64，本地 Go 1.26，Goja `2cb8274eed06`、Node 22.23.2 / V8；每项 5 次取中位数。100,000 行 `{code,close}`，JSON 2,890,001 字节，执行 JSON.parse、filter/map、JSON.stringify，以及 10,000 次本地宿主回调。VM 初始化不含外层进程启动；wall 包含进程启动及生成样本。这是执行/转换基准，不代表真实网络工具吞吐。

| 指标 | Goja | Node/V8 |
| --- | ---: | ---: |
| VM/context 初始化 | 30 µs | 232 µs |
| JSON 解码 | 83.38 ms | 11.81 ms |
| 筛选计算 | 7.08 ms | 0.76 ms |
| JSON 编码 | 32.61 ms | 3.77 ms |
| 10,000 次本地回调 | 2.70 ms | 3.21 ms |
| 外层进程总耗时 | 169.03 ms | 58.84 ms |

真实 strict 类型检查的进程回归每次约 560–590 ms（含 Node 24 类型声明），需单列，不能把转译或 Goja VM 初始化当作检查成本。Goja 初始化更轻；V8 对代表性批量数据计算/转换更快，且 Node 已在沙盒中。选择 Node/V8 + 独立 TypeScript 检查器，保持 Go 宿主和既有沙盒边界，不引入 CGO/V8 制品。

原始比较脚本及 JSON 在本机 `~/large-artifacts/code-mode-3660-benchmark/`。以上基准不能替代真实行情服务验收。

## 流式、历史与消费链

显式输出、错误、调用状态与审计引用全部进入既有父工具的 JSON 文本结果。runner 的 `run_tools.go`/`child.go` 将该同一内容 append 为持久化工具消息；流式从持久化 append 推送，历史由现有 projection 读取，没有独立的 Code Mode SDK 事件或第二种前端渲染实现。内置 Web、扩展、嵌入式 SDK 继续消费共享工具消息。普通 eager MCP 和父/子 agent 的现有整链测试同步更新为新增 code_mode_run 后的工具集合。

## 范围与验证限制

本次交付 BA 通用能力。Trade Advisor 尚未开发，不是本期验收前置；行情端到端验证使用受控的结构化市场工具。没有将受控样本标为真实行情。

没有实际操作浏览器页面：流式/历史依据共用持久化和投影链、既有回归进行核对；不宣称浏览器视觉验收。PR 不涉及发布或部署。
