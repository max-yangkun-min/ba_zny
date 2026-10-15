# PA 用户显示名贯通

关联 #3638，基线 d616fc3ad。一次 PR 修复 BA 身份输出及 PA 资料消费，不修改登录账号或用户 ID。

BA PAT 与 Cookie `/api/auth/me` 当前将 username 直接返回为 display_name；SDK me serializer 在声明没有 name 时也跳过数据库 display_name。认证落库时 name 缺失或为空不更新已有显示名，显式修改数据库资料的语义保持原样。BA 提供唯一 resolve_display_name，统一处理空白并按可信声明 name、用户资料 display_name、preferred_username、登录账号顺序选择。PAT/Cookie me、SDK 序列化、SDK 授权页/换码、扩展授权页/换码/刷新均消费它，删除重复选择函数。沿用原鉴权、授权和凭证，Cookie 认证将已有 User.display_name 保留在 AuthenticatedUser 中，不新增查询或 IO，不增加 Python event loop 热路径负担。

PA 引入 ProfileService，复用已存在的 2 秒 BA 身份查询，成功时只更新当前 owner 的显示名和头像，资料不变不写入；绝不通过 saveUser 回写读取前的旧 token。失败保留登录和缓存资料，权限按既有策略返回 false。登录完成后刷新，`/api/auth/me` 返回并保存同一资料，旧登录用户刷新页面即可修复左下角。

邮件身份查询与新邮件准备在 EmailService 的统一 identity 入口刷新资料，主助手、后台任务、tRPC 与工具均覆盖，不依赖页面打开。助手邮箱地址始终不变。外部查询完成后重新执行既有取消/重置 guard，再持久化待投递邮件，避免新增 await 扩大生命周期缺口。已经冻结的邮件重试不刷新 From 或幂等键，不改写已发邮件。

验证包括经过真实 provisioner 的 PAT/Cookie HTTP 路由、SDK serializer、SDK 授权/换码及扩展 refresh 的实际 HTTP 请求（声明名称、数据库名称及普通账号回退）、PA 新登录/已有登录、资料更新不改变 token、上游失败保持缓存、未打开页面发送邮件、名称变化后冻结重试不变。无真实邮件发送，不增加环境变量，不迁移 schema，不扩大管理员权限。
