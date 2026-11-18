# 后台模型请求共用 runner 的凭据路径

## 为什么修

prodapp 的 beta.95 后台记忆任务出现 `authentication`。固定版本源码和离线探针确认：
普通后台模型请求使用 `_make_session_api_key_resolver`，得到的是沙盒调用 BA 的
`ba-purpose-v1.runtime.` 封装；该值没有解封就被当成模型 API key。正常 runner
通过 `model_request.resolve_user_model_profile` 取原始用户 PAT，两条策略因此分叉。

[原会话后台模型绑定设计](../261026-finalization-model-identity/design.md) 解决了模型与
用户身份错配。本次保留它要求的配对语义，在 server 注册处用统一模型 profile 取代
普通模型从 runtime resolver 注入 PAT 的路径，不改写历史记录。

## 选择

将原来仅处理个人模型的 `personal_models.session_llm` 移入 `model_request`，所有
server 后台模型请求都调用已有的 `resolve_user_model_profile(..., proxy=True)`。
标题、结果总结、runner finalization 和记忆提取/管理/去重共用 `_get_session_llm`
注册点，无须逐个调用方修补。

- `current_user` 继续使用共享 PAT store 和 `model_user_id`：匿名会话映射到创建者，
  清除旧 Authorization/用户头后补当前用户身份。
- `fixed_key`、`none` 沿用同一个 profile resolver 的既有策略，不取用户 PAT。
- 个人模型继续由 Go proxy 持有外发权限与真实密钥，Python 不改成直连。
- 统一 resolver 对未知的 `provider::model` 路由报不可用；已配置的平台 provider
  由解析结果的 `config_id` 确认，不能仅凭字符串含 `::` 当成个人模型，也不能将
  其他用户或已删除的个人模型静默回退到平台服务。runner 与后台共用这条判断。

使用已有的 `RuntimeLLMClient` 绑定一次解析得到的 profile 快照，再复用
`SessionScopedLLMClient` 固定 wire model 与当前用户身份。它不再取 runtime 凭据；
API key 仅由共享 profile resolver 决定。记忆调用携带的小写 `x-user-id`（匿名会话
可能是匿名身份）会按大小写不敏感规则被创建者身份替代，其他评估头保留，避免同时
发送创建者和匿名用户两个身份头。`ImageAssetLLMClient` 仍由 host 包装，图片上下文不变。

沙盒访问 BA 的 runtime 凭据封装及校验保留，不能为修模型请求全局删除 `seal`。
host 在没有 server 注入时的独立运行路径不变。不增加环境变量、HTTP 控制面或缓存。
所有当前异步后台消费者已在 `asyncio.to_thread` 中解析会话和凭据，本次不向 event
loop 增加同步 IO。

## 失败与验收

当前用户没有 PAT 时，共用 profile resolver 对公开调用仍返回原有 HTTP 409。
后台 adapter 将这个缺凭据结果转成 `ProviderLLMError(authentication, retryable=False)`，
沿 finalization 现有 503 分类和退避处理，避免 Go 把它误当“记忆暂未就绪”的 409。
本次不修改其他 409、队列状态或重试策略。

回归覆盖真实 Engine 的两种默认鉴权与三种选定模型鉴权、两名用户、记忆管理和提取；
生产 `create_app → init_deps` 注册验证普通/匿名会话使用同 runner profile，runtime
凭据仍封装，模型拿原始 PAT，调用方旧用户头不能覆盖权威身份，缺 PAT 可分类失败。
个人模型 Go proxy 和非所有者拒绝
回归随注册点迁移，明确平台 qualified route 与未知个人 route 的差别。

验证为默认离线的模型/服务边界替身，不代表真实网关请求或线上积压已恢复。本次不部署、
重启、刷新生产凭据、删除队列或主动重放任务；部署后的真实模型及积压消退需另行验收。
