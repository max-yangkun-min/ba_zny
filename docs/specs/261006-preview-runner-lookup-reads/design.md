# 凭据与工具环境的请求内会话读取

#3370 从 #2922 的高并发诊断中拆出。真实 Engine 的两个查询各读取同一 SessionIndex 3 次；已有 `runner_read_scope` 可把它们各降到 1 次。

| 入口 | 调用链 | 修改 |
|---|---|---|
| credential | 所有权、输入、模式配置 | 包住已有 `to_thread(read)` |
| tool-env | 所有权、用户、会话环境 | 包住已有 `to_thread(read)` |
| run-spec / context-atoms / child-spec / system-sections | 已有请求内读取作用域 | 保持现状 |
| platform-tool / workspace 写入 | 含业务写入 | 保持现状 |
| hook-configs | 资源目录准备与发现 | 保持现状 |

作用域只在一个请求内保存已关闭事务的会话元数据。API Key/PAT、用户环境桶仍即时读取；下一次请求重新读取，继续先校验会话所属用户。复用的是现有 ContextVar 通道，线程任务继承请求上下文，取消时沿用既有 to_thread 行为，不增加线程池或状态。

验证使用真实 SessionIndex 计数，检查下一请求环境与凭据更新、跨用户拒绝；再跑相关路由测试和 Linux 原生扩展 preview 前后比较。300 并发达标由 #2922 独立验收。

升级没有数据库/协议/插件配置变化。Plugin Host 重启和插件恢复保持现有行为；正在进行的请求保持现有 runner 的中断与恢复机制。这项只减少 Python 数据库读取；滚动升级不中断服务由 #3344 跟踪。不增加环境变量、版本校验或历史数据兼容分支。
