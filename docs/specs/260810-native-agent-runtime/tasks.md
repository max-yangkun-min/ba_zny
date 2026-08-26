# Native Agent Runtime 实施计划

> 状态：待需求与设计评审

- [ ] 1. 确认产品边界
  - 确认 Native Agent 是新建会话还是也支持显式分支
  - 确认项目绑定执行节点、会话绑定 Runtime 的关系
  - 确认审批策略和 Web 展示方式
  - _需求：1、2、3、7_

- [ ] 2. 建立 Runtime 数据模型
  - 新增 daemon instance 下的 Agent Runtime 持久化模型
  - 设计 Runtime 状态、能力和非敏感诊断字段
  - 为旧 session binding 提供 Blade Agent 默认回退
  - _需求：1、5、7_

- [ ] 3. 扩展 daemon 发现协议
  - 启动时探测 Codex
  - 扩展 `connected` 可选字段
  - 增加 Runtime 变更上报
  - 验证老服务端和老 daemon 的基础连接兼容
  - _需求：1、5、6_

- [ ] 4. 增加服务端 Runtime 查询与校验
  - 扩展 daemon 实例 REST 响应
  - 校验 Runtime 所属 daemon、用户、在线状态和工作目录
  - 同步 REST 类型、agent-client 和 Python SDK payload
  - _需求：1、3、5、7_

- [ ] 5. 抽象 daemon Native Agent RPC
  - 定义 `native_session_start`、`input`、`cancel`、`approval`、`close`
  - 定义 invocation ID、seq、规范化事件和终止幂等规则
  - 保持现有基础 RPC 不变
  - _需求：2、4、6_

- [ ] 6. 实现 Codex Adapter
  - 启动和回收 Codex App Server
  - 实现 initialize、thread/start、thread/resume、turn/start
  - 转换文本、思考、工具、审批、usage 和终止事件
  - 加入超时、取消、stderr 截断和进程组清理
  - _需求：2、4、6、7_

- [ ] 7. 接入服务端 NativeAgentCoordinator
  - 在 `chat:send` 进入 BA agent-loop 前按 session binding 分流
  - 实现 Native invocation 状态机和同会话并发保护
  - 接入停止、取消、daemon 离线和恢复
  - 确保 Blade Agent 路径不变
  - _需求：2、4、5、6_

- [ ] 8. 接入统一历史和流式投影
  - 持久化规范化 Native Agent 事件
  - 接入 Socket.IO 实时事件和 REST 历史
  - 同步内置 Web、agent-react 和 agent-client
  - _需求：2、4_

- [ ] 9. 完成 Native Runtime 选择界面
  - 展示执行节点和节点上的 Runtime
  - 区分 Blade Agent / 本机智能体
  - 展示工作目录、在线状态和审批策略
  - 老 daemon 不显示 Native 选项
  - _需求：1、2、3、7_

- [ ] 10. 完成离线、恢复和兼容测试
  - fake Codex App Server 集成测试
  - 新服务端 + 老 daemon
  - 老服务端 + 新 daemon
  - daemon / server / provider 重启
  - 流式与历史一致性
  - Windows / Unix 路径
  - _需求：4、5、6_

- [ ] 11. 灰度发布和观测
  - 增加 Runtime 发现、Native 启动、审批、取消、恢复和失败指标
  - 增加 provider / daemon / runtime / session 关联日志
  - 默认关闭 Native Agent，按用户或环境开启
  - 观察资源、断线、重复执行和历史投影问题
  - _需求：4、6、7_
