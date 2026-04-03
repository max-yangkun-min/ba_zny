# 技术设计

## 架构概览

本地 skills 注入到 system prompt（每次 chat 动态重建），远程自动搜索结果仍拼到 user message。建立 canonical ID（org/name）统一命名。

### Canonical ID 模型

| 概念 | 格式 | 示例 | 用途 |
|------|------|------|------|
| **Canonical ID** | `org/name` | `ships/航母编队多轴反舰饱和打击` | 唯一标识 |
| **Title** | 自由文本 | `航母编队多轴反舰饱和打击` | frontmatter name |
| **Disk Name** | `org____name` | `ships____航母编队多轴反舰饱和打击` | 磁盘目录名 |

转换规则：
- `canonical_to_disk(id)`: `/` → `____`（只替换第一个）
- `disk_to_canonical(dir)`: `____` → `/`（只替换第一个）
- **不兼容旧 `__` 格式的反向转换**（`__` 存在歧义：`foo__bar` 可能是旧格式 `foo/bar` 也可能是合法目录名）。`resolve_skill()` 通过目录查找兼容旧 `__`，而非字符串转换

## 修改文件清单

| 文件 | 修改内容 |
|------|----------|
| `core/src/blade_agent/core/skill_registry.py` | 转换函数、SkillMeta 加 skill_id、`has()/get()` 规范化、统一新磁盘格式 |
| `core/src/blade_agent/core/engine.py` | 本地 skills 注入 system prompt、去掉 local marker、builtin 同步、path |
| `core/src/blade_agent/core/executor/tools.py` | 返回 canonical ID、not found 列出可用技能、合并 local_develop、COMMAND.md |
| `core/src/blade_agent/core/executor/fork.py` | 子 agent system prompt 也拼入 available_skills |

## 详细设计

### 1. skill_registry.py

#### 1.1 转换函数（模块级）

```python
_DISK_SEP = "____"

def canonical_to_disk(canonical_id: str) -> str:
    return canonical_id.replace("/", _DISK_SEP, 1)

def disk_to_canonical(dir_name: str) -> str:
    """只识别 ____ 四下划线。不处理旧 __ 格式（存在歧义）。"""
    if _DISK_SEP in dir_name:
        return dir_name.replace(_DISK_SEP, "/", 1)
    return dir_name
```

#### 1.2 SkillMeta 新增 skill_id

```python
class SkillMeta(BaseModel):
    skill_id: str = ""   # canonical ID (org/name)
    name: str            # frontmatter name（人类可读标题）
    dir_name: str
    description: str
    md_path: str = ""
    local: bool = True
```

`_scan()` 构建时：`skill_id = disk_to_canonical(dir_name)`。注册 key：`skill_id`、`name`、`dir_name` 三个。

#### 1.3 `has()/get()` 规范化

```python
def _resolve_name(self, name: str) -> str | None:
    if name in self._skills:
        return name
    canonical = disk_to_canonical(name)
    if canonical != name and canonical in self._skills:
        return canonical
    disk = canonical_to_disk(name)
    if disk != name and disk in self._skills:
        return disk
    for candidate in self._id_candidates(name):
        if candidate in self._skills:
            return candidate
    return None
```

#### 1.4 统一新磁盘格式

`download_skill()` 和 `resolve_skill()` 中新下载使用 `canonical_to_disk()`。

`resolve_skill()` 缓存查找时尝试两种目录名（兼容旧 `__` 落盘）：
```python
for flat in [canonical_to_disk(skill_name), skill_name.replace("/", "__")]:
    dest_skill_dir = dest_dir / flat
    # check SKILL.md / COMMAND.md ...
```

### 2. engine.py

#### 2.1 核心变更：本地 skills 注入 system prompt

删除 `_LOCAL_SKILLS_INJECTED_MARKER` 及相关逻辑。保留 `_REMOTE_SKILLS_SEARCHED_MARKER`。

在 `chat()` 中，构建 system prompt 时动态拼入本地 skills：

```python
# 1. 同步 builtin skills（每次 chat 都检查，确保旧 session 也能拿到最新 builtin）
_sync_builtin_skills(session_dir)

# 2. 扫描本地 skills，构建 prompt 片段
local_skills_prompt = _build_local_skills_prompt(session_dir)

# 3. system_prompt = EXECUTOR_SYSTEM_PROMPT + local_skills_prompt
system_prompt = EXECUTOR_SYSTEM_PROMPT
if local_skills_prompt:
    system_prompt += "\n\n" + local_skills_prompt
```

#### 2.2 `_sync_builtin_skills()` — 每次 chat 时同步 builtin

```python
def _sync_builtin_skills(session_dir: Path) -> None:
    """确保 session 中有最新版本的 builtin skills（覆盖旧版本）。"""
    builtin_dir = _resolve_builtin_skills_dir()
    if not builtin_dir:
        return
    target_dir = session_dir / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)
    for entry in builtin_dir.iterdir():
        if entry.is_dir() and not entry.name.startswith("."):
            dest = target_dir / entry.name
            # 始终覆盖，确保 builtin 内容是最新的
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(entry, dest)
```

