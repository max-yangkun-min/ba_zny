# 后台任务控制走驻留 daemon

关联 #2446（#2427 工作包 C）。只替换 Docker 后台任务启动、身份探测和信号的传输方式。

## 现状与边界

调用链：BgBash/后台工具 → Sandbox/BackgroundRegistry → DockerBackgroundMixin；
恢复后的 registry 同样调用身份探测与信号。控制目录里的 cmd/meta/pgid/result/log
仍是执行真相，bg_id + run_nonce + pgid 校验及 TERM/KILL 升级规则不变。

`SandboxConfig.daemon_enabled` 默认仍为 false。本项只让已经启用 daemon 的
Linux default 容器使用新路径，不开启全局切流，也不宣称所有部署已经减少 exec。
非 default 容器不能使用 default 容器的 socket；它们保留 Docker 执行。

## 实现

- 对已 ensure/adopt 的目标容器创建一个短连接，最多等 1 秒 ping。只连接既有
  socket，不调用 daemon bootstrap，也不创建或替换容器。恢复沿用 `_adopt_container`。
- 使用独立连接的原因是共享 client 的串行 RPC 锁可能被前台长命令持有；后台
  探测/停止不能排到 120 秒命令之后。短连接完成后必定关闭，不污染共享连接。
- 启动 shell 先检查 setsid 与 wrapper，再以 setsid 创建新会话/进程组，重定向
  stdin/stdout/stderr 后放到后台。wrapper 不持有 RPC 管道，启动 RPC 完成或其
  连接关闭不会停止后台任务。参数通过 argv 数组逐项传递，不拼接用户命令文本。
- `execute_command` 增加可选 `argv` 数组，与 `command` 互斥；数组为空、首项空白或
  同时传非空 command 都拒绝。Go 用 `exec.Command(argv[0], argv[1:]...)` 直接执行，
  内部控制固定非交互 `/bin/sh`（signal 用其 kill 内建，避免依赖 procps），不加载用户 login profile
  或 BASH_ENV。普通 command 继续使用原 `bash -lc` / Windows PowerShell 语义。
  准备、取消、超时、进程组、cwd/env 与结果结构仍走同一执行实现，不增加生命周期。
  旧 daemon 不理解 argv 会返回缺少 command；此时明确失败，不通过 Docker 重放。
  交付必须同时包含本次 host 与 CLI；本项不引入兼容分支或版本协商。
- 控制命令复用 prepare/execute/cancel，daemon 超时 5 秒，host RPC 等待
  6 秒。这限制的是控制命令，后台用户任务的时长不受影响。
- ping 失败、未启用或非 Linux/default 时允许原 Docker fallback；一旦调用
  execute_command，无论超时、断连、取消、非零返回或结果缺失，绝不重放 Docker。
  start 报通信失败，probe 返回 UNKNOWN，signal 返回 false，保留原上层恢复语义。
- 新计数 `background.<start|probe|signal>.daemon` 记录次数和延迟，
  `background.<operation>.fallback.<reason>` 记录原因；Docker 分支同样记次数/延迟。

## 覆盖与验收

- 原工作目录、包源环境、后台目录、元数据和日志路径保持；原 Docker 回归继续通过。
- 新回归覆盖 daemon 路径、控制结果失败、通信异常、取消后的不重放，以及 disabled/
  non-default/unavailable fallback。
- Linux 真实进程用例 `test_linux_daemon_detach_identity_stop_and_busy_foreground`
  使用编译后的 blade CLI 与 Unix socket：前台 FIFO 阻塞共享连接时，后台启动、
  身份探测和 TERM 仍限时完成；启动 RPC 返回后校验 pid=pgid=sid、正确/错误 nonce、
  result.json 和日志闭环；缺少 wrapper 直接报错，不重放。
  补充启动文件输出/阻塞场景：通过 BASH_ENV/ENV 指向测试 .bash_profile，普通 command
  仍输出 profile 内容、阻塞时正常超时；内部后台 start/probe/stop 全部绕过该文件。
  不修改测试运行者真实 home 的任何 profile。
  显式运行：将本次源码编译的 Linux blade 放入 PATH，执行
  `pytest --run-process -n 0 tests/test_docker_background_daemon.py -k linux`。
  用例没有公网依赖；默认测试环境缺少 Linux/CLI 时跳过。

## 不做什么

除可选 argv 外不改 daemon RPC、不增加后台业务状态机、不改 local/远程 daemon provider，
不处理 app-cli、browserd/appmirrord、文件/Solution/发布容器工作包。独立清理任务
`read_last_active` 不持有用户 provider/daemon 上下文，保留 Docker；daemon 自举也
仍需 Docker。线上压测和默认启用切流需要单独验收，本项不代替这些证据。

## 本次验证记录

2026-09-08，macOS 相关回归（后台、恢复、daemon client）：94 passed / 5 skipped。
本次 CLI 源码交叉编译为 Linux arm64，在既有 `blade-agent:test-base` 本地隔离容器
以 `--network none` 运行完整新增用例：20 passed，0.59 秒；其中包含真实进程闭环。
代码和测试目录只读挂载，未使用或修改运行中的业务容器，也没有部署/发版。

线上 review 的 login profile 问题修复后，新增 argv 与普通 command 两条协议回归，
包括歧义拒绝、prepare 清理、取消以及 profile 隔离。Go daemon 包全量通过
（macOS 使用 canonical 短路径 `TMPDIR=/private/tmp/bgd`，避开已有路径断言限制）。
Linux 离线容器新增完整回归 21 passed / 0.67 秒，覆盖启动文件有输出和无限阻塞。

## 驻留进程的切换前提

已核对实际刷新链，不能把“二进制已替换”当作“运行中的 daemon 已更新”：

- `docker.py` 非缓存 `_ensure_persistent_container` 会先注入 CLI，再调用
  `_ensure_daemon_started`；但健康容器缓存快路径直接返回，不走这段。
- `_docker_file_daemon.py` 的 `_ensure_daemon_started` 遇 ready 集合直接跳过；
  真正 `_start_daemon_process` 才会按 pid 文件停止旧进程、清理 socket 并启动新 CLI。
  `_ensure_daemon` 对既有 socket ping 成功也会复用，不检查协议能力。
- 本项恢复 `_adopt_container` 只缓存容器，不会触发 CLI 安装/daemon 刷新。
- `upgrade_rpc.go::applyUpgrade` 要求 clientCfg.Backend/Key；sandbox 的
  `blade daemon --sock` 是 listen 模式，没有该配置，因此不能使用 upgrade_apply
  的 connect 模式交接升级。

交付时须先安装包含 argv 支持的新 CLI，再在排空前台 RPC 的维护窗口重启对应
驻留 daemon，或确认走过完整冷初始化启动新进程；最后用实际 argv 控制调用验收。
不能只验证 ping、只替换文件，或假定重启 Python 必然刷新所有恢复路径。
本项没有自动终止运行中任务的升级逻辑；维护操作需要另行部署授权。
