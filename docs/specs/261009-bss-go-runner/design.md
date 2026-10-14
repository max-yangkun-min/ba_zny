# BSS Go Runner 接入

## 背景

开启 `BLADE_SANDBOX_SERVICE_ENABLED` 后，Python host 已经通过 BSS 管理沙盒，但主聊天执行循环在独立 Go Runner。旧的 `/internal/runner/prepare` 无条件序列化 Docker provider 字段；BSS provider 没有这些字段，因此准备请求返回 500。仅修复序列化仍不够，Go Runner 的命令和文件接口也不能再访问宿主 Docker 或本机文件挂载。

## 设计

- Python 向 Runner spec 提供 BSS sandbox identity：用户、镜像 tag 和 sandbox type，以及后台任务包装脚本在沙盒内的路径。服务地址与 token 通过 Runner 进程环境提供；token 不进入 RunSpec 持久历史。
- Go Runner 使用进程级共享 gRPC 连接调用 BSS Lifecycle、Exec 和 File 服务。Lifecycle 的 `EnsureRunning` 按用户复用持久沙盒；命令优先调用 `RunCommand` 的 daemon 快路径，不经过 Python 代理，也不需要 Docker socket。
- `Environment` 的命令、读写文件、文本分页、stat/list 和附件流都由同一个 BSS adapter 实现。workspace 文件仍校验根路径。Docker provider 的本机挂载 spec 路径保持独立。
- BSS 当前的文件流协议不带大小摘要；Runner 将流暂存到临时文件并计算 SHA-256，以满足既有附件读取接口，不把整个文件常驻内存。
- `BgBash` 的 Go 执行器不能假设旧 Docker provider 挂载的 `/var/blade/_bg_wrapper.sh` 存在。准备 BSS RunSpec 时把同一份脚本放入 OS 用户共享目录，并传递沙盒内路径；普通 Docker sandbox 继续使用现有挂载路径。会话恢复时刷新该路径，避免部署升级后使用旧脚本。

## 验收

- 普通 Docker sandbox 与 daemon runtime 的既有路径不变。
- BSS spec 准备成功，Runner 可以执行命令并完成文件读写、目录查询、文本分页和附件流。
- BSS 会话的 `BgBash` 能启动最小命令和开发服务器，完成状态、日志可由 `blade bg` 查询；沙盒重建后仍可用。
- 真实 55 部署需分别确认 `/internal/runner/prepare` 成功及 BSS gRPC 冒烟。模型网关是否可用单独判断，不作为 BSS 传输验收条件。
