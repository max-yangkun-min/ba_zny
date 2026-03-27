# 实施计划

- [x] 1. 补充恢复 ACR 双推的 spec 文档
  - 编写 requirements、design、tasks
  - 明确凭据必须通过 GitHub Secrets 注入
  - _需求：1, 2, 3_

- [x] 2. 更新镜像 workflow
  - 恢复阿里云 registry 元数据与登录步骤
  - 配置 GHCR + ACR 双推 tag
  - 增加 ACR secrets 前置校验
  - _需求：1, 2_

- [ ] 3. 验证 workflow 改动
  - 检查 YAML 结构与变量引用
  - 在平台侧补齐 secrets 后执行一次手动构建验证
  - _需求：1, 2, 3_
