# 技术设计

## 架构概览

路径访问分为智能体运行链路和平台数据链路。本次只放开智能体运行链路：

```mermaid
flowchart LR
    Agent[Blade Agent] --> Tools[Read / Write / Edit / Ls / Grep / Bash / BgBash]
    Tools --> Resolver[运行时路径规范化]
    Resolver --> Docker[Docker sandbox 权限与挂载]
    Resolver --> Daemon[daemon 操作系统权限]

    Browser[浏览器或 SDK] --> ServerAPI[Server 文件 API]
    ServerAPI --> Tenant[用户 / 会话 / 项目边界]
```

`Resolver` 不再判断路径是否位于 workspace、Home 或 extraRoots；Docker 和 daemon 的实际权限是最终访问边界。
`ServerAPI` 继续使用显式项目根参数和服务端鉴权，不复用“智能体可信”结论扩大用户权限。

## 调用入口与消费方

### 智能体入口

- `BashToolProvider`：解析 Bash、BgBash 的 `cwd`
- `FileToolProvider`：解析 Read、Write、Edit、Ls、Grep 的路径
- `Sandbox`：把路径转换为 Docker provider 或 daemon provider 参数
- daemon RPC：执行命令和文件操作
- 后台任务：独立经过 BgBash 与 provider 的 cwd 解析

### 保留边界的入口

- `server/routes/sessions_files.py` 等 Server 文件路由
- daemon RPC 中携带显式 `root` 的 Server/项目文件操作
- Zip、Solution、Template、应用发布包路径
- planning 模式 `PLAN.yaml` 校验
- 平台后台任务 ID 与状态目录

## 路径语义

### Sandbox

- 相对路径：基于会话当前工作目录规范化。
- `/root/...`：继续映射用户 Home 挂载。
- 工作区和 `/root` 之外的绝对路径：保留为容器原生绝对路径。
- 写入和编辑结果对已挂载位置返回 host 路径，保证标签与文件预览仍能定位文件；无法映射的位置返回容器路径。
- host 侧无法映射的容器路径只作为展示标识；实际 IO 始终交给 sandbox provider。

写入结果使用 `host_accessible` 显式标记路径身份，避免下游再根据字符串猜测：

| 运行位置 | 结果路径 | `host_accessible` | 标签 / 文件预览 |
| --- | --- | --- | --- |
| Docker workspace / Home 挂载，且 realpath 仍在挂载根内 | host 路径 | `true` | 正常处理 |
| Docker 未映射路径（如 `/tmp`） | 容器路径 | `false` | 跳过 host 后处理 |
| Docker 映射路径中的符号链接逃到未映射位置 | 容器路径 | `false` | 跳过 host 后处理 |
| 本地运行时 | host 路径 | `true` | 正常处理 |
| daemon | daemon 原生路径 | `false` | 由 native 路径链路处理 |

### Daemon

- 带 `agent_access` 的智能体 RPC：相对路径基于 daemon 当前 workspace；绝对路径直接使用。
- 不带 `agent_access` 的浏览器 / Server RPC：即使没有 `root`，仍受 workspace、Home、extraRoots 和 readOnlyRoots 边界约束。
- 带显式 `root` 的平台 RPC：继续限制在该 root 内，并继续检查符号链接逃逸。
- POSIX 与 Windows 均使用 Go `filepath` 原生规范化。

### Planning 文件写入

- 普通 Agent 文件操作使用不带 `root` 的可信路径能力。
- Planning 模式的 Write/Edit 使用独立的 confined write 能力，显式携带 workspace root。
- confined write 在 daemon 端复用项目 root 与符号链接检查；Docker/本地运行时在写入前校验目标 realpath。
- 因此 workspace 根目录的 `PLAN.yaml` 即使被替换为指向外部的符号链接，也不能覆盖外部文件。

## API 与数据设计

不新增或修改 REST、Socket.IO、SDK 字段，不需要数据库迁移。

## 测试策略

- Python 路径解析：覆盖工作区外绝对路径、`..`、sandbox 与 native namespace。
- 文件工具：覆盖 Write、Edit、Ls、Grep 的工作区外路径。
- Bash/BgBash：覆盖工作区外 `cwd`。
- Docker sandbox wrapper：覆盖 `/tmp` 等容器绝对路径的透传。
- Go daemon：覆盖无 `root` 的任意路径，以及带 `root` 时仍拒绝越界。
- 保留 planning、Server 文件边界和路径穿越测试。

## 安全考虑

- 本次明确接受智能体在其运行环境权限范围内访问任意路径。
- Docker 仍由容器挂载和容器用户权限隔离；不会因此获得未挂载的宿主文件。
- daemon 代表用户本机权限，智能体可访问 daemon 进程本来可访问的路径，这是本需求的预期行为。
- 跨用户、跨租户、鉴权、归档解压和平台状态目录仍是强制边界。
