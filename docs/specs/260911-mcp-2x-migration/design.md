# MCP SDK 2.x 基线与 1.x 兼容通道

## 背景

沙盒镜像的 `mcp` 基线在 #2324 升到 2.x，随后 #2580 又退回 1.30.0（内置插件当时用 `mcp.server.fastmcp`），#2598 把内置插件改成 2.x 的 `MCPServer` —— 三条 PR 合完之后仓库自相矛盾：`requirements-ai.txt` 钉 1.30.0，两个内置插件却只认 2.x，下一次镜像重建就会把插件打坏（症状同 #2584，方向相反）。

同时场地里存在大量按 1.x 写的历史代码，且**不能要求作者改**：

- skill 自带的 MCP server 脚本（`tools/mcp_server_stdio_math.py` 等），由智能体在沙盒里用系统 python 直接跑；
- 客户自研的插件包与脚本（我们看不到，也无法穷举其 API 用法）；
- 我们自己发出去的示例与演示技能。

仓库内实测：全 code-space 源码里 `mcp.server.fastmcp`（1.x）59 处、`mcp.server.mcpserver`（2.x）0 处；LangChain 的 `tools.py` 技能（116 个）与 `mcp2cli` 调用不 import `mcp`，不受 SDK 版本影响。

## 决策

1. **基线回到 2.x**：镜像 `mcp==2.1.1`（正式镜像上实跑验证过的版本；2.2.0 有默认行为变化，另开一轮），`core` / `host` 声明 `mcp>=2.1.1,<2.2`，`uv.lock` 解析到 2.1.1——host 进程与沙盒镜像同版，避免又造出一处「基线打架」。
2. **删除 `langchain-mcp-adapters`**：host 侧 MCP 注入链路在 skill-cli 重构中已删除，仓库里无人 import；上游（含最新 0.3.2）仍锁 `mcp<2.0.0`，与基线冲突。
3. **1.x 兼容通道**：镜像装一份**真 1.x SDK** 到 `/opt/blade/pysdk/mcp1`（`pip install --no-deps --target`，`mcp==1.30.0`）。目录**不在默认 `sys.path`** 上，只有显式带 `PYTHONPATH` 的执行环境才看得到。选真 SDK 而不是在 2.x 上复刻 1.x API：1.x 已冻结而 2.x 仍在演进，复刻层会持续漂移，且同名不同语义的失败是静默的。
4. **插件 stdio server 自动选代**（`mcp.json` → 我们的 wrapper）：
   - 先静态嗅探**该 server 自己声明的包根入口 `.py`** 的 import 签名（`mcp.server.fastmcp`→1、`mcp.server.mcpserver`→2）：只读文本、不执行插件代码、每个文件最多 64 KiB、路径 confine 回包内且拒符号链接（复用 `read_manifest_bytes`）。入口不在包根（node 命令、`python3 -m pkg`、`src/server.py`…）或读不到时不猜；
   - 嗅探未命中按 2.x 基线跑；
   - 发现或调用阶段识别到另一代的缺失符号时，wrapper 返回 `errorCode=mcp_sdk_mismatch` + `sdkGeneration`，Host 换到需要的代重试一次，并把结论持久化到 server state（`sdk_generation`），后续调用不再探测。两次都不通则保留错误。识别顺序：先按**带引号的精确符号**（`No module named 'mcp.server.fastmcp'` / `'mcp.server.mcpserver'`、`cannot import name 'MCPServer'|'Client'|'FastMCP'|'streamablehttp_client'`）判方向——2.x 的弃用桩在报 `mcp.server.fastmcp` 缺失的同时会提到 `mcp.server.mcpserver`（建议的替代写法），只按裸子串匹配会判反；剩下的 1.x 专有符号（`McpError`、`mcp.shared.progress` 之类）列不完，所以兜底规则是「失败指向 **mcp 包自身** 的 import 就换另一代试一次」（单次有界，猜错只多一次注定失败的启动）。工具体里的 import 失败在 2.x 下只回 `Error executing tool <name>`，签名留在 server stderr，所以 stdout 与 stderr 两侧都参与识别（stderr 只用于匹配，不回传）。
