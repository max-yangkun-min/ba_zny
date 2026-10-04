# R01：退出退役 Python 根循环残留

关联：BIG #3240；实现任务 #3241。方案来源为父任务选定的 R01（D01、D23）。

## 不变量与范围

Root 的 Context 写入决策由 Go runner 拥有：Python contributor/query 提供原子，Go projector 根据当前可见历史去重，并在持锁 JSONL 上先追加 Context，再追加用户正文。Python child projector、历史读取、脱敏以及 contributor 单测仍是有效能力；本项不将它们判为死代码。

删除仅限没有生产消费者的 `chat_hooks.py`、`chat_retry.py`、`open_step.py`，及 Engine 无读者的 `_projection_builder_factory`、`_pending_user_message_drainer`、`_build_pending_user_message_drainer`。不新增兼容循环，不恢复已经删除的压缩符号。保留 public `ManualCompactionConflictError`、REST 历史 `ProjectionBuilder`、独立后台任务 drainer、Go 写入锁、业务终态与会话状态。

## 消费者核查

对全仓代码、测试、字符串引用/动态注册及构建脚本进行 `rg` 检索：

- `chat_hooks` 仅被 `chat_retry` 导入；二者均没有生产/测试入口，且依赖已经退役的压缩符号
- `open_step` 只有测试调用：`test_context_projection`、`test_context_injection_policy`、`test_context_load_run`、`test_agent_instructions_context`、根目录 `test_plugin_mcp_prompt_projection`
- factory 只有 Engine 构造赋值；pending drainer 槽位只被其自身 builder 读取，而 builder 本身没有调用者；没有外部赋值或动态注册
- `ProjectionBuilder` 仍由 server REST messages/turn-index 与历史/脱敏测试使用；本项仅移除 Engine 的未消费 import/factory
- `ManualCompactionConflictError` 仍由 Engine manual compaction、REST 与 Socket.IO 使用；保持原样

## 测试责任收口

不再把 Python `open_step` 描述成真实 root 运行链路。真实执行验收复用 `tests/_helpers/replay.py`：认证的 Python internal Context query、真实 Go runner/projector/持锁 writer、真实 JSONL、model request 与 Socket catch-up 投影。

新增 `host/tests/test_retired_runtime_context.py`：

1. refresh/once × 未变/失败/压缩后失败/更新/明确移除/恢复，核查没有重复写入，Unavailable 保留旧值，压缩后重建相同完整值/revision，顺序在用户正文之前
2. 真实 MCP render 输入包含 config/auth/URL 密钥，核查 model messages 与 durable JSONL 均无秘密
3. 多 Context 乱序注册，核查 Go 决策排序、全部 parent chain、model 顺序与 Socket `turn:snapshot` 使用同一 durable ID/content，投影无内部 full_content

Python contributor 单测直接验证 assemble 的 Present/Absent/Unavailable 输出；child/historical projector 单测直接调用现存 projector/history helper。它们没有伪造根循环，也不应被当作 root Go 验收。

## 兼容、安全与性能

没有 wire/API/数据库/文件数据迁移，没有删除旧会话，没有改 root/child production projector 分支。删除无读者装配减少构造工作；Python 热路径没有新增同步 IO、CPU、网络等待或串行查询。新增测试的 query/writer 路径沿用现有 fixture，不增加生产调用数。

非目标：退出 Python REST 历史、统一 root/child 投影、重写 retry/compaction、全仓 deadcode、改 CI/root 文档、推送或发布。
