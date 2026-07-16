# 实施计划

全部完成。

- [x] 1. Go CLI `blade daemon connect` 命令 + WebSocket 连接 + 自动重连
- [x] 2. 机器指纹生成（hostname + OS 用户名 + MAC 地址 hash）
- [x] 3. daemon 端命令执行 + 文件操作 + 路径安全检查
- [x] 4. daemon 端 `init_session` RPC（创建工作目录，返回真实路径）
- [x] 5. daemon 端 RPC 日志（方法名 + 参数摘要 + 耗时）
- [x] 6. 上报 os/arch 到 server
- [x] 7. 多平台编译 `make build-daemon`（6 个平台）
- [x] 8. server 纯 WebSocket `/ws/daemon` 端点
- [x] 9. `DaemonSandboxProvider`（passthrough_paths 路径透传）
- [x] 10. 工厂方法集成（`_try_create_daemon_provider`）
- [x] 11. 前端设置页「运行时」标签
- [x] 12. 前端按系统区分的下载 + 启动说明
