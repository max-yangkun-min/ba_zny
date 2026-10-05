# 配置、凭据与首次信任（#3307）

| 数据 | 所有者与读取方式 | 更新后行为 |
| --- | --- | --- |
| 全局配置 | 组织管理员写，网关解密；普通用户只看配置是否齐全 | revision 增长；dispatcher/Host 等对应新进程就绪后再调用 |
| 个人配置 | 当前用户读写；secret 只返回已填写指示 | revision 增长，登录状态恢复；插件下次按 user+revision 重登 |
| 登录过期 | 仅 isError + 标准 auth meta 更新当前用户 | 并发旧凭据失败用 revision 条件更新，避免覆盖重新填写后的状态 |
| 主密钥与签名私钥 | 网关 /app/data/plugin-secrets，0600，目录0700 | 与数据库一起备份；已有密文却缺 key 时提示恢复备份 |
| Host 信任 | 独立 /app/data/plugin-control，目录0700 | 仅公钥与清单凭据；Host 只读挂载，插件 uid 无权读取 |

新增表不改变旧表；镜像回滚保留新表和密钥。升级不自动迁移旧 Home 配置，用户重新填写。配置请求不启动沙盒；包准备仍复用已有安装通道。schema 和字段声明在离线条件解析，错误消息不包含用户提交值。网关重启重新读取密钥和数据库；重启期间调用按已有请求取消机制结束，插件进程的恢复与在途退出由 #3308 负责。

HTTP/stdio 启动使用全局 env，个人凭据仅逐次注入。stdio 沙盒 root 可读全局 env，需要向沙盒代码保密的组织 key 使用托管 HTTP。OAuth、旧 Home 自动迁移、daemon 适配不在本项范围。

## 调用侧接线

`pluginconfig.New(ctx, db, SecretsDir, ControlDir)` 由网关创建。`LoadContract(packageRoot)` 读取已授权的当前包，`Identity{OrgID, UserID}` 由网关身份链提供。`LoadInvocationConfig(ctx, identity, pluginID, contract)` 返回 `GlobalRevision`、`PersonalRevision`、`GlobalEnv`、`Credentials`、`AuthStatus`。返回值仅留在调用内存，个人字段进入 `_meta["cn.com.bladeai.agent/credentials"]`，revision 与可信身份逐次注入；dispatcher 在全局 revision 就绪前等待该插件进程，不能复用旧 key。`MarkAuthFailure` 接受本次个人 revision，仅标准 auth meta + isError 更新 expired。`AuthStatuses` 是不解密的目录/Context 查询。

公共配置端点沿用会话所有权检查，`?scope=personal|global` 指定表单；默认 personal。普通用户请求 global 返回403。`expected_revision` 为字符串；null表示接受当前状态，但每次提交仍用数据库 CAS 防止字段丢失。未提交字段保留，remove明确清除，null是合法值。目录返回业务登录状态，配置接口返回 secret 的已填写指示。所有浏览器请求走 BladeClient。

Python 仅保留安装包获取和激活摘要适配，不写凭据。Go 公共配置请求复用 Python 的 Hub 包缓存（不是 Python 配置门面）；调用热路径直接由 Go dispatcher 读取包与数据库，#3302接管。配置声明支持包内引用并发送展开后的 schema，离线解析；全局与个人混合声明的跨范围根级条件校验暂不支持，要求作者把条件放在各范围自己的对象字段内，声明错误显示422，避免给用户无法独立填写的表单。

组织以当前登录令牌在身份服务返回的成员归属为准。配置操作每次核验并只在变化时更新 users.org_id，不把缓存当成永久权限。身份查询仅在配置表单冷路径，不进入聊天首屏或工具调用；dispatcher也必须从当前授权身份构造Identity。离开组织后共享配置不可读写；无组织账号可准备免配置插件、填写只含个人字段的插件。密钥故障也不阻断免配置插件准备。

镜像声明插件密钥与控制目录持久卷。部署使用 README 的命名卷挂载，替换容器保留同一卷；密钥与数据库配套备份。Host只读挂控制卷，不挂私钥卷。不新增环境变量。
