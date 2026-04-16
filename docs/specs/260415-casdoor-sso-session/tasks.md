# 实施计划

- [x] 1. 补齐规划与文档
  - 创建 Ralph 上下文快照、PRD、test spec
  - 创建本次需求、设计、任务文档
  - _需求：需求 1、需求 2、需求 3_

- [x] 2. 调整 blade-agent 登录链路
  - 登录页增加单一 Casdoor provider 自动跳转
  - 本地 JWT 增加 168 小时过期
  - SessionMiddleware 显式设置 604800 秒
  - _需求：需求 1、需求 2、需求 3_

- [x] 3. 调整 skill_registry 登录链路
  - 登录页增加单一 Casdoor provider 自动跳转
  - 本地 JWT 增加 168 小时过期
  - SessionMiddleware 显式设置 604800 秒
  - _需求：需求 1、需求 2、需求 3_

- [x] 4. 补充回归验证
  - 更新后端认证测试
  - 补自动跳转相关前端测试或等价验证
  - _需求：需求 1、需求 2、需求 3_
