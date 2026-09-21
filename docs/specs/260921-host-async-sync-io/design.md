# host 层 async 路径上的同步 Docker / 文件 IO

Issue: #2903（Related to #2424）

## 背景

blade-agent 每个 worker 是单进程单事件循环。`async def` 里的同步调用会让该 worker
上所有并发请求、WebSocket 推送和 agent 调度一起停摆。#2055 用 AST 扫描清理过
`server/routes/`，扫描范围没有覆盖 `host/`。

本仓库已经有解决这类问题的现成机制，`host/` 只是有一批调用点没接上：

- `sandbox/_docker_threads.py`：Docker 调用归 `docker_to_thread`（Docker 池），本层
  其余阻塞调用归 `sandbox_support_to_thread`（support 池），默认 executor 留给聊天
  热路径。`tests/test_docker_thread_pool.py` 用 AST 扫描钉住这条规则。
- `sandbox/_docker_client.py`：进程级共享 Docker 客户端，`max_pool_size` 与 Docker
  池线程数绑定。

## 问题分类与处理

### 一、`docker.from_env()`（7 处）

`docker.from_env()` 会构造 `APIClient` 并向 daemon 发一次版本协商请求（`GET
/version`，走 unix socket）。blade-dev-03 容器内实测 10 次的中位数 12.9 ms
（min 6.9 / max 19.7），整个握手都压在事件循环上；其中 `list_alive_session_ids`
和 `reap_orphans` 是周期任务。

这 7 处是 `get_process_docker_client()` 建立之后没有迁移过来的漏网。改法不是把
`docker.from_env()` 丢进线程（那只是把 13 ms 挪个地方、每次仍新建一个连接池），
而是取进程级共享客户端，并且取的动作本身也走 Docker 池：

```python
client = await docker_to_thread(get_process_docker_client)
```

**随之而来的语义变化：调用方不再 `close()`。** 客户端归进程所有，关掉它会让之后
所有 Docker 调用失效。`_docker_reaper` 原来那条"扫描结束必须 close，否则 fd 泄漏"
的注释针对的是每次新建的客户端，共享客户端由自己的连接池复用，不适用。对应的
三个 `close.assert_called_once()` 断言改为 `assert_not_called()`。

`_engine_computer.py` 的四个方法里，`read_persistent_container_image`、
`read_persistent_container_version`、`resolve_newest_local_sandbox_image` 是同步
Docker SDK 调用，本来也直接跑在事件循环上——只修 `from_env` 等于没修，一并走
`docker_to_thread`。

### 二、同步 `shutil` / 文件写

按调用频率分诊，只有真正会被反复走到的才改：

| 位置 | 频率 | 改法 |
|---|---|---|
| `docker_exec._exec_stream_internal` 的 `rmtree` | 每次前台工具执行 | `sandbox_support_to_thread` |
| `docker_exec.finish_cancel` 的 `rmtree` | 每次取消清理 | 同上 |
| `docker_bg.start_background` 控制目录准备 | 每个后台任务 | 整块进 support 池 |
| `sandbox/local.start_background` 控制目录准备 | 每个后台任务 | 整块进 `asyncio.to_thread` |
| `execution/local._run_skill_in_docker` 的 `copy2` | 每次技能工具调用 | `asyncio.to_thread` |
| `skills/use_service` 大结果落盘 | 超过内联上限的技能结果 | `asyncio.to_thread` |
| `_engine_fork_helper` 读 SKILL.md | 每次 fork | `asyncio.to_thread` |
| `_docker_appmirrord` 端口落盘 | 每次容器 ensure | `sandbox_support_to_thread` |
| `solutions/init_runner` 的 `rmtree` + `copytree` | 每次方案初始化 | `asyncio.to_thread`，代价随方案大小增长 |

docker provider 与 local provider 的后台控制目录准备原本是两份几乎一样的同步代码。
不各包一次线程，而是收敛成 `execution/bg_state.prepare_task_dir()`，两侧各自按所在
层的池子规则派发：sandbox 层走 support 池，local provider 按 `_docker_threads` 的
既有约定留在默认 executor。

### 三、扫描误报

issue 清单里的三处经核对是 AST 文本匹配的误报，不改：

- `execution/local.py` 的 `read_file_bytes`：`await self._sandbox.read_bytes(...)`
- `resources/plugin_config.py` 的 `_read_stored`：`await channel.read_bytes(...)`
- `sandbox/local.py` 的 `subprocess.Popen`：已经包在 `asyncio.to_thread` 里

## 线程池归属

新增的派发全部在 `tests/test_docker_thread_pool.py` 的分类表里登记：

- `get_process_docker_client` → docker 池（首次构造就是一次 Docker 往返）
- `shutil.rmtree` / `bg.prepare_task_dir` / `_write_appmirrord_port_files` → support 池
  （纯宿主文件操作，不许占 Docker 池）

## 不在本次范围

- `tool_host/` 下的 3 处直接 IO：违反的是分层约束，修法不同，见 #2904。
- `solutions/builtin/smart_bid/.../tools.py` 的 5 处：solution 技能工具，issue 里已
  标注优先级低。
- `sandbox/sandbox.py` 的 `shutil.which`：不在 issue 清单内。
- 不改 Docker SDK 选型，不引入异步 Docker 客户端。
