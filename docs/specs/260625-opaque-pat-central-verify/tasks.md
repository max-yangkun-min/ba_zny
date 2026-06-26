# 实施计划

- [x] 1. 更新依赖与配置
  - 升级 `blade-auth-client`
  - 删除示例配置中的 `pat.signing_secret`
  - 确认 `oauth.internal_endpoint` 指向 blade-oauth
  - _需求：1, 3_

- [x] 2. 适配主动签发或透传 PAT 的调用点
  - 保持用户身份一致
  - mock 模式使用 `mock_pat()`
  - 失败时快速返回错误
  - _需求：2, 4_

- [x] 3. 补充测试
  - 覆盖 PAT 鉴权链路
  - 覆盖无 `pat.signing_secret` 配置
  - 覆盖中心化校验失败路径
  - _需求：1, 3, 4_
