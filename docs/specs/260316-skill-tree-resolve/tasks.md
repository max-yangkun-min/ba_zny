# 实施计划

- [ ] 1. 在 `SkillRegistry` 中新增 `build_skill_tree` 方法
  - 解析 `[[...]]` 引用，按出现顺序去重
  - 递归展开，visited 集合检测循环
  - 返回层级编号的多行字符串
  - _需求：需求 1_

- [ ] 2. 修改 `get_skill_content_impl` 添加 `skill_tree` 字段
  - 调用 `build_skill_tree`，非空时加入 JSON 响应
  - _需求：需求 1_

- [ ] 3. 编写单元测试
  - 无引用、单层、多层、循环引用四种场景
  - _需求：需求 1_
