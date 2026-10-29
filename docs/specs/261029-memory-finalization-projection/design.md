# 记忆收尾复用冻结历史投影

关联：[#4102](https://github.com/blade-hq/blade-agent/issues/4102)，预算机制继续由 [#2885](https://github.com/blade-hq/blade-agent/issues/2885) 跟踪。

## 问题与选择

2026-10-29 preview-app 上，会话 `2026-1019-0949-fl5p7iaf` 的记忆 finalization 每约 5 秒失败一次。冻结历史已有 3 次压缩，但记忆路径直接扫描原始 entries，重新展开了被摘要覆盖的历史和归档工具结果；上游拒绝超出上下文窗口的请求，Python 异常导致内部接口 500。上游 `exceeds the context limit` 文案未被既有上下文超限识别覆盖。

复用 `ContextBuilder.build_llm_context_entries()` 处理冻结 entries，再保留记忆路径原有的展示正文选择和图片剥离。选择 entries 投影而非完整消息转换，是为了保留用户 `_display_content` 语义。压缩、归档和 root/child 边界遵循已有投影，不再单独维护一套过滤规则。显式记忆请求仍仅扫描当前 run 的原始 entries，不因投影改变触发判断。

投影在既有 `asyncio.to_thread` 内完成，避免大历史扫描增加 event loop 阻塞。不读最新会话历史，不修改冻结源、原始历史、协议或数据库结构；摘要是已有历史语义，不是新增的截断策略。两个记忆实现（manager 与 extractor）共用同一份投影。上游错误文案在共享归一化函数内识别，普通 400 保持原行为。

本次不实现通用窗口预算、无压缩历史分块、多轮记忆工具预算或新重试状态。这些仍属于 #2885，不能将此修复视为该 issue 已完成。

## 现场热修复与验证

原始 pending 行以 0600 权限保存在 218 宿主机 `/opt/box-deploy/workspace/.ops-backups/finalization-20261029T072530Z/pending-tasks.json`，SHA-256：`f98c0b1b6ea087bf8d06b2a14ae4b14f7382a49efb2cc491838ec0be52d4e791`。先隔离失败任务，再用同一投影生成的 entries 重新入队；原始记录可从备份恢复。此操作只针对这一后台记忆任务，不改会话历史和已有记忆。

现场原始消息约 415 万字符；投影后记忆消息约 39 万字符。离线回归覆盖压缩、归档、子循环隔离、展示正文、输入不变和投影线程边界，两个记忆实现均验证；错误测试覆盖标准 context length 和现场 context limit 文案，以及普通 400 不误分类。

现场重新入队任务已正常完成，07:25:40–07:28:17 UTC 无新的 finalize 失败，待处理行已移除，`/api/health` 200。对原始 2,311 条 entries 的 5 次投影耗时为 5.36 / 4.99 / 4.49 / 4.35 / 4.82 ms，中位数 4.82 ms；代码在线程内完成该工作，离线测试显式断言线程边界。

验证命令：`uv run pytest -q -n 0 --timeout=30 tests/test_runner_finalization.py tests/test_llm_client_context_overflow.py`（37 passed）；受影响 Python 文件 `uv run ruff check` 通过。
