# 技术设计

## 架构概览

本次重构把沙盒从“执行命令的可选后端”提升为“会话文件系统和命令执行的唯一后端”。Engine 仍按 session 懒创建 runtime，但 DockerSandboxProvider 需要在文件操作和命令操作上共享同一个容器生命周期。

```mermaid
flowchart LR
  A["ToolProvider"] --> B{"需要会话文件系统?"}
  B -->|是: Bash/File/Doc| C["SessionExecutionRuntime"]
  B -->|否: WebSearch/Jina| D["无状态 provider"]
  C --> E["LocalExecutionRuntime"]
  E --> F["Sandbox"]
  F --> G["DockerSandboxProvider"]
  G --> H["Docker container"]
  H --> I["/root/智能助手工作空间/{session_id} 工作空间"]
  H --> J["/root 持久 HOME"]
```

核心变化：

- DockerSandboxProvider 的 `read_file`、`write_file`、`list_directory`、`grep` 需要通过 Docker 容器执行或 Docker archive API 访问容器文件系统。
- `execute_stream`、文件操作和后台任务都调用统一的 `_ensure_container()`，使 Bash 和文件命令集都能触发沙盒创建。
- 容器环境变量 `HOME` 改为 `/root`，同时为持久用户挂载稳定的 `/root` volume 或 host path。
- Engine 启动阶段新增硬性 sandbox preflight，不再提供生产可用的本地执行模式。

## 现状问题

当前 DockerSandboxProvider 的命令执行走容器，但文件 I/O 委托给 LocalSandboxProvider。结果是：

- Bash 默认在 `/root/智能助手工作空间/{session_id}` 容器挂载点执行。
- Read/Write/Edit/Ls/Grep 基于同一容器视角访问文件；工作空间路径为 `/root/智能助手工作空间/{session_id}/...`，用户文件根为 `/root/...`。
- `$HOME` 固定为 `/root`，让用户文件和工具执行环境保持同一根目录语义。
- Blade OS 共享文件目录需要同时满足 box-deploy 挂载、Blade OS 创建目录、Blade Agent realpath 校验、Docker daemon 宿主机路径可见。

这个模型导致维护者需要同时理解容器路径、宿主机路径、Docker daemon 路径和用户业务路径。

## 目标模型

### 容器路径契约

- `/root`：真实 HOME，也是用户文件根目录。
- `/root/智能助手工作空间/{session_id}`：当前会话工作空间，也是默认 cwd。
- `/opt/blade/skills`：只读技能挂载。
- 文件工具接受容器绝对路径和相对路径：
  - 相对路径相对当前会话工作空间。
  - `/root/智能助手工作空间/{session_id}/...` 直接访问项目工作空间。
  - `/root/...` 直接访问持久 HOME。
  - 其他绝对路径默认拒绝，除非后续有明确白名单需求。

### Docker archive 文件访问

新增容器文件系统辅助层，职责包括：

- `read_text(container, path)`：使用 `container.get_archive(path)` 读取单文件 tar 流并解码文本。
- `write_text(container, path, content)`：使用 `container.put_archive(parent, tar)` 写入单文件；父目录不存在时通过容器内 `mkdir -p` 创建。
- `list_dir(container, path)`：优先使用容器内 `find/stat` 或 archive metadata，返回 `LsEntry`。
- `path_exists/stat`：用于区分文件不存在、目录、普通文件和权限错误。

说明：Docker archive API 适合 read/write 的一致性收敛；目录 listing 和 grep 可以先通过容器内命令实现，避免过早写复杂 tar 遍历。后续如果性能需要，再把 listing/grep 深化为 archive/stat 实现。

### 生命周期

- `SessionExecutionRuntime.runtime_for_session()` 仍负责创建 `LocalExecutionRuntime` 和 Docker provider。
- Docker provider 的 `_ensure_container("default")` 不再只由 Bash 触发；文件 read/write/list/grep 也会调用。
- Web search、Jina fetch、内置无状态 provider 不经过 `SessionExecutionRuntime`，因此不会创建 sandbox。

