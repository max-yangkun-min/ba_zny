# BSS 切换全链路补验与修复

## 范围与来源

本修复独立基于 main `daaa92bd8`，承接已合并的 BSS 所有权切换 PR #3171，关联 #3635 与 #3452，不依赖连接器 PR #3494。实机证据来自 226 的连接器集成环境（运行代码 `615a970bb`）；拆分后基于最新 main 重新执行自动回归。核对范围为 Go runner 与保留 Python 入口、SDK 文件 API、Hub Skill、上传、编辑器测试、资源变更、MCP、浏览器代理、后台与临时容器。验收只操作专用会话、合成连接器和临时容器，不调用业务写入，不重置用户云电脑。

## 已复现问题

1. OS 升级时 BSS HTTP 面板改绑 Docker 网桥，BA 仍配置 loopback 地址，浏览器 health/tabs 返回 502。属于部署配置遗漏，修正 226 的 `BLADE_SERVICE_SANDBOX_PANEL_URL`，保留 gRPC/metrics loopback 绑定及服务鉴权。
2. `skills:upload` 和旧上传别名只同步 daemon；成功事件发出时，BSS ReadFile 仍报文件缺失。
3. Skill 编辑器 create/reset 测试会话只复制 BA 侧文件，BSS 会话路径不可读。
4. 资源对账变更回调只同步 daemon。按调用者与消费者核对后，一并接入同一运行时发布方法。
5. 实际 lazy background 查询返回 404，而同路径公网 REST 正常：生产 Go 监听器没有开发 fallback，内部平台桥错误沿用该配置，Python 保留路由无法到达。为带签名、凭据及会话 ACL 的私有平台桥单独接入保留 Python worker，不启用公网 fallback。
6. 应用 CLI 已落盘且 PATH 已传入，但 BSS 的命令 daemon 启动 login shell 时 `/etc/profile` 重置 PATH。Go 与 Python 的 BSS 适配器用仅通过环境传递的临时别名保留请求 PATH，在 shell 启动后恢复并移除别名；不把环境值拼进进程参数，不修改桌面 daemon 的行为。

## MCP daemon 认证与就绪

真实 BSS beta.7 启动 TCP daemon 时未持有 BA 的容器派生令牌，CLI 正确拒绝无令牌启动，导致 stdio 目录准备失败。BA 在 BSS 确认容器和宿主端口后，以共享服务密钥派生该容器的令牌，经已有且带服务鉴权的 BSS Exec.Start 环境传递给 daemon；不传主密钥、不把令牌放入命令参数或用户文件。CLI 在启动时消费并移除令牌，业务子进程不继承它。

在执行 MCP 调用之前探测认证 ping；已有 listener 拒绝认证时直接报错，无 listener 才启动并等就绪。Docker 发布端口可以先接受 TCP 再立即断开，这种响应不算 daemon ready。容器发现、生命周期、端口发布仍归 BSS；Bash 与文件操作继续使用 BSS RPC。回归覆盖环境传令牌、真实 TCP ping 鉴权、重复绑定不重复启动、拒绝认证不替换 listener、端口代理短连接。

## 实现

SkillUseService 公开 `sync_session_skills(session_id)`，复用上一轮 BSS 指纹、锁和 reconcile/push，同时保留已有 daemon 回调。Hub use/update 在 MCP 入口权限准备后调用它；有运行时绑定的 sandbox 上传在成功事件前调用它，推送失败返回可重传的 503。

编辑器两个同步 FastAPI 入口运行在 AnyIO worker；其技能复制 helper 通过 `anyio.from_thread.run` 回到所属事件循环等待同一发布方法，不在新事件循环复用 gRPC channel。资源变更复用该方法，仍保留插件的 daemon 发布隔离。无需每次 Go Read/Bash 增加 Python 往返，不引入状态表、轮询服务或新文件协议。指纹与打包继续在线程中执行，不增加 event loop 上的目录 IO。

## 验收方法

| 链路 | 实际验收方式 |
| --- | --- |
| Go 执行与文件适配 | 交叉编译现有 TestSandboxServiceLive，到 226 连接真实 BSS；写入、读取、stat、list、分页文本、文件流、命令输出 |
| 文件 SDK API | 中文/空格路径、读写、重命名、复制、嵌套 multipart 二进制、ZIP 内容逐字节比对、分享和删除 |
| Skill | Hub use/update、会话上传与旧别名、编辑器创建与重置后立即 BSS ReadFile，校验正文和参考文件 |
| 资源变化 | 真实 app 组合回调与 BSS provider 的回归，确保发布后的 tar 含新增文件 |
| MCP/连接器 | 无外网的合成 stdio MCP；发现、连接、工具目录、两个会话调用、verify、断开、清除测试包 |
| BSS exec | 临时容器内 cwd/env、流式 Start/Attach、超时与信号后无延迟副作用、PTY SendInput、重复 EnsureTemporary、RemoveTemporary，默认用户容器 ID 不变 |
| 浏览器 | BA health/tabs、测试页创建、WebSocket 镜像，测试页归属隔离和清理 |
| 真聊天 | Socket.IO 发起，只操作专用工作区，核对实际 Read/Write/Edit/Grep/Bash/BgBash 结果和持久历史 |

测试与部署记录保存在本次 226 验收目录，结论按实测结果记录。分机部署及需要用户完成的第三方登录不由同机接口测试代替。

聊天验收必须检查最终答复精确等于约定标记，并检查实际工具输出。不能用包含匹配：模型报告“标记未达成”也会包含标记。后台结果核对实际 logs/status 返回和 REST 持久结果，CLI 核对真实输出与退出码；替代读取成功不算原查询入口通过。
