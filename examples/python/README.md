# Python SDK 集成示例

`blade-agent-kit` 的 REST 调用示例脚本（`01`–`09`）。

**打包、安装 wheel、对接思路**见 [`../README.md`](../README.md)（§1.3 打包、§2.4 后端对接）。

## 1. 安装 SDK（必须先做）

在 **`agent-kit-python/`** 目录打包：

```bash
cd agent-kit-python
uv build
```

wheel 产物在 **仓库根目录** `dist/`（UV workspace 会把 `agent-kit-python` 的构建结果写到根 `dist/`，不是 `agent-kit-python/dist/`）：

```text
blade-agent/dist/blade_agent_kit-0.1.0-py3-none-any.whl
```

回到仓库根目录安装：

```bash
cd ..
uv pip install ./dist/blade_agent_kit-0.1.0-py3-none-any.whl
```

第三方若只收到 whl 文件：

```bash
uv pip install /绝对路径/blade_agent_kit-0.1.0-py3-none-any.whl
```

## 2. 环境变量

复制 `examples/python/.env.example` 为 `.env`，或 export：

```bash
export BLADE_AGENT_URL=http://127.0.0.1:8020
export BLADE_AGENT_TOKEN=<your_jwt>
export SESSION_ID=<由 03 脚本创建后填入>
```

## 3. 一键全流程（推荐）

在仓库根目录执行，自动跑通 REST 01–08，并做 Socket 短连接冒烟（需已配置 `examples/python/.env`）：

```bash
uv run python examples/python/scripts/00_run_all.py
```

常用参数：

```bash
uv run python examples/python/scripts/00_run_all.py --skip-socket    # 未装 python-socketio 时
uv run python python/scripts/00_run_all.py --cleanup               # 当前目录为 examples/ 时
```

脚本会读取 `examples/python/.env`（不覆盖已 export 的变量）。

## 4. 分步运行脚本

**请在仓库根目录 `blade-agent/` 执行**（与根 `pyproject.toml` 同级）：

```bash
uv run python examples/python/scripts/01_health.py
uv run python examples/python/scripts/03_session_create.py
# 将输出的 session_id 写入 SESSION_ID 后再跑：
uv run python examples/python/scripts/04_session_get.py
```

若终端当前目录已是 `examples/`，命令里**不要**再写 `examples/` 前缀，否则会变成 `examples/examples/...`：

```bash
# 当前目录：blade-agent/examples/
uv run python python/scripts/04_session_get.py
```

## 脚本索引

| 脚本 | 说明 |
|------|------|
| `00_run_all.py` | **一键串联** 01–08 + Socket 冒烟 |
| `01_health.py` | 健康检查 |
| `02_sessions_list.py` | 列出会话 |
| `03_session_create.py` | 创建会话 |
| `04_session_get.py` | 会话详情 |
| `05_session_delete.py` | 删除（需 `CONFIRM_DELETE=1`） |
| `06_session_history.py` | 历史树 |
| `07_workspace_list_dir.py` | 工作区目录 |
| `08_checkpoints.py` | 检查点 |
| `09_socket_subscribe.py` | Socket 旁路（契约示例，需 `uv pip install 'python-socketio[client]'`） |
