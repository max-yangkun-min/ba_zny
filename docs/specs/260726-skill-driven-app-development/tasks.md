# 实施计划

- [x] 1. 建立一句话新应用的行为测试
  - 覆盖一次业务开始选择、范围确认前无实现动作
  - 覆盖需求展示后继续正式实现
  - _需求：1、6_

- [x] 2. 建立职责分离的 Skill 体系
  - 新增 `start-app` 和 `project-management`
  - 更新 `product-design`、`functional-test` 和 `agent_board`
  - 保持 Role Prompt 只负责路由
  - _需求：2、4_

- [x] 3. 调整 Factory V3 正式入口
  - 支持描述目标、文件夹和 Git 地址
  - 复用现有导入和 Session 创建链路
  - _需求：5_

- [x] 4. 验证真实实现和浏览器验收编排
  - 覆盖正常路径、异常路径、修复和回归
  - 使用受支持的 `blade ui --html/--url` 参数
  - _需求：3、6_

- [x] 5. 复用现有后台委派能力
  - 由 `agent_board` 封装现有 Kanban CLI
  - 不新增命令组、启动端点或通用状态机
  - _需求：4_

- [x] 6. 完成全量与全家桶验证
  - 运行 Python、Go、Web 测试
  - 回归后台委派、Git 创建和导入导出
  - _需求：5、6_
