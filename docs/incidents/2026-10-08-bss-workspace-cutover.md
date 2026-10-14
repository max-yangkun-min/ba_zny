# BSS 切流后工作空间路径故障（55 开发机）

记录时间：2026-10-08 18:02 CST。观察会话：`2026-1008-1001-cjiz528h`，用户：`fa7ec9f1-cc39-4494-8ee5-25c91c61a720`。不记录访问令牌。

## 已确认故障

1. 会话内 `list_dir` 报 `daemon list_dir failed: lstat /root/智能助手工作空间/project-a140ca1206c6: no such file or directory`。BA 的 FileWatcher 同时记录该会话宿主机路径为 `/opt/box/files/users/5/projects/project-a140ca1206c6`。
2. 现场核查：BA 容器内上述项目目录存在；BSS 管理的用户容器内 `/root/智能助手工作空间/project-a140ca1206c6` 与 `/root/projects/project-a140ca1206c6` 均不存在。沙盒只挂载用户 `/root` 命名卷，BA 项目工作区没有投射到该卷或远端路径。会话技能目录 `/opt/blade/skills/session/2026-1008-1001-cjiz528h` 已存在，`start-app` 与 `pocketbase` 均可见，因此本次错误与先前技能缺失不是同一故障。
3. 较早会话的右侧文件树显示空白，但 CRM 项目文件仍在 BSS 用户数据卷；BA Go `WorkspaceFileHandlers.listDir` 对非 daemon 会话仍走本地 `Resolver.ListForUserWithHidden`。文件未丢失，浏览路径与执行路径不一致。
4. 代码路径进一步确认：`SandboxServiceProvider.root` 固定为 `/root`；BSS `BuildContainerSpec` 只挂用户 `/root` 卷、技能和 daemon 路径，没有 BA 的项目工作区 bind mount。BA 本地项目目录的存在不会自动使其出现在用户容器内。10:02:37 UTC 同一会话的新消息已由 BA 接受；截至 10:03 UTC，BA/BSS 仍健康，容器日志中尚无这轮的新错误记录。
5. 10:05 UTC 复查：BA 健康、BSS 运行中、用户容器仍运行；新一轮消息已接受，但容器日志未再输出该会话的工具结果或新异常。当前能确定的失败仍是上述工作区 `list_dir`；不能把没有日志当作这轮已经成功。
6. 10:06:10 UTC 捕获另一条独立错误：BA `engine.chat failed`，模型调用返回 HTTP 403 `AccountOverdueError`（上游提示账户欠费；请求 ID `0217914539700150a3079a058b707e59510a9e5fba8ef68cdbd49`）。该轮日志显示模型为 `bladeai/glm-5.3-flash`。这是模型上游账户状态问题，与 BSS 的工作区缺失分开处理；这轮对话因该错误失败，不能继续据此验证沙盒文件操作。
7. LLM Gateway 在 10:04:09、10:05:34、10:05:58、10:06:10 UTC 对同一用户和 `glm-5.3-flash` 均记录 `prompt=0 completion=0`，与上游拒绝请求的结果一致。

## 影响与待办

- 当前会话的工作区文件读取与命令执行无法依赖同一目录，创建应用、预览和右侧文件树可能继续失败或显示空白。
- 需统一 BA 会话工作区路径、BSS 用户沙盒挂载/文件服务路径，以及 BA Go 文件 API 的读取来源；随后用此会话验证 `list_dir`、写入、读取、文件树和应用预览。
- 55 当前服务：BA `sandboxsvc-dev`、BSS `dev`，用户沙盒镜像 `blade-sandbox:v0.0.33`。用户卷在升级后保留。此次记录没有执行重置或删除用户文件。

## 18:30 后续定位与修复

- 软件工厂创建项目的代码从沙盒 Home `/root` 拼出 `/root/projects/<项目>`；当前用户的 4 个项目记录也都用这一路径。普通智能助手默认会话才使用 `/root/智能助手工作空间/<会话 ID>`。Blade OS 文件管理器预置的“智能助手工作空间”目录不能证明软件工厂项目应嵌在其中。
- BSS 切流后，`SandboxServiceProvider.root` 固定为 `/root`，BA 的 `Sandbox` 路径包装将 `/root/projects/project-a140ca1206c6` 错拼为 `/root/智能助手工作空间/root/projects/project-a140ca1206c6`，该项目的 PocketBase 文件实际上落在错误的嵌套目录。由于 PocketBase 进程仍在该目录运行，现场只为规范路径 `/root/projects/project-a140ca1206c6` 建了指向原目录的兼容软链接，未移动或删除任何文件。
- BA provider 现在同时持有 BA 宿主机工作区和沙盒内规范工作目录，文件工具与命令统一使用后者；BSS 首次确保容器运行时创建该工作目录。BA Go 文件面板路由在 BSS 模式下通过 BSS FileService 读取用户容器，不再把本机空目录当作文件来源。文件上传、写入、删除、重命名、复制和分享均走 BSS；目录打包下载仍需单独实现跨机归档流，当前明确返回不支持。
- 55 已重新构建并重启 `box-ba` 和 `box-bss`，BA 健康检查为 200；部署容器内 `Sandbox.ls('.')` 列出该项目的 `.git`、`.pb`、`pb_data`、`pb_migrations`、`pb_public`。BA Go 的 BSS 文件客户端使用现场 token 和真实 FileService 完成 `ListDir` 集成验证；隔离临时目录的上传、重命名、复制、分享、读取、删除与重名拒绝测试通过，临时目录已清理。Python 49 个相关测试和 Go server 测试通过。
- 18:56 CST 已完成存储统一：BSS 通过 Blade OS 内部接口解析 OAuth sub，将 `/opt/box/files/users/<OS 用户 ID>` 绑定到沙盒 `/root`。旧 BSS 卷中两个用户的数据按项目规范路径迁入 OS 用户目录，同名文件保留 OS 现有内容；旧卷和 `/opt/box-deploy/backups/bss-home-cutover-20261008/` 归档均保留。测试用户沙盒的 `/root` 已确认是 `/opt/box/files/users/5` bind mount；沙盒写文件后 OS 可读，OS 删除后沙盒可见。BSS FileService 列出的非隐藏根目录现包含 `projects`、`文档`、`图片` 等 OS 目录。共享用户目录不可由沙盒 Reset 擦除，BSS 对该操作返回明确错误。LLM Gateway 账户欠费按用户要求不处理。
