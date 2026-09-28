# 本地 Home 分组工作目录修复（#2896）

## 问题与边界

beta.80 中，本地用户 Home 已由 Docker 挂到 `/root`，但工具路径转换层不知道这份映射。分组实际目录为 `/root/Groups/<group_id>`，Bash、BgBash 和工作目录提示却按目录 basename 回退成 `/root/智能助手工作空间/<group_id>`，命令在启动前因 cwd 不存在失败。

本次只修复挂载 Home 与工具路径转换的接线。不改 SDK 重复建会话，不迁移数据、不补软链接、不增加配置、不改变 daemon 行为。

## 方案

在 `EngineRuntimeMixin._ensure_user_home` 的本地分支，创建 Home 后调用已有 `register_user_home_path`。外部 Home 仍由 `SessionManager.register_user_home` 注册。两种 Home 统一进入已有工具路径转换逻辑。

只登记路径映射，不把本地目录写入 SessionManager 的 Blade OS 权威 Home 缓存；后续权威目录解析规则保持原有语义。新建会话与恢复会话创建沙盒 provider 都经过 `_ensure_user_home`，无需每个工具单独补分组分支。

共享消费者包括 Bash/BgBash 的 cwd、文件工具的相对/绝对路径转换、`to_display_cwd` 生成的工作目录上下文。分组上下文本来读取会话的权威 workspace_path，此次使两者一致。无事件或历史格式变更。

## 验证与性能

- 回归矩阵：本地/外部已注册 Home × 分组/普通会话，经过恢复会话的 provider 准备路径，再调用 Bash、BgBash，检查 runner 收到的 cwd，以及文件路径转换和上下文一致性。修复前本地分组项在错误 cwd 处失败，另外三项通过。
- 相关回归：`uv run pytest -q tests/test_bash_sandbox_cwd.py tests/test_host_paths.py tests/test_chat_group_workspaces.py tests/test_host_sessions.py --timeout=30`：117 passed、1 skipped。
- 本地真实 Docker：用已有 Ubuntu 24.04 镜像、禁用网络、临时 Home 挂到 `/root`，通过 BashToolProvider 实际执行 `pwd`、写入并读取 report.txt，默认 cwd 为 `/root/Groups/new-group`、退出码 0；宿主文件解析读取到相同内容。未修改或重启现场服务，未做生产沙盒镜像全链路测试。
- Ruff 检查通过。
- 没有新增网络、子进程或逐工具 IO。新增成本仅 Home 准备阶段调用现有 realpath + set 注册；本机 1000 次测得平均 15.1 微秒/次。异步入口继续由现有 `ensure_user_home_async` 在线程执行。本次没有把 IO 加到命令或 token 热路径。
