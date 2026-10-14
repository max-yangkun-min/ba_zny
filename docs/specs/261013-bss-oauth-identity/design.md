# BA 与 BSS 的用户身份和工作区

## 目标

OAuth sub 是 Blade 全家桶跨服务的用户身份。BA 的 `User.id` 是 BA 内部会话和缓存的关联键；新用户通常与 sub 相同，但已有绑定或 ID 冲突时可能不同。两者不能互相代用。

## 身份与文件路径

1. BA 登录后保存已验证的 OAuth sub 与本地 `User.id` 的绑定。会话继续保存 BA 本地 ID。
2. BA 用绑定的 sub 请求 OS `/api/v1/internal/resolve-user`。OS 返回内部数字 ID，并保证 `/opt/box/files/users/{os_user_id}` 已建立。BA 把这个目录登记为该本地用户的 home；会话工作区在它下面，沙盒内路径以 `/root` 开头。
3. BA 用同一个 sub 请求 BSS，包括创建、技能同步、重置、重启、升级和浏览器镜像代理。BSS 再向 OS 解析该 sub，并将同一个宿主机目录挂载到 `/root`。

因此，当 BA 本地 ID 与 sub 不同时，BA 文件面板中的工作区和 BSS 沙盒 `/root` 中的工作区仍是同一份 OS 文件。OS 数字 ID 仅用于宿主机目录名，不传给 BSS 作为用户身份。

这一结论依赖 BSS 能访问 OS 和同一份宿主机文件系统。全家桶部署器自动配置并挂载用户文件目录；直接在宿主机启动 BSS 进程时，提供 `BLADE_SERVICE_OS_URL` 与 `BLADE_OS_SERVICE_TOKEN` 即可启用统一目录 `/opt/box/files/users`。BSS 没有 OS 地址时会使用独立 Docker volume；BA 无法从现有 gRPC 响应确认挂载来源，因此该部署不满足文件共享验收条件。当前本地未纳入版本控制的 BSS `run/config.yaml` 没有 OS 地址，联调前还需为 BSS 进程提供上述变量。

## 失败边界

用户沙盒已由 BSS 承载。BSS 配置存在时，BA 缺少 OS 地址、OAuth 绑定或 OS 用户目录均应明确失败，不得退回 BA 本地 `workspace/users/{ba_user_id}`。本地/mock 环境未配置 BSS 时保留现有本地目录语义，便于独立测试。

## 验证

- 本地 ID 与 sub 不相同：OS home 查询和 BSS 请求都使用 sub；会话仍使用本地 ID。
- 浏览器镜像地址使用 sub。
- 缺少 OS 配置或 OAuth 绑定时不创建用户沙盒，也不登记本地目录作为权威 home。