#### 2.3 `_build_local_skills_prompt()` 格式

```xml

<available_skills>
Use GetSkillContent(skill_id) to load a skill's full content when the task matches its description.
  <skill id="builtin/skill-registry" path=".agent/skills/builtin____skill-registry/">引导智能体探索技能库</skill>
  <skill id="ships/航母编队多轴反舰饱和打击" path=".agent/skills/ships____航母编队多轴反舰饱和打击/">从态势感知到打击评估</skill>
</available_skills>
```

- `id`：canonical ID，直接可用于 GetSkillContent（不展示 title，避免 agent 用 title 去调用 GetSkillContent 导致找不到）
- `path`：相对于 session 目录

#### 2.4 远程搜索（保持不变）

`_build_skills_reminder()` 只处理 remote skills，仍拼到 user message，仍用 `_REMOTE_SKILLS_SEARCHED_MARKER`。

#### 2.5 旧会话兼容

构建历史上下文时，过滤掉旧 `_LOCAL_SKILLS_INJECTED_MARKER` 所在的 `<system-reminder><skills>` 块。因为本地 skills 现在从 system prompt 注入，旧历史中的 local skills reminder 是冗余的。具体做法：在 `conv_log.build_context()` 返回后，对 history 做一次清洗，去掉包含旧 local marker 的 system-reminder 片段。

### 3. executor/fork.py — 子 agent 也拼入 available_skills

`make_fork_impl()` 创建子 agent 时，将 `local_skills_prompt` 也拼到 `CHILD_SYSTEM_PROMPT` 末尾。这样子 agent 也知道有哪些技能可用。

传递方式：`make_fork_impl()` 接受新参数 `local_skills_prompt: str`，在构建子 agent system prompt 时追加。

### 4. executor/tools.py

#### 4.1 SearchSkills 返回 canonical ID

```python
results_list = [
    {"skill_id": s.skill_id or disk_to_canonical(s.dir_name), "title": s.name, "description": s.description[:100]}
    for s in results
]
```

#### 4.2 GetSkillContent not found 提示

列出本地可用技能，上限 30 个：

```python
all_local = sorted(set(
    [s.skill_id or s.name for s in registry.all_unique()]
    + _get_all_session_skill_ids(sandbox_root)
))[:30]
if all_local:
    return {"error": f"Skill '{skill_name}' not found", "available_skills": all_local}
else:
    return {"error": f"Skill '{skill_name}' not found", "hint": "本地无可用技能，请使用 SearchSkills 搜索"}
```

#### 4.3 合并 local_develop

删除 `_get_local_develop_skills()` 和 `_get_local_develop_skill_content()`。`local_develop____xxx` 目录通过 `disk_to_canonical()` 变为 `local_develop/xxx`，统一走 session skill 扫描和 registry 查找。

#### 4.4 `_find_skill_md_file()` 补充 COMMAND.md

```python
def _find_skill_md_file(skill_dir: Path) -> Path | None:
    for name in ("skill.md", "SKILL.md", "COMMAND.md"):
        p = skill_dir / name
        if p.is_file():
            return p
    return None
```

#### 4.5 GetSkillContent 返回结构

返回中 `name` 字段改为 `skill_id`（canonical ID），新增 `title` 字段：

```python
result = {
    "skill_id": meta.skill_id or disk_to_canonical(meta.dir_name),
    "title": meta.name,
    "description": meta.description,
    "content": content,
}
```

#### 4.6 Skill tree / `[[引用]]`

`[[子技能名]]` 引用格式不变（仍用 frontmatter name）。`build_skill_tree()` 解析 `[[xxx]]` 时，因为 `xxx` 通常不包含 org 前缀，需要优先在当前 skill 的同 org 下查找。例如当前 skill 是 `ships/航母编队多轴反舰饱和打击`，遇到 `[[态势感知]]` 时优先查找 `ships/态势感知`，未命中再 fallback 到全局 `_resolve_name("态势感知")`。Skill tree 输出中节点标识改为 `skill_id`。

## 测试策略

### 单元测试
- `canonical_to_disk()` / `disk_to_canonical()`：各种格式互转，确认 `__` 不被反向转换
- `SkillRegistry._resolve_name()`：canonical ID / name / dir_name 均能命中

### 集成测试（最关键）
- **System prompt → GetSkillContent 闭环**：从 `_build_local_skills_prompt()` 输出的 skill id 传给 `GetSkillContent_impl`，验证成功获取
- **旧 `__` 缓存兼容**：session 中已有 `org__name` 目录，`resolve_skill("org/name")` 仍能命中
- **旧会话清洗**：历史中包含旧 local marker 的消息，构建上下文后不含重复 skills 信息
- **fork 子 agent**：验证子 agent system prompt 包含 available_skills
- **not found 提示**：验证错误返回中包含 available_skills 列表（≤30 个）

## 安全考虑

- 路径使用相对路径，不泄露系统绝对路径
- `disk_to_canonical` 只识别 `____`，不处理有歧义的 `__`
- `_sync_builtin_skills` 只覆盖 `builtin____` 前缀目录，不影响其他 skills
