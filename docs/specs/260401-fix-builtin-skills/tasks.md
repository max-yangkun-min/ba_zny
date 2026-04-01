# 实施计划

- [x] 1. 新增 `_get_session_local_skills()` 和 `_parse_session_skill_meta()`
  - 在 `engine.py` 中新增 `_parse_session_skill_meta(skill_dir)` 返回 `(name, description)`，复用 `skill_registry._extract_skill_meta_from_content`
  - 新增 `_get_session_local_skills(session_dir)` 扫描 `.agent/skills/` 返回 `list[dict]`
  - 只识别含 `SKILL.md`/`COMMAND.md` 的一级子目录，按目录名排序，按 name 去重
  - _需求：需求 1_

- [x] 2. 重写 reminder 构建和去重逻辑
  - 删除 `_AUTO_SKILL_SEARCH_MARKER`、`_build_auto_skill_search_reminder()`、`_conversation_log_has_auto_skill_search_reminder()`、`_history_has_auto_skill_search_reminder()`
  - 新增 `_LOCAL_SKILLS_INJECTED_MARKER` 和 `_REMOTE_SKILLS_SEARCHED_MARKER`（HTML 注释标记）
  - 新增 `_has_marker_in_log(conv_log, marker)` 通用去重检查
  - 新增 `_build_skills_reminder(local_skills, remote_skills)` 生成 XML 格式 reminder
  - _需求：需求 2、需求 3_

- [x] 3. 修改 `chat()` 方法的注入逻辑
  - 用新的两阶段去重+注入逻辑替换旧的单一自动搜索逻辑
  - 确保 local 和 remote 独立去重，可合并到同一个 reminder
  - _需求：需求 1、需求 2、需求 3_

- [x] 4. 同步更新测试文件
  - 更新 `tests/test_auto_skill_reminder.py` 中的导入和测试用例
  - 覆盖：纯 local、纯 remote、混合、空、去重、XML 转义
  - _需求：需求 1、需求 2、需求 3_
