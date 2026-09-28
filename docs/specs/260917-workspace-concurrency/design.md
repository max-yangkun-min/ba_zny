# 共享目录允许并行执行

关联：#2827。用户明确接受多个智能体修改重叠文件的风险，范围包含 sandbox 和 daemon。

## 问题与决定

同项目的普通会话共用项目目录。原 ChatOrchestrator 在发送 chat:start 后，持有按 runtime + 实际目录索引的 asyncio.Lock 执行整个 agent loop；其他会话只能等待，前端却已显示运行中。看板共享目录任务还有额外的项目级整轮锁。

移除这两处整轮锁：不同会话可以同时进入 agent loop，不因同目录而排队。保留同会话自身的运行约束、身份隔离和任务生命周期。看板仍优先使用独立 Git worktree；退化为共享目录时也允许并行，交接提示不再称为串行。沿用 execution_json.serial_reason 字段存储共享目录选择原因，不修改存储格式。

## 代码与覆盖

- ChatOrchestrator.chat 在第一次 await 前登记会话任务，异步 pre_chat_hook 移到该任务内；同一会话准备期间仍拒绝重复运行，并支持停止和失败后重试。运行时直接进入 _call_agent_loop，删除租约注入和目录切换时的移动租约，保留 runtime rebind。
- 看板 _start_run_background 删除项目级执行锁；共享目录任务结束时仍按 session 清理后台进程。
- REST、Socket.IO 和后台任务最终共用 chat 路径，无需改变 SDK、事件或历史协议。流式和历史消息继续使用既有持久化链路。
- 初始化、复制和 Git 操作内部的短时锁保留；它们不再与整轮 agent loop 互斥。没有新同步 IO、锁、轮询或串行等待加入 Python 热路径。

## 验证与非目标

通过事件同步的回归用例，验证同一目录两个会话在第一个结束前均进入 loop（sandbox/daemon），取消一个不影响另一个。更新看板原串行回归为并行断言，并验证各自后台进程仍清理。运行现有 orchestrator、工作区切换及看板生命周期测试。

不实现文件合并、冲突检测、运行排队或跨进程锁，不取消独立 worktree 策略，不修改部署或线上会话。并发修改相同文件可能覆盖彼此内容，这是本次已接受的产品边界。

验证记录：相关五个测试文件共 130 passed、2 failed（本机 macOS）。两项失败均为原有目录复制测试使用 GNU find 的 -printf；干净 origin/main c2b623df2 在相同环境重现相同错误。新增并行与取消用例全部通过，Ruff 与 diff whitespace 检查通过。Linux CI 结果见 PR。

Review 回归：补充异步准备阶段同会话重复请求拒绝、准备取消/失败后释放运行占用并可重试。相关 orchestrator 与看板测试 51 passed。第一轮 Linux CI 所有检查通过。
