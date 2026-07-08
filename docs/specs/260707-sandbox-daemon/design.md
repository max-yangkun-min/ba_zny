# 技术设计

## 概览

当前沙盒高频工具调用主要走 Docker SDK，典型路径包括：

- `docker exec`
- `container.put_archive`
- `container.get_archive`
- `container.reload`

这些调用在高并发场景下会放大 Docker daemon 往返成本。后续目标是在容器内启动常驻 `blade daemon`，由宿主机通过共享目录中的 `unix.sock` 直接调用容器内服务，把高频工具执行从 Docker API 切换到容器内本地执行。

本次改动只完成两件事：

- 补齐方案文档
- 增加环境变量开关配置占位

不修改当前默认执行链。

## 目标架构

```mermaid
flowchart LR
    Host[宿主机 Python 服务] -->|容器生命周期| Docker[Docker SDK]
    Host -->|unix.sock RPC| Daemon[容器内 blade daemon]
    Daemon --> Files[工作区文件操作]
    Daemon --> Proc[容器内命令执行]
```

职责边界：

- Docker SDK 继续负责容器创建、启动、停止、删除、列举与挂载管理
- `blade daemon` 负责容器内高频文件与命令调用

## `blade daemon` 方案

### 启动方式

- 入口集成到 `cli/` 工程，命令形态为 `blade daemon`
- 容器启动时拉起常驻进程，而不是在首次工具调用时懒启动
- 服务监听共享挂载目录中的 `unix.sock`

### socket 路径建议

- 推荐单独挂载运行目录，而不是放在 workspace 根目录
- 宿主机路径示例：`/tmp/blade-sock/<session_id>/daemon.sock`
- 容器内路径示例：`/run/blade/daemon.sock`

原因：

- 避免污染用户工作区
- 路径更短，降低 AF_UNIX 路径长度风险
- 生命周期更清晰，便于清理旧 socket

### 优先迁移的能力

第一阶段优先替换高频、低耦合调用：

- `file_ops:Read`
- `file_ops:Write`
- `file_ops:Edit`
- `file_ops:Ls`
- `file_ops:Grep`
- `bash:Bash`

暂不迁移：

- 容器 create/start/stop/remove
- 镜像检查
- volume 管理

## 性能预期

该方案的收益主要来自减少 Docker daemon 往返，而不是语言本身。

预期可减少的热点调用：

- `put_archive`
- `get_archive`
- `exec_create` / `exec_start` / `exec_inspect`
- `containers.reload`

仍然保留的调用：

- `containers.run`
- `containers.start`
- `containers.stop`
- `containers.remove`
- `containers.list`

## 配置设计

本次预留一个布尔环境变量：

- `BLADE_SANDBOX_DAEMON_ENABLED`

规则：

- 默认 `false`
- 可通过环境变量显式关闭并回退到原始 Docker 路径
- 需要灰度验证时再由环境变量显式开启
- 当前版本先覆盖高频文件与命令路径，其余路径保留 Docker 回退

配置流向：

1. `EngineConfig` 读取环境变量
2. `build_sandbox_config()` 透传到 `SandboxConfig`
3. 后续真正接入 daemon client 时以该配置为入口

## 风险与约束

- `unix.sock` 必须放在宿主机与容器共享可见的 bind mount 路径上
- socket 文件需要处理旧文件清理与权限问题
- macOS 虚拟化文件共享对 AF_UNIX 的稳定性需要实测
- 协议需要补版本协商、超时和断连恢复
- 灰度期必须保留 Docker 旧路径作为回退方案
