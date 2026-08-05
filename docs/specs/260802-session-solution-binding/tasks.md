# 实施计划

- [x] 1. 建立 SolutionIdentity 领域模型与不变量
  - 实现 `SolutionRef`、`SessionSolutionIdentity` 和统一 codec。
  - 明确 manifest ID、package name 与正式来源的边界。
  - _需求：1_

- [x] 2. 改造会话持久化与一次性迁移
  - 新增单一 `solution_identity_json`，原子读写 `solution_id` 与 `source_ref`。
  - 迁移 builtin、可证明 Hub、snapshot-only 和旧目录副本。
  - 保留 `solution_id` 兼容投影但禁止作为来源判断。
  - _需求：1、5_

- [x] 3. 收敛 Engine 创建与恢复命令
  - 用判别联合替代互斥可选参数。
  - Hub 新会话每次请求下载并固化快照；内置直接读取镜像。
  - replay/import/草稿使用 snapshot input。
  - _需求：2、3、4_

- [x] 4. 固化会话 Skill 生命周期
  - 创建时校验并复制 imported skill。
  - 重启恢复只依赖会话 Skill 快照，并对损坏给出明确错误。
  - _需求：7_

- [x] 5. 迁移 Server 与后台入口
  - REST/Socket 边界统一转换输入。
  - 覆盖 Agent Board、Prod Agent、replay、session/project import。
  - 项目归档在写记录前完成正式 ref 迁移或明确拒绝。
  - _需求：4、5、6_

- [x] 6. 保持 SDK 与 Web 无感
  - 保留现有 JS/Python SDK 调用签名。
  - SessionInfo 同时返回结构化 ref 与 manifest ID 兼容投影。
  - 统一 Hub ID URL 编解码和会话路由。
  - _需求：3、6_

- [x] 7. 收敛筛选与完整运行快照
  - 用结构化 filter 区分正式来源和 manifest ID 兼容查询。
  - replay 原子复制 Solution 与 Skill 快照，缺失时明确拒绝。
  - 迁移失败保留旧身份，不允许退化为默认方案。
  - _需求：4、5、6、7_

- [x] 8. 统一快照恢复与已有会话重绑定
  - builtin、Hub、临时方案的 replay/import 统一使用运行快照输入。
  - Skill 完整性校验覆盖 imported、local、private 三种来源。
  - Studio reset 暂存并校验全部持久状态后再更新 identity，失败回滚。
  - _需求：3、4、7_

- [x] 9. 收口完整运行快照派生边界
  - Engine 提供唯一完整快照读取 API，统一校验 Solution identity、BizRole 与 Skill 树。
  - replay、会话/项目导出和 Solution App 派生会话迁移到该 API。
  - 内置会话在首次恢复、replay 和导入时原子升级当前 Prompt 与平台托管 Skill；严格导出拒绝升级后仍不完整的内容。
  - _需求：4、5、7_

- [ ] 10. 定向验证、PR review 与合并
  - 按 identity、创建、恢复、导入、Skill、路由、SDK 分组运行定向测试。
  - 运行 Ruff、Pyright、Web lint/typecheck 和 SDK API 检查。
  - 验证暂存目录失败回收、严格导出和 Web 判别式方案选择。
  - 推送后由 CI 跑全量测试，并继续 babysit 到 squash merge。
  - _需求：1-7_
