# 会话前缀复用

模型会对重复的请求前缀使用 KV 缓存。规划切换到执行时，系统提示词和工具表曾一起变化。常规多轮也反复投影消息、重算预算，并从 Python 拉取同一套定义。本期把变化留在追加式 Context，把可复用的定义和计算放回各自的所有者。

## 实现

1. **同轮模型步进。** 根循环和子循环各自一次规范化工具 schema，复用工具 token 估算。常规模型请求只做一次消息投影和预算计算。持久压缩续跑显式重建消息，模型切换只在消息投影选项变化时重建。仅在模型本地裁剪确实替换了消息时保存投影，复用前检查原始消息前缀。 [模型调用](../../../ba/internal/runner/loop/live_model.go) · [预算与裁剪](../../../ba/internal/runner/compaction/budget.go)
2. **规划与执行。** 普通主会话共用 system 和工具 schema，通过 `session:mode` 追加模式说明。规划期保留只读工具、`ReadSkill`、原生提问和草案编辑，Go 分派继续拒绝写入和执行类调用。计划审批仍核验草案版本和分支 tip。隐藏进度工具的会话保留现有策略。 [模式 Context](../../../ba/internal/runner/loop/plan.go) · [工具门禁](../../../ba/internal/runner/plan/tools.go)
3. **准备与 Context。** `section=context` 只刷新 Context 输入，沿用该次运行冻结的 system。技能、端口和指令文件按需读取。Go 复用 Python 已读取的能力快照，并行读取委派清单。新的运行快照只写有消费者的冻结字段，历史读取仍识别已有的 `tool_specs` 引用。 [Python prepare](../../../server/src/blade_agent/server/routes/internal_runner.py) · [Context 加载](../../../host/src/blade_agent/host/orchestrator/runtime_services.py)
4. **跨轮工具与提示词。** Python 按当前输入生成 ETag，匹配时省略 system 和工具定义。相同代码版本的 worker 对实际加载的提示词与工具模块文件内容计算同一指纹，支持源码和编译扩展。工具注册表按 revision 缓存 schema 的内容摘要，进入 ETag 的是摘要值。Go 有界缓存以用户和会话隔离，核对配置版本和 MCP 来源、目录、凭据文件身份。目录刷新或凭据轮换可以独立于配置版本发生。历史冻结文件只在同进程曾校验且文件身份一致时跳过重复内容校验，恢复与导入继续验证摘要。 [Go 缓存](../../../ba/internal/runner/serverapi/prefix_cache.go) · [Schema 摘要](../../../host/src/blade_agent/host/tool_host/registry.py) · [历史冻结](../../../ba/internal/host/sessions/run_spec_fields.go)

跨轮缓存只作用于普通主会话的准备过程。headless、演示回放、暂停恢复及子运行继续从各自的输入和冻结快照准备。实时与历史继续消费原有消息、Context 和审批记录，公开 SDK 请求及事件格式沿用既有契约。

## 交付边界

本期不引入配置项、数据库迁移、跨进程失效协议或新状态机。供应商 KV 缓存策略、PA 产品流程、公开 SDK 协议和发版部署由各自链路负责。

## box A/B 记录

基线为 `dfcf684aa5`，候选为 `7df9e62145`。Linux amd64 上通过 bind mount 切换 Python 源码和 Go 二进制，沿用镜像、测试数据库、账号、`z-ai/glm-5` 以及两个 Uvicorn worker。每版一个新会话顺序发六轮，取第 2 至第 6 轮为热轮。模型首 delta 从发出模型请求算起。

| 指标 | 基线 | 候选 |
|---|---:|---:|
| 热轮 `prepare_spec` 均值 | 362 ms | 344 ms |
| 热轮模型首 delta 中位数 | 4,003 ms | 2,401 ms |
| 五个热轮的 `session-tools` 请求数 | 5 | 0 |
| 规划获批后的首请求 `cached_tokens` | 8,832 / 12,823（68.9%） | 12,352 / 13,299（92.9%） |
| 四步工具链总时长 | 19.8 s | 30.2 s |

候选版普通热轮 ETag 命中 5/5，直接 prepare 探针在重启前后各命中 20/20。runner 重启后首轮重新组装，次轮复用。候选版规划末次请求与审批后首次请求的 system、tools、前 7 条消息逐字节相同。模型实际尝试的 Bash 被 Go 拦截。Write 在 box 平台入口被拒绝，Go 根循环的拦截有定向回归覆盖。

两版连续 Write、Read、Bash 均成功。该次工具链耗时差主要出在供应商调用，样本不足以估算同轮优化的独立收益。候选版另验证了配置更新、MCP 目录刷新、暂停恢复和压缩后续聊。旧 Context 逐条重注入由本地 Go 回归覆盖，box 未单独采集。原生 Windows 与完整 PA 端到端未单独验证。测试后恢复原容器和挂载，清理 9 个测试会话。
