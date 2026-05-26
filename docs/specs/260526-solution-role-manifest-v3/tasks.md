# 实施计划

- [x] 1. 实现 v3 manifest 和 role 模型
  - 扩展 `BizRole` / `BizRoleManifest`
  - 增加 `role.yaml` 解析和 v3 校验
  - _需求：1_

- [x] 2. 实现 role 级技能同步
  - 支持 `local_skills`
  - 支持 role 级 `imported_skills`
  - v3 禁止 role 私有 `skills/`
  - _需求：2_

- [x] 3. 迁移内置 Solution
  - 迁移 `skill_editor`
  - 迁移 `software_factory`
  - _需求：1, 2_

- [x] 4. 补充验证
  - 更新单元测试
  - 运行相关 pytest
  - _需求：1, 2_
