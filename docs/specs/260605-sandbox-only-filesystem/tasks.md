# 实施计划

- [x] 1. 强制沙盒启动契约
  - **文件**: `host/src/blade_agent/host/_engine_runtime.py`, `host/src/blade_agent/host/llm/config.py`, `server/src/blade_agent/server/app.py`, `server/src/blade_agent/services/env_checks/`
  - **做什么**: 让生产 Engine 启动必须通过 Docker sandbox preflight；移除正常运行路径中的非 sandbox fallback。
  - **完成标准**: Docker 不可用时启动失败且错误清晰；测试覆盖 preflight 成功/失败；无状态工具路径不创建 sandbox。
  - **关联决策**: D-01, D-04, D-08

- [x] 2. 收敛容器 HOME 和持久化挂载
  - **文件**: `host/src/blade_agent/host/sandbox/container_spec.py`, `host/src/blade_agent/host/sandbox/docker.py`, `tests/test_sandbox_docker_provider.py`, `tests/test_sandbox_docker_proxy.py`
  - **做什么**: 将 HOME 固定为 `/root`；持久用户将用户级存储挂载到 `/root`；临时 session 使用 session 级 `/root` 存储。
  - **完成标准**: 容器 spec 中 HOME 为 `/root`；持久 session 重建后 `/root` 文件保留；默认 cwd 为 `/root/智能助手工作空间/{session_id}`。
  - **关联决策**: D-05, D-06

- [x] 3. 文件工具改为容器文件系统
  - **文件**: `host/src/blade_agent/host/sandbox/docker.py`, `host/src/blade_agent/host/sandbox/sandbox.py`, `host/src/blade_agent/host/tool_host/file_ops.py`, `host/src/blade_agent/host/paths.py`, `tests/test_file_ops_path_resolution.py`, `tests/test_sandbox_path_leak.py`
  - **做什么**: Read/Write/Edit/Ls/Grep 使用容器路径语义，并通过 Docker provider 触发沙盒创建；去掉文件工具主路径对 host workspace realpath 的依赖。
  - **完成标准**: Bash 写的 `/root/智能助手工作空间/{session_id}` 和 `/root` 文件可被 Read 读取；Write/Edit 的文件可被 Bash 读取；非法路径不泄漏宿主机路径。
  - **关联决策**: D-02, D-03, D-06, D-07

- [x] 4. 文档读取和归档路径对齐
  - **文件**: `host/src/blade_agent/host/tool_host/file_ops.py`, `host/src/blade_agent/host/tool_host/_read_fallback.py`, `host/src/blade_agent/host/sessions/compaction/`, `tests/test_tool_provider_document_reads.py`, `tests/test_compaction_artifacts.py`
  - **做什么**: 确保 docx/xlsx 等读取能力与新的容器文件系统一致；大型工具结果归档仍落在可读路径中。
  - **完成标准**: 文档读取测试通过；大 Read 结果归档后仍可通过容器路径回读；历史展示路径稳定。
  - **关联决策**: D-02, D-07

- [x] 5. 部署文档与回归验证
  - **文件**: `docs/specs/260605-sandbox-only-filesystem/`, `AGENTS.md` 或相关部署文档, Docker 相关测试
  - **做什么**: 更新最终实现说明、部署前置条件和测试记录；跑 Python lint/核心测试/Docker 可用时的集成测试。
  - **完成标准**: specs 与代码一致；自动化验证通过或明确记录无法执行原因；PR 描述包含部署影响。
  - **关联决策**: D-01, D-05, D-06
