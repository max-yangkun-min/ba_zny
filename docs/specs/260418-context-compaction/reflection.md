# 反思

## 1. 代码质量
整体可读性合格，`compaction/` 拆分也基本克制。确认修了 3 个真实问题：归档文件名同名碰撞会覆盖（`e36ba5e`），`compaction_state.json` 直接覆写不够稳（`916465c`），压缩后仍沿用失效 `_usage` 基线会高估上下文（`e57b196`）。

## 2. 架构合理性
`Compactor`、`Archiver`、`Summarizer`、`token_budget` 的边界基本清楚；`ChatOrchestrator` 通过 `chat_compaction.py` 接入，也守住了 D-01。没有发现必须再拆/再并的地方。剩余风险是“compaction 期间 branch/mode 被别处改写”仍依赖更上层的 session 变更串行化，这不是本 PR 内能局部补干净的点。

## 3. Scope reduction
D-01~D-16 总体没有明显超 scope。最值得收敛的是 D-15：当基线 assistant 已被 compaction 折叠后，不该继续拿旧 `prompt_tokens` 做增量估算，直接回退到可见上下文粗估更简单也更贴近决策目标，所以做了 `e57b196`。

## 4. 潜在 bug
已修两类边界：同 `tool_name` + 同 rand6 的归档碰撞（`e36ba5e`），以及状态文件非原子写（`916465c`）。审计里提到的 forced retry 注入丢失此前已修。未在本轮继续改的是：planning 进入/退出若与 compaction 真并发，仍需要 session 级串行语义兜底；“删除会话误删共享归档”当前是 session 级删除的既有语义，不是 branch 级误删。

## 5. 测试质量
当前测试已经覆盖事务回滚、forced retry、rewind、projection 一致性，方向是对的；但更偏实现断言，较少直接模拟“压缩后继续多轮对话”的长链路。此次补的测试都针对真实场景缺口，而不是只验证重构写法。

## 6. 整体评价
这次实现已经达到可合并水平，核心决策成立，模块边界也比旧方案干净。剩余主要风险不是“功能没做完”，而是并发语义还缺一层全局契约；那更适合后续单独治理，不建议在本 PR 继续扩 scope。
