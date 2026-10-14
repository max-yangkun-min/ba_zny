# 设计

## 删除边界

`SessionManager.purge_persistent_user_workspace` 收口重置及匿名环境删除两条调用链。用专用清理函数替换 `shutil.rmtree`，读取当前进程 `/proc/self/mountinfo`，识别包括同设备 bind mount 在内的所有挂载点。解码空格、反斜杠等八进制转义，不按「共享」名称猜测挂载边界。Linux 读取失败直接抛错。

从 HOME 开始，通过目录 fd 递归清理；不跟随软链接，遇到嵌套挂载停止进入，保留挂载及沿途父目录。额外检查设备号和 `is_mount()`。HOME 自身为挂载点时只清理其个人内容，保留 HOME 挂载。没有需保留的资源时仍删除空 HOME，由原重置流程重新创建。

返回值表示 HOME 存在且已完成清理，不要求 HOME 被删除。真实 IO 错误仍由原流程返回失败；不吞掉 EBUSY，不卸载挂载，不新增环境变量。两个现有调用方均使用 `asyncio.to_thread`，不会将递归 IO 搬入 event loop，非请求热路径。

运行时已有用户生命周期锁及 HOME 挂载重置 guard。该方案按清理开始时的挂载表工作，不承诺与管理员同时新增挂载的原子性；线上维护不得在重置过程中修改挂载。

Windows 不支持 Unix 目录 fd 标志，独立使用路径清理分支：不跟随软链接，保留 junction 等 reparse 资源及其父目录，HOME 自身为链接或 reparse point 时拒绝清理。该分支不改动 daemon 的能力与协议。补充修复后连同 CI 失败的鉴权单测复核，共 90 passed、1 skipped；Windows 分支使用移除 Unix 标志的 OS 对象验证，尚未在原生 Windows 主机运行。

## 无损容器恢复

现有 `restart_user_sandbox` 在存在更新镜像时，通过 `restart_docker_user_computer(recreate=True)` 只移除容器，不删除 HOME 卷、用户目录或共享挂载，然后用目标镜像重新创建。已有测试验证保留个人文件。

同镜像的普通重启走 `container.restart()`，不保证移除旧电脑镜像配置。因此管理员修复这类旧容器时，应先停止会话、核验用户及节点标签、核验 `/root` 的挂载源，并保留该 bind 目录或命名卷；停止并移除已确认的旧容器（不带 `-v`、不删目录），由下一次运行按当前配置重建。不能把「重建容器」解释成调用 `reset-computer`。本 PR 不在 Prepare 内自动强制移除运行中的容器，也不更改重启 API。

## 验证

- 独立 Docker 测试容器中，在同一 tmpfs 上建立真实 bind mount，公共目录写入哨兵，分别挂到当前用户深层目录和另一用户目录。连续清理两次后检查三处内容、挂载表不变及个人文件消失。
- 现有 Engine 重置测试补充保留共享挂载场景，验证 ResetResult 成功、HOME 注册保持、卷记录清理及重复重置。
- 单元回归覆盖软链接、挂载表读取失败、转义路径及保留挂载父目录。
- 运行持久 workspace、Engine 与匿名环境相关测试；不对生产用户执行重置。

实测结果：相关回归 88 passed、1 skipped（macOS 下的 Linux 专用解析单测）；真实 Docker bind mount 用例通过。另在隔离 Linux 容器中加载本分支源码、真实 Engine 与 FastAPI 路由，以真实共享 bind mount 执行两次 HTTP `POST /api/users/me/reset-computer`，均返回 200，个人文件消失、三处共享哨兵内容和 mountinfo 保持不变。该 HTTP 验证仅替换 Docker 容器删除及端口池外部边界，目录清理、Engine 和路由均执行真实代码；没有修改线上配置或用户数据。
