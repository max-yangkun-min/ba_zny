# 实施计划

- [x] 1. skill_registry.py — Canonical ID 基础设施
  - 新增 `canonical_to_disk()` 和 `disk_to_canonical()` 模块级函数
  - `SkillMeta` 新增 `skill_id` 字段
  - `_scan()` 中构建 `skill_id`，同时以 `skill_id`、`name`、`dir_name` 三个 key 注册
  - 新增 `_resolve_name()` 方法，`has()/get()` 使用规范化查找
  - `download_skill()` 和 `resolve_skill()` 中新下载使用 `canonical_to_disk()`
  - `resolve_skill()` 缓存查找兼容旧 `__` 和新 `____` 两种目录
  - _需求：2, 5_

- [x] 2. engine.py — 本地 skills 注入 system prompt
  - 新增 `_sync_builtin_skills()`：每次 chat 时覆盖更新 builtin skills
  - 新增 `_build_local_skills_prompt(session_dir)` 函数，生成 `<available_skills>` XML
  - `_get_session_local_skills()` 返回 `skill_id`、`title`、`description`、`path`
  - `chat()` 中删除 `_LOCAL_SKILLS_INJECTED_MARKER` 相关逻辑，改为 system prompt 动态注入
  - 保留 `_REMOTE_SKILLS_SEARCHED_MARKER`（远程搜索仍拼到 user message）
  - `_build_skills_reminder()` 只处理 remote skills（删除 local 部分）
  - 旧会话兼容：构建历史时清洗旧 local skills reminder
  - _需求：1, 2, 4_

- [x] 3. executor/fork.py — 子 agent 也拼入 available_skills
  - `make_fork_impl()` 接受 `local_skills_prompt` 参数
  - 子 agent system prompt 末尾追加 available_skills
  - _需求：1_

- [x] 4. executor/tools.py — 工具层统一 canonical ID
  - `SearchSkills_impl` 返回 `skill_id`（canonical ID）
  - `GetSkillContent_impl` 返回 `skill_id` + `title` 双字段
  - `GetSkillContent_impl` not found 时列出所有本地可用技能（上限 30）
  - 删除 `_get_local_develop_skills()` 和 `_get_local_develop_skill_content()`，统一走 session skill 扫描
  - `_find_skill_md_file()` 补充 COMMAND.md
  - `build_skill_tree()` 解析 `[[xxx]]` 时优先在当前 skill 的同 org 下查找
  - _需求：2, 3_

- [x] 5. 测试
  - `canonical_to_disk()` / `disk_to_canonical()` 单元测试
  - `_resolve_name()` 单元测试（canonical ID / name / dir_name 均能命中）
  - system prompt → GetSkillContent 闭环集成测试
  - not found 提示集成测试
  - _需求：1, 2, 3, 4, 5_
