# 实施计划

- [x] 1. 增加并校验角色预加载配置
  - 稳定去重并限制在角色可见 Skill 内
  - 将配置写入和恢复自 session setup snapshot
  - _需求：1、2_

- [x] 2. 接入统一 Context 装配
  - 每个 Skill 生成独立 once contribution
  - 复用会话 Skill 快照并保留 catalog
  - _需求：2_

- [x] 3. 增加大小限制、错误 trace 与回归验证
  - _需求：1、2_
