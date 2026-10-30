# 运营分析默认设置并发首建

关联 #3399。共享 ops_settings 的缺省行由数据库原子插入拥有：保留先读命中快路径，仅在空表时用既有 dialect_insert 对主键执行 ON CONFLICT DO NOTHING，提交后重新读当前值。不修改 schema，不覆盖其他 worker 或用户已经保存的设置，不新增环境变量，也不依赖进程锁。

Scheduler 的 tick 设置/上一成功批次读取在线程执行；trigger 的同步准备（租约、用户解析、历史读取、会话选择与计数）合并进既有 cancellation-safe worker 调用。取消时等待准备退出再释放未启动的租约，避免新异步等待点泄露租约。实际异步 runner 仍在 event loop 执行。

两独立 store 在 INSERT 前以 Barrier 同步，确保双方都观察到空表后争抢首建；检查同一默认值，已存在自定义设置只 SELECT 不改写。SQLite 定向回归通过，PG 用既有 CI portability suite 验证。另用 SQLAlchemy driver hook 检查 tick 到 trigger、结算的全部 SQL 线程身份，直接捕获 event loop 上的同步 SQL，不依赖耗时猜测。没有新增热路径查询或轮询；设置命中保持一次 SELECT。

不改变自动分析时间、分析内容、通知和队列策略，不改 save_settings 并发写的业务语义。
