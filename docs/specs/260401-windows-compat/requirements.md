# 需求文档

## 简介

修复 ship-attack 态势感知工具在 Windows 环境下因 `session_dir` 传入 `WindowsPath` 对象导致 Pydantic 验证失败的问题（issue #263），并对 core + server 两个 Python 模块进行 Windows 兼容性全面检查和修复。

## 需求

### 需求 1 - 修复 session_dir 类型验证错误

**用户故事：** 作为使用 Windows 环境的用户，我想要在 Windows 上正常执行技能工具，以便不受操作系统限制

#### 验收标准

1. 当在 Windows 环境下调用 `RunSkillTool` 时，`execute_tool_with_injection` 应该将 `session_dir` 参数强制转换为 `str` 类型，即使调用方传入了 `Path` 对象
2. 当 `session_dir` 被注入到工具参数中时，系统应该确保其值始终为 Python `str` 类型，通过 Pydantic 严格模式验证

### 需求 2 - core 模块 Windows 兼容性

**用户故事：** 作为在 Windows 上部署的用户，我想要 core 模块的所有功能在 Windows 上正常工作，以便可以在 Windows 服务器上运行 blade-agent

#### 验收标准

1. 当在 Windows 上运行时，所有使用 `Path` 的地方应该兼容 Windows 路径格式（反斜杠 `\`）
2. 当在 Windows 上执行 shell 命令时，系统应该使用跨平台的命令方式（避免硬编码 Unix-only 命令）
3. 当处理文件路径时，系统应该使用 `pathlib.Path` 或 `os.path` 而非硬编码 `/` 分隔符
4. 当使用 `asyncio.create_subprocess_exec/shell` 时，系统应该考虑 Windows 与 Unix 的差异

### 需求 3 - server 模块 Windows 兼容性

**用户故事：** 作为在 Windows 上部署的用户，我想要 FastAPI server 在 Windows 上正常启动和运行，以便提供 API 和 WebSocket 服务

#### 验收标准

1. 当在 Windows 上启动 server 时，`create_app()` 应该正常初始化
2. 当 server 处理文件路径（session 目录、技能目录等）时，应该兼容 Windows 路径格式
3. 当 server 执行子进程或 shell 命令时，应该使用跨平台方式