5. **智能体直接跑的脚本**：靠同一组报错签名识别。`mcp2cli` 内置技能和沙盒 `AGENTS.md` 给出命令：`PYTHONPATH=/opt/blade/pysdk/mcp1 python3 <server.py>`，并且**不要改作者代码**。

## 契约

- `mcp_sdk_mismatch` 错误载荷：`{"isError": true, "errorCode": "mcp_sdk_mismatch", "sdkGeneration": "1"|"2", "content": [...]}`；`sdkGeneration` 是**server 需要的**代次，不是当前代次。
- `PYTHONPATH` 组合顺序：`<channel>` → 插件声明的 `PYTHONPATH` → 继承值。channel 必须最前，才能盖住系统 2.x；插件声明的 env 不能覆盖它。
- 通道目录缺失时报「当前运行环境缺少 MCP 1.x 兼容层，请更新运行环境」，不静默退化。
- stderr 原文（可能含下游协议数据）不回传，只回传固定文案。
- state 的 `sdk_generation` 缺省 `"2"`；一旦写入即固定，不再嗅探。
- 换代信号来自插件自己的输出（不可信）：因此只允许**一次**有界重试，state 覆盖写入、不累积、不递归；重建入口脚本失败时先不落盘，下一次调用仍可重试。两次都不通则把错误原样返回。

## 非目标

- 不改客户 / 作者的代码，也不在 2.x 上复刻 1.x API。
- 不改官方 `mcp.json` schema（`additionalProperties: false`），不需要作者声明。
- 不覆盖非 Python 启动命令、`uv run` 这类自建环境（会自行解析一份 mcp）。这类情况如实报错。
- **技能自带的 `mcp.json` stdio server 不做自动选代**：它的命令在 `blade hub skill use` 时被烘进 mcp2cli 别名，自动选代要连带改 CLI 与别名刷新语义，另开 issue 跟踪。智能体可以按 `mcp2cli` 技能里的写法用 `--env PYTHONPATH=/opt/blade/pysdk/mcp1` 手工跑，不改作者代码。
- 不动 daemon runtime（插件 MCP 仍然只允许 session sandbox）。
- 不升级到 2.2.0，不动 `/opt/blade/pysdk/mcp1` 的版本策略（1.x 已是维护态，只在必要时跟随安全修复）。

## 验证

- 命令层单测（`tests/test_plugin_mcp_command.py`，标记 `process`）：不进默认分片集合，按用户要求**不新增 CI 步骤**，由 `local_check.sh` 与手动 `--run-process` 运行；覆盖 1.x 通道注入与顺序、缺通道报错、两个方向的签名识别（含真实的 2.x 桩文本与工具体内失败留在 stderr 的情况）、工具调用形态同样识别、2.x 基线不注入 `PYTHONPATH`、远程 HTTP 不参与改写。
- 运行时单测（`tests/test_plugin_mcp_runtime.py`，随默认分片跑）：嗅探三种签名与符号链接/超限/嵌套入口边界、发现阶段错配换代重试（断言两次发现实际生效的代次是 2→1）、重试只一次、重建失败就地回滚、已存代次不再嗅探且插件换代后能自愈、多 server 插件互不影响、HTTP 不重试、调用路径换代一次并固定。
- 端到端（本机真二进制）：真 1.x `FastMCP` server 经 `mcp2cli 3.7.0+blade.2` 在 2.x 解释器 + 仅子进程 `PYTHONPATH` 下 `--list` 与工具调用通过；2.x 基线跑同一个 server 时返回 `mcp_sdk_mismatch` + `sdkGeneration=1`。
- `tests/test_legacy_skill_mcp_adapter.py` 已从 1.x 客户端 API 迁到 2.x（`Client`），全链路在 mcp 2.1.1 下通过。
- 镜像重建与正式沙盒实跑属于部署侧验证，不在本 PR 内。
