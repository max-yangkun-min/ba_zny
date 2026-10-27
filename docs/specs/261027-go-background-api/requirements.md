# 后台任务查询与停止统一 Go

关联 #4000、#2201，第四个独立PR。前置 #3998 提供只读BSS查询与固定placement的接线；本期不新增任务调度。

1. 列表、详情/日志、停止和Python任务清理使用同一Go实现。查询包括已通知和无Go索引但有合法控制文件的当前任务，不消费notified。
2. 公开starting/running/cancelling和终态保持现有语义。真result优先；UNKNOWN探测不能当作进程消失。停止只在确认退出或真结果到达后ok=true。
3. 进程身份必须匹配task_id和run_nonce，保留stop_request、TERM/KILL与确认窗口，不因控制信号成功就报告任务已停止。只读查询与停止旧任务不创建或唤醒沙盒。
4. 日志tail0、UTF8替换、CRLF、有界尾读和公开字段保持；不暴露内部app_resources、凭据或跨会话目录。
5. Web、扩展、嵌入SDK、lazy API及Python任务板清理消费统一能力；不改公开协议、UI停止入口、数据库结构、部署或环境变量。
