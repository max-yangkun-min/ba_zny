# NPM SDK 自动连接与授权实施计划

- [x] 1. 建立 SDK 地址解析与服务探测能力
  - 将 `BladeClientOptions.baseUrl` 改为可选并增加 `port`
  - 实现浏览器默认地址推导、Node/SSR 错误和严格 URL 校验
  - 扩展 `/api/health` 服务标识与授权协议版本
  - 增加地址推导、非法配置、IPv6 和探测错误分类测试
  - _需求：1、2、6、8_

- [x] 2. 实现后端网页 SDK 授权存储
  - 增加 `sdk_authorization_tokens` ORM 模型
  - 增加 SQLite/PostgreSQL 通用的一次性 token store
  - 使用 hash 保存、原子条件更新消费和限量过期清理
  - 增加 PostgreSQL Alembic migration
  - 增加过期、重复消费和并发消费测试
  - _需求：3、4、8_

- [x] 3. 实现后端授权页面与兑换 API
  - 新增 `/api/auth/sdk/authorize` GET/POST
  - 复用现有登录跳转、用户信息和 PAT 确保逻辑
  - 实现 origin/state 绑定、允许/拒绝和安全 completion HTML
  - 新增 `/api/auth/sdk/token` 并返回 PAT 与用户摘要
  - 增加安全响应头、稳定错误 code 和非敏感日志
  - 覆盖未登录、确认、拒绝、错误绑定和 PAT 不可用测试
  - _需求：3、4、6、8_

- [x] 4. 实现 SDK 受管认证与持久化
  - 扩展 `AuthResource` 的 probe/restore/connect/disconnect/retry/subscribe API
  - 实现 localStorage、内存降级和自定义 storage 接口
  - 实现显式 Token 与受管 Token 的优先级和隔离
  - 在 Base URL 切换、401 和断开连接时正确清理连接状态
  - 覆盖存储隔离、Token 失效、显式 Token 和地址切换测试
  - _需求：1、3、5、6、8_

- [x] 5. 实现 popup 授权编排
  - 在用户手势内打开授权窗口
  - 校验窗口来源、source、state、协议 namespace 和版本
  - 处理弹窗拦截、关闭、拒绝、超时、并发登录和兑换失败
  - 授权成功后保存 Token、校验用户并重建 Socket
  - 增加完整 popup 消息与错误分支单元测试
  - _需求：3、4、5、6、8_

- [x] 6. 实现 React 连接入口和用户引导
  - 新增 `useBladeConnection`
  - 新增 `BladeConnectionButton`
  - 新增可编辑地址、检测、登录和诊断的 `BladeConnectionPanel`
  - 使用业务文案并支持样式与事件自定义
  - 增加主要状态和交互测试
  - _需求：2、3、5、6、7_

- [x] 7. 更新 SDK 文档与类型出口
  - 更新快速开始为零 Base URL、零 PAT 的浏览器示例
  - 补充手动地址、显式 PAT、Node/SSR、自定义存储和安全边界
  - 导出新增客户端 API、错误类型、Hook 和 React 组件
  - 更新 OpenAPI 类型或手写公共响应类型，确保构建产物完整
  - _需求：7_

- [x] 8. 完成验证与回归
  - 运行 SDK test、typecheck、build 和前端 lint
  - 运行后端授权相关 pytest、ruff 和 migration 检查
  - 验证现有 `new BladeClient({ baseUrl, token })` REST/Socket 行为
  - 验证真实浏览器 popup、刷新恢复、断开和地址切换流程
  - 更新本实施计划状态并记录验证结果
  - _需求：1-8_

- [ ] 9. 提交、创建 PR 并 babysit
  - 生成并执行中文规范提交
  - 推送功能分支并创建中文 PR
  - 持续监控 CI、Codex Review 和其他 reviewer 评论
  - 对每条评论先判断是否需要修改，再中文回复并 resolve thread
  - 修复真实问题并循环验证，直到审核通过或出现需用户决策的架构问题
  - _需求：1-8_

## 验证结果

- SDK：29 个测试文件、162 个测试通过；包级 typecheck、build 通过
- Web 工作区：Biome lint、全工作区 typecheck 通过
- 后端：授权、健康检查、OAuth、API Key 共 54 个相关测试通过；Ruff 检查通过
- 数据库：Alembic 唯一 head 为 `b2c3d4e5f6a7`
- 协议：自动地址、持久化恢复、popup 来源与 state 校验、一次性兑换、拒绝与弹窗拦截均有自动化覆盖
