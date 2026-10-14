# BSS 切流后的调用兼容核对

依据 Blade OS 的《把 Sandbox 拆成一个独立服务》和《Sandbox Service 架构图》，BA 负责用户会话与技能内容，BSS 负责每用户容器的生命周期、文件与执行；OS 管理员和用户操作走 OS 沙盒管理。2026-10-08 的 55 已开启 `BLADE_SANDBOX_SERVICE_ENABLED=true`，两份设计文档中的“尚未切流”和“独立命名卷”属于历史状态。

## 已验证

- [x] 会话 skill：BA 的 `start-app`、`pocketbase` 位于共享用户目录的 `.blade/runtime/<session>/skills`，沙盒内同路径可读；BA provider 通过 BSS 文件接口读取两份说明成功。
- [x] 全局内置 skill：BA 按指纹推送到 BSS，沙盒 `/root/.agents/skills` 可读。
- [x] 项目路径：软件工厂使用 `/root/projects/<project>`，BA provider 在真实容器中执行 `pwd` 与读写技能成功；智能助手保留 `/root/智能助手工作空间/<session>`。
- [x] 容器复用：每次使用前经 BSS `EnsureRunning` 核对，避免空闲回收后沿用已停止容器 ID；按 `sandbox_type` 分别缓存容器，依赖安装和命令执行传同一个类型。
- [x] 后台任务：共享用户目录承载控制文件和日志，BSS exec 启动 wrapper；真实测试通过启动、PGID 身份探测、TERM 信号和完成结果读取。
- [x] BA 重启后后台任务：本地容器 ID 缓存为空时用 BSS 的稳定容器名探测和发信号，不因查询状态启动容器；55 上空缓存探测已验证。
- [x] Blade CLI 只读挂载：内容与所需执行权限已满足时不再对只读挂载尝试 `chmod`。

## 尚需完成才能宣称完整等价

- [x] BSS 文件面板目录下载：BSS 从容器实际 `/root` 挂载目录构造受限 ZIP，经 FileService 流式返回 BA；沿用 10,000 文件、512 MiB 限额并拒绝符号链接、路径越界和 `.blade`。BA Go 与 Python stub 均已同步 Archive RPC；55 上最终镜像的真实 ZIP 内容已核对；大目录与取消行为有单元保护，仍需独立分机验收。
- [x] 共享 OS 用户目录时，BSS 的 Reset 拒绝清空，面板从 `/api/capabilities` 读取能力并禁用按钮、解释原因，不再让用户确认后必然失败。
- [x] `appmirrord`：BSS default 容器发布 9224，BA 注入 appmirrord 与 computer CLI，宿主鉴权探活发现旧 token 时重启并刷新会话 token。55 上端口、鉴权 HTTP 200 和首次命令 token 均已验证。
- [x] BSS 没有 file-daemon 时，ExecService.Start 原生传递环境变量；BA 的 Docker Exec 回退不再把令牌拼进 shell 命令。55 上真实容器执行验证通过。
- [x] `browserd`：BA BSS 模式通过 provider 找容器端点；BSS 面板代理经服务凭证转发 HTTP/WebSocket，55 上 HTTP 200 与 WS 握手已验证。
- [x] 跨机镜像寻址：BA 的 browserd、appmirrord 代理和会话 token 登记走 BSS 面板代理；分机时可通过 `BLADE_SERVICE_SANDBOX_PANEL_URL` 指定 BSS 面板地址。55 为同机验证，分机网络与反代仍需实机验收。
- [ ] “重置云电脑”的产品语义仍需确定：只重建容器已由“重启”提供；若要清除部分个人文件，必须明确范围及确认文案，不能隐式清空 OS 用户目录。
- [ ] 对终端交互、技能 MCP、文件上传/分享和软件工厂发布做端到端回归；重点核对仍直接使用本机 Docker 的入口，不能只靠 provider 单测判断完成。
- [ ] 分机部署验证：BA、BSS、OS 对同一用户目录的挂载、权限和路径一致；OS 用户解析失败时不创建另一个孤立卷。
- [ ] 已运行的旧 default 容器若创建时未发布 9224，须在确认没有活跃任务后通过 OS 的“重启云电脑”重建容器；重建保留共享用户目录。55 上 `a58679bb-2ba2-400b-aed8-cabcf5f28069` 容器仍属此类，尚未中断该用户会话。
- [ ] 将文件/执行/技能/后台/生命周期的关键场景加入 55 冒烟清单，并在新 BSS 或 BA 镜像部署后执行。

## 镜像发版归属

见 BSS 仓库 `docs/specs/261008-sandbox-image-ownership/`。每用户沙盒镜像 `blade-sandbox` 与编排服务镜像 `blade-sandbox-service` 保留独立版本；发布入口迁移到 BSS 仓库的工作尚未执行，不创建新 tag。
