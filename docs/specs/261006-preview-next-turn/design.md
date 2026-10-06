# 完成后的下一问沿用 Go 队列等待收尾锁

关联 #3347、#2922、#3301。

preview 模拟 LLM 混合负载中，SDK 已收到完成事件后立即发送下一问，偶发被 Python adapter 拒绝。诊断状态为 `status=completed`、`busy=true`、无维护 run。Go 在持锁写入 `run_end` 后仍会检查自动压缩并收尾，完成事件与释放写锁之间存在真实窗口。SQLite 校准同样复现，用户正常连续对话也会经过此路径。

| 状态 | adapter 行为 |
| --- | --- |
| 业务正在运行 | 保持立即拒绝 |
| 维护 run 存在 | 保持立即拒绝 |
| 写锁忙，业务尚未终结 | 保持立即拒绝，包括等待输入 |
| 手动压缩提交时写锁忙 | 保持立即拒绝 |
| 普通/owner 业务提交写锁忙，业务为 completed / failed / interrupted | 交给既有 Go 队列，等待历史写锁可用后再 admission |

Go 继续验证 `expected_admission_log_seq` 和文件写锁；真实历史变化仍会拒绝旧版本。既有 preclaim 流程使锁忙的请求保持队列待处理，不在 Python event loop 新增轮询、IO 或等待。不新增状态机、配置或客户端重试。

所有普通提交和 owner 提交共用 `RunnerAdapter._submit`；回答后恢复仍保留精确 admission 版本和维护判断。Web、扩展、嵌入式 SDK 和 Python SDK 沿用同一后端提交入口与流式/历史事件。

## 升级与回退

无数据库、日志或公共协议变更。容器重启的恢复和插件进程交替沿用已有机制，在途业务仍由 Go 队列与日志拥有。回退到旧镜像只恢复旧拒绝判断，不改变数据。

## 验证与范围

修改现有 admission 回归矩阵：真实运行、初始状态持锁、等待输入持锁及维护拒绝；三种终态持锁允许普通/owner 提交且传递原 admission 版本。Linux Cython 原生扩展的 preview 校准和连续三轮负载结果补入 PR。

本 PR 不改变自动压缩、执行并发、SDK 超时、worker 路由或部署切换。终态之后若有真正的可见历史变化，Go 仍按已有版本检查拒绝；该场景不承诺自动重试。
