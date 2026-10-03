# S1 线性回溯的历史与文件快照边界

Go maintenance 持有同一个 history writer 完成 prepare、历史提交和文件快照整理。Python prepare 只解析目标、收集将移除的快照键，并按既有模式恢复工作文件；线性回溯此时不删除任何 manifest/blob，也不覆盖目标 manifest。

`TruncateTo` 成功后，Go 通过既有 SessionMaintenance 调用 `checkpoint-finalize`，传回 prepare 的清理参数。需要重新拍摄目标时，先使用 FileSnapshotStore 既有临时文件与原子 replace 保存目标，再 prune 后续快照。truncate 失败不调用 finalize；resnapshot 失败不执行 prune，旧目标及后续快照仍可恢复。临时摄取的新 blob 可以留待既有垃圾回收，不为清理它们冒险删除旧快照。

finalize 不写 history、不获取第二个 writer；DB gate、历史读取、路径解析和快照 IO 均离开 Python event loop，变更 IO 使用既有取消安全 helper。Context reset 放在 finally，不能被快照或 prune 的异常跳过。

两次 maintenance 回调复用 `context.WithoutCancel`；客户端断线或取消不会让 Go 提前释放 writer。实际 public HTTP 断线和 Engine facade 取消回归在已提交历史后阻塞 prune，确认锁仍忙，直到 Python worker 完成整理才释放。没有额外后台清理队列。

历史已提交后的清理失败不会返回可误解为整次回溯失败的普通 500。响应仍为 200，保留真实 branch_tip，并附 `history_committed=true`、`file_checkpoint_cleanup_failed=true` 和安全 warning。SDK checkout/rewind 透传这些结果，内置 UI 先刷新已提交历史，再显示 warning。此结果不承诺自动重试或回滚；不新增清理队列，也不在下次 run 重新拍摄旧 tip。`mode=code` 不改历史，保持原文件恢复行为，不添加“历史已回溯”标记。

验证包含真实 public checkout → Go writer → Python 回调：在 writer 的临时文件位置放置非空目录，触发真实 truncate IO 失败，history、目标及后续快照保持原样；成功后才重拍与清理。对 manifest 原子 replace 和 prune 注入失败，验证公开已提交结果、Context reset、旧快照恢复及同一 writer 锁。另有实际 handler 的 append/truncate 顺序与锁 inode 回归、SDK JSON 透传以及 UI 延迟刷新后 warning 测试。
