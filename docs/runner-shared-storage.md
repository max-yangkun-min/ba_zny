# Runner 与 BSS 的共享目录约定

Go runner 不需要 Docker socket。它需要与 BA 使用同一份用户目录：后台命令的
`cmd.sh`、预算监控脚本和运行结果通过这份目录与 BSS 沙盒交换。

假设 BA 的用户文件位于宿主机 `/opt/box/files`，runner 必须挂载同一来源、同一路径：

```yaml
services:
  runner:
    volumes:
      - type: bind
        source: /opt/box/files
        target: /opt/box/files
        bind:
          create_host_path: false
```

这是现有 runner Compose 的补充片段，不包含镜像、Redis、服务凭据和工作区等其他配置。
路径应与实际 BA 配置一致。只挂载 `/app/workspace` 无法替代用户目录；缺少挂载时，
runner 可能在自己的容器层创建一个同名目录，`BgBash` 写入的控制文件不会出现在用户沙盒里。

BSS 在另一台机器时，共享目录仍需满足 BA/OS 与 BSS 读取同一份数据的约定；当前部署
由 BSS 宿主机通过 NFS 挂载用户目录。不能给 runner 和 BSS 分别创建同名空目录。

交付验收必须实际执行一次 `BgBash`，确认任务在后台列表可见、日志可读、HTTP 服务可访问、
任务可以停止。查询、日志和停止统一由 Go 读取同一份 `HOME/.blade/runtime/{session}/bg_logs`
控制文件；Python runtime 的销毁、任务板清理和日志预算停止也走这个服务。停止通过
BSS 只读查询固定已有容器，容器不在线时保留停止请求并返回未确认，不会唤醒沙盒。
仅测试同步 Bash、文件读写和 `file-daemon` 不足以覆盖后台任务链路。

2026-10-23 的实机验收在缺失挂载时复现了后台任务启动失败。现在启动前区分控制文件
不可见、包装脚本不可执行、缺少 `setsid/bash`，避免只返回无法定位的通用错误。

## 跨架构节点

BA 镜像包含 Linux amd64 和 arm64 的 Blade CLI、browserd。BSS 的
`ReconcileBladeCLI` 返回 `runtime_architecture`，BA 按目标节点选择程序。
先更新 BSS，再更新 BA；不要把 BA 宿主机的原生程序直接复制到不同架构的节点。
BSS 还会在写入前验证 CLI 校验和与 ELF 架构，拒绝请求时保留原来的正确程序。

已经错误挂载旧架构 CLI 的测试沙盒需要通过 OS 重启以重建挂载；更新 BSS 进程
不会替换运行中容器已绑定的旧文件 inode。正式升级应遵循维护流程并提前告知会话中断。

## BSS 连接的持有与回收

执行、MCP、文件与遥测使用同一套按端点复用的连接池。运行持有的是固定端点的客户端，
不是可被缓存淘汰的底层连接；空闲连接回收后，已有客户端的新调用仍回到原端点，
不会重新分配用户或切换正在执行的工具。

普通 RPC 到返回时释放持有，流式 RPC 到 EOF、错误或取消时由 gRPC 完成回调释放。
`CloseSend` 只关闭发送半边，不能代表流已结束。自动回收只关闭没有进行中 RPC 的连接，
保持原有 30 分钟空闲窗口，并最多缓存 256 条空闲连接；该值不限制节点、用户或活跃流。
BA 和 runner 在退出、完成既有清理后关闭连接池。凭据仍随每次 RPC 传入，连接池不保存
用户凭据，也不为回收新增 OS/Python 查询。设计与验收对应 #3933。