### `/root` 持久化

- `CONTAINER_AGENT_HOME` 改为 `/root`，`build_sandbox_container_spec()` 收集环境变量时传入 `/root`。
- 持久用户：沿用或调整 `_build_user_home_volume_name(user_id)` 对应的 Docker volume，挂载到 `/root`。
- 临时 session：用 session workspace 下的 `.root` host 目录挂载到 `/root`。
- Blade OS 用户文件目录挂载为 `/root`，UI 的“我的文件”与工具绝对路径都基于同一目录。

### 启动前检查

新增 sandbox preflight，位置建议在 host 层，server lifespan 调用：

- import docker 成功。
- `docker.from_env().ping()` 成功。
- 当前用户对 Docker socket 有权限。
- `SANDBOX_IMAGE` 指向的镜像本地存在；如果当前交付策略要求预拉取，则缺失即失败。
- 如运行在容器内，workspace、skills、bg logs 等要用于 Docker bind mount 的路径必须能映射到宿主机 source。

已有环境检查 API 可以继续提供诊断信息，但启动 preflight 是硬门槛。

## 关键文件清单

- `host/src/blade_agent/host/sandbox/container_spec.py`：HOME 和默认工作目录环境。
- `host/src/blade_agent/host/sandbox/docker.py`：容器创建、文件访问、/root 挂载、archive API。
- `host/src/blade_agent/host/sandbox/sandbox.py`：路径规范化从 host root 语义改为容器路径语义。
- `host/src/blade_agent/host/execution/local.py`：grep/edit/read/write 与 Docker provider 能力对齐。
- `host/src/blade_agent/host/execution/session_runtime.py`：确保文件命令通过 active session 触发 runtime/sandbox。
- `host/src/blade_agent/host/tool_host/_path_resolution.py` 和 `host/src/blade_agent/host/paths.py`：减少 host realpath 作为 sandbox 主校验的职责。
- `host/src/blade_agent/host/_engine_runtime.py`：强制 sandbox provider，不再生产 fallback 到 local。
- `server/src/blade_agent/server/app.py`：启动 preflight 集成。
- `server/src/blade_agent/services/env_checks/check_sandbox_image.py`：复用或升级诊断逻辑。
- `tests/test_sandbox_docker_provider.py`、`tests/test_file_ops_path_resolution.py`、`tests/test_sandbox_path_leak.py`：更新路径契约测试。

## 测试策略

- 单元测试：
  - 容器路径 normalization：相对路径、`/root/智能助手工作空间/{session_id}`、`/root`、非法绝对路径。
  - Docker archive read/write：使用 fake container 验证 tar 流处理。
  - `HOME=/root` 的 container spec。
  - sandbox preflight 成功/失败分支。
  - 无状态 provider 不创建 runtime。
- 集成测试：
  - Docker 可用时，Bash 写 `/root/智能助手工作空间/{session_id}/a` 后 Read 能读。
  - Write `/root/智能助手工作空间/{session_id}/a` 后 Bash 能读。
  - Bash 写 `/root/a` 后 Read 能读。
  - 持久用户重建 session 后 `/root` 内容保留。
- 回归测试：
  - 错误信息不泄漏宿主机路径。
  - prompt 和 cwd 展示不再出现 `/workspace`。

## 风险与缓解

- **Docker archive 文本编码风险**：先只把 FileToolProvider 的文本读写迁移到 archive；二进制/文档读取通过临时文件或 bytes 接口扩展。
- **目录/grep 性能风险**：第一阶段用容器内 `find`/`grep` 命令实现一致性，后续再优化。
- **测试环境无 Docker**：单元测试用 fake container 覆盖 tar 逻辑；真实 Docker 测试继续按现有 skip 策略。
- **部署缺镜像导致启动失败**：这是预期行为，需要 box-deploy 确保 sandbox image 预拉取。
- **`/root` 持久化迁移**：旧的 `/workspace/.home` 数据不会自动变成 `/root`；本项目未发布，允许选择最终契约，不做兼容迁移。
