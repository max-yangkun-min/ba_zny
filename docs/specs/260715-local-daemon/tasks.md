# 实施计划

## M1 - 基础连接

- [ ] 1. 数据模型 + daemon key 管理
  - users 表新增 `daemon_key_hash`, `daemon_enabled`, `daemon_allowed_paths` 字段（Alembic 迁移）
  - `POST /api/daemon/key`：生成 `dk_<32hex>` 密钥，bcrypt 哈希存储，返回明文（仅一次）
  - `DELETE /api/daemon/key`：作废密钥，清空 hash
  - `GET /api/daemon/status`：查询 daemon 在线状态 + workspace 路径
  - `GET /api/daemon/allowed-paths`：返回白名单路径列表
  - `PUT /api/daemon/allowed-paths`：更新白名单，在线时推送到 daemon
  - `PUT /api/users/me/preferences/runtime.use_daemon`：启用/禁用偏好
  - _需求：设计文档 §2 §6_

- [ ] 2. DaemonRegistry + WebSocket 端点
  - `host/daemon/registry.py`：维护 `user_id → DaemonConnection` 映射，提供 `register/unregister/get/is_online`
  - `server/routes/daemon.py`：WebSocket 端点 `/daemon/connect?key=dk_xxx`，验证 key → 查找 user → 注册连接
  - 连接生命周期：握手 → 下发白名单配置 → 心跳维持 → 断线清理
  - 心跳：server 每 30s ping，3 次无响应标记离线
  - _需求：设计文档 §2 §4_

- [ ] 3. daemon CLI 骨架 + WebSocket 连接
  - 新建 `daemon/` 顶层目录，`pyproject.toml`（独立包，可 pip install）
  - CLI 入口（click/typer）：`blade-daemon --backend <url> --key <key> --workspace <path>`
  - WebSocket 连接到 server，接收握手确认 + 白名单配置
  - 指数退避自动重连（1s → 2s → 4s → ... → 60s 封顶）
  - 前台运行，日志打印连接状态和收发消息
  - _需求：设计文档 §8_

- [ ] 4. 前端设置 UI - 本地运行时区域
  - 设置对话框"通用"标签页新增"本地运行时"section
  - 未配置时：显示"生成密钥"按钮
  - 已配置时：显示密钥（脱敏）+ 复制/重新生成按钮
  - daemon 状态显示：`● 已连接 / ○ 未连接 / ● 连接中断`
  - `☑ 新会话使用本地运行时` 开关
  - 白名单路径编辑器：列表 + 添加/删除，默认 `~/`
  - 启动命令提示文案
  - _需求：设计文档 §7_

## M2 - 命令执行

- [ ] 5. daemon 端 executor + file manager
  - `executor.py`：接收 `execute` / `execute_stream` 请求 → `asyncio.create_subprocess_exec` → 返回结果/流式 chunk
  - `file_manager.py`：`read_file` / `write_file` / `list_dir` / `grep` 的本地实现
  - `PathGuard`：白名单路径校验，所有操作前强制检查；支持运行时更新
  - 路径翻译：server 发来的 `/root/智能助手工作空间/<session_id>/...` → `<workspace>/.blade/sessions/<session_id>/...`
  - _需求：设计文档 §6 §安全设计_

- [ ] 6. DaemonSandboxProvider
  - `host/sandbox/daemon_provider.py`：实现 `SandboxProvider` + `StreamingProvider` 协议
  - 通过 DaemonRegistry 获取 WebSocket 连接，发送 JSON-RPC 请求，等待响应
  - 请求超时处理：默认 120s，命令执行超时由请求参数控制
  - 错误映射：daemon 返回的错误 → `ExecuteResult(exit_code=1, output=error_msg)`
  - _需求：设计文档 §3_

- [ ] 7. 工厂方法集成 + 端到端联调
  - 修改 `_engine_runtime.py` 的 `_create_sandbox_provider()`：检查用户 daemon 偏好 + 在线状态 → 返回 `DaemonSandboxProvider` 或 fallback Docker
  - `engine.py` 注入 `DaemonRegistry` 依赖
  - 端到端验证：启动 daemon → 创建会话 → 发送消息 → 文件读写 + Bash 命令通过 daemon 执行
  - _需求：设计文档 §5_

## M3 - 后台任务 + 流式输出

- [ ] 8. daemon 端后台任务管理
  - `background.py`：`bg_start` → 启动后台进程，维护进程表；`bg_stop` → 终止；`bg_status` → 查询状态和输出
  - 实现 `BackgroundProvider` 协议对应的 daemon 端处理
  - DaemonSandboxProvider 补充 `BackgroundProvider` 实现
  - _需求：设计文档 §3_

- [ ] 9. 流式命令输出
  - daemon 端 `execute_stream`：逐行读取 stdout/stderr → 发送 `DaemonStreamChunk`
  - DaemonSandboxProvider 的 `execute_stream` → `AsyncIterator[SandboxExecChunk]`
  - 验证：长输出命令（如 `npm install`）流式显示正常
  - _需求：设计文档 §消息格式_

## M4 - 稳定性 + 测试

- [ ] 10. 断线恢复
  - server 端：daemon 断线时暂停进行中的操作，挂起请求队列
  - daemon 重连后：server 重发挂起的请求
  - 超时机制：挂起超过 60s 的请求返回错误（而非无限等待）
  - 会话级别的 daemon 离线提示（前端 toast）
  - _需求：设计文档 §断线恢复流程_

- [ ] 11. 集成测试
  - daemon 连接/断线/重连测试
  - 文件操作 + 命令执行 + 路径白名单测试
  - DaemonSandboxProvider 单元测试（mock WebSocket）
  - 端到端测试：完整的 daemon 会话生命周期
  - _需求：设计文档 §里程碑_

- [ ] 12. 文档
  - daemon 安装和使用文档（`docs/local-daemon.md`）
  - 设置页面内的帮助文案
  - CLAUDE.md 更新：daemon 相关命令和架构说明
  - _需求：设计文档 §里程碑_
