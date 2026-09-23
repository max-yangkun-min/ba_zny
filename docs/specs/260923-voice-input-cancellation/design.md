# 语音输入启动阶段的取消归属

关联 #516。`useVoiceInput` 的启动流程跨 `getUserMedia`、worklet 加载和 `asr:ready` 等待。组件卸载与用户点击停止都应取消当前这一次启动，不能只观察组件是否卸载。

每次 `start()` 创建独立 `AbortController`，存放在 `startAbortRef`。`stop()` 和组件 cleanup 都 abort 当前启动。每个 await 后检查该 signal；等待 `asr:ready` 时监听 abort 并立即退出。取消后释放已经获取的 MediaStream、AudioContext 与节点；仅当 `asr:start` 已发出时给后端补发一次 `asr:stop`。取消不报告为识别错误。`finally` 只清理属于本次启动的 ref，不覆盖后续启动。已进入 recording 的会话仍走原有 flush/closed 停止路径。

服务端在 `bridge.start()` 挂起期间记录每个 sid 的 request_id。`asr:stop` 或断线清除此登记；启动返回后只有登记仍指向本次请求才发布 bridge 与 `asr:ready`，否则立即停止这个迟到的 bridge。新启动覆盖旧登记，旧启动也会自行停止，避免晚到的 bridge 覆盖新会话。输入区在 `starting` 状态显示加载与停止入口，点击会走同一个 `stop()`。

验证启动中卸载与等待 ready 时点击停止两种时序，检查 track、AudioContext、节点和后端停止信号；服务端测试 stop 先于 bridge 注册的时序。运行 Web 类型检查与定向测试。没有新增环境变量或协议字段。
