# 聊天准备应用运行信息时复用会话读取

#3374 来自 #2922 原生调用来源采样与真实Engine查询计数。chat:send同步读取get_app_cli_runtime，即使没有配置，也两次计算_session_paths并打开状态目录；单次18次会话查询，已有runner_read_scope下1次。

get_app_cli_runtime是只读函数，用现有runner_read_scope作为ContextDecorator，每次调用创建独立作用域，返回后丢弃。它只复用会话元数据，不缓存应用manifest、generation或环境结果。chat:send在已有app_cli_state_lock内用to_thread执行，锁后无await的聊天登记顺序保持原样。取消只结束等待，线程内是只读工作。

| 入口/消费者 | 行为 |
|---|---|
| 内置Web/扩展/嵌入SDK的chat:send | 共同服务端入口，在线程里读取 |
| 同步应用状态读取与测试 | 接口和返回值保留，每次独立读取 |
| 写context/CLI安装/后台恢复和注册 | 保持现状，不纳入读取作用域 |
| 历史/流式内容 | 生成消息和事件的规则不变 |

真实SessionIndex计数验证每次调用1次SELECT，下次调用仍查库；已有应用状态与路径安全测试、聊天上下文接线测试同时验证读取在线程。Linux原生模块做preview混合300前后对比，整体容量由#2922独立验收。

升级没有数据库/协议/配置变化，Plugin Host恢复、插件升级与在途调用保持现有生命周期；回退只替换镜像。暂不移动后台引用缓存和写操作，不增加状态/线程池/环境变量；滚动升级502由#3344跟踪。
