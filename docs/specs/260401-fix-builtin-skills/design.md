# 技术设计

## 架构概览

所有改动集中在 `core/src/blade_agent/core/engine.py` 的消息注入逻辑，以及同步更新测试文件。

## 修改文件清单

- `core/src/blade_agent/core/engine.py` — 注入逻辑重写
- `tests/test_auto_skill_reminder.py` — 测试同步更新

## 详细设计

### 1. 新增 `_get_session_local_skills()` 函数

从 session 的 `.agent/skills/` 目录扫描本地技能，返回 `list[dict]`（包含 `name` 和 `description`）。

- 只识别含 `SKILL.md` 或 `COMMAND.md` 的一级子目录
- 排序使用 `sorted(skills_dir.iterdir(), key=lambda p: p.name)` 确保稳定
- frontmatter 解析复用 `skill_registry._extract_skill_meta_from_content()`，避免解析逻辑分叉
- 按 name 去重（同名技能只保留第一个）

### 2. 拆分 reminder 构建函数

删除 `_build_auto_skill_search_reminder()`，替换为：

**`_build_skills_reminder(local_skills, remote_skills)`**：
- 输入：`local_skills: list[dict]`（`{name, description}`）和 `remote_skills: list[dict]`
- 两个列表都为空时返回 `None`
- XML 中 name/description 使用 `html.escape()` 转义
- 有 remote 时追加 `<instructions>` 块
- 输出格式见 requirements.md 中的示例

### 3. 去重标记

使用独特的不可能在用户消息中出现的标记：

```python
_LOCAL_SKILLS_INJECTED_MARKER = "<!-- blade:local-skills-injected -->"
_REMOTE_SKILLS_SEARCHED_MARKER = "<!-- blade:remote-skills-searched -->"
```

这两个 HTML 注释标记嵌入 `<system-reminder>` 内部，对 LLM 不可见但可用于历史文本匹配。

去重检查函数：
- `_has_marker_in_log(conv_log, marker)` — 通用标记检查函数

### 4. 修改 `chat()` 方法中的注入逻辑

```python
# 1. 检查去重状态
local_injected = _has_marker_in_log(conv_log, _LOCAL_SKILLS_INJECTED_MARKER)
remote_searched = _has_marker_in_log(conv_log, _REMOTE_SKILLS_SEARCHED_MARKER)

# 2. 收集 local skills（如果未注入过）
local_skills = []
if not local_injected:
    local_skills = _get_session_local_skills(session_dir)

# 3. 收集 remote skills（如果自动搜索触发且未搜索过）
remote_skills = []
if not remote_searched and _should_auto_search_skills(message):
    results = self._registry.search(query, top_k=5)
    remote_skills = [
        {"name": s.name, "description": s.description[:120]}
        for s in results if not s.local
    ]

# 4. 构建并注入 reminder
reminder = _build_skills_reminder(local_skills, remote_skills)
if reminder:
    transformed_message = _append_message_reminder(message, reminder)
```

### 5. 删除旧代码

- `_AUTO_SKILL_SEARCH_MARKER` 常量
- `_build_auto_skill_search_reminder()` 函数
- `_conversation_log_has_auto_skill_search_reminder()` 函数
- `_history_has_auto_skill_search_reminder()` 函数（确认无其他引用后删除）

### 6. 测试同步

`tests/test_auto_skill_reminder.py` 需同步更新：
- 导入新函数名替换旧函数名
- 测试用例覆盖：纯 local、纯 remote、混合、空、去重
- 验证 XML 格式输出和标记嵌入

## 测试策略

- `_build_skills_reminder`：各种组合的输入输出
- `_get_session_local_skills`：目录结构边界（空目录、无 SKILL.md、嵌套目录）
- `_has_marker_in_log`：标记存在/不存在
- `chat()` 集成：去重逻辑的多轮对话场景

## 安全考虑

- skill name 和 description 中的 XML 特殊字符使用 `html.escape()` 转义
