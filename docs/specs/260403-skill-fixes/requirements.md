# 需求文档

## 简介

修复 skills 系统的多个问题：built-in skills 未持久注入上下文、技能命名 org/name 与 name 不一致导致查找失败、skill not found 缺乏有效提示、system reminder 中缺少技能路径信息。同时解决 issue #302（技能名称规范化以避免别名误判多技能）。

## 需求

### 需求 1 - Built-in skills 无条件注入上下文

**用户故事：** 作为智能体用户，我希望 built-in skills（如 Skill Registry 探索指南）始终出现在智能体的上下文中，以便智能体在任何对话轮次都能知道这些基础技能的存在。

#### 验收标准

1. 当 session 创建后，built-in skills 应该被复制到 `.agent/skills/` 目录（现有逻辑保持不变）
2. 当智能体处理任何消息时，built-in skills 应该无条件出现在 system reminder 中，不受 `local_injected` marker 的限制
3. 当 local skills 已经注入过（marker 存在）时，built-in skills 仍然应该单独注入
4. Built-in skills 的注入不应导致上下文膨胀（不应在每轮历史中重复持久化）

### 需求 2 - 统一技能命名为 canonical ID（org/name 格式）

**用户故事：** 作为智能体用户，我希望技能系统使用统一的 canonical ID 格式（org/name），以便智能体在任何环节（reminder、搜索、获取）都能用同一个名称找到技能。

#### 验收标准

1. 所有面向 LLM 的技能标识（system reminder、SearchSkills 返回、GetSkillContent 返回）统一使用 `org/name` 格式
2. 技能磁盘目录名统一使用 `____`（四下划线）分隔 org 和 name，现有 `__`（双下划线）格式需要兼容读取
3. SkillRegistry 的 `has()/get()` 能够接受 canonical ID（org/name）并正确解析
4. frontmatter 中的 `name` 保留为人类可读标题（title），与 canonical ID 分离

### 需求 3 - Skill not found 时列出所有本地技能

**用户故事：** 作为智能体，当我尝试获取一个技能但找不到时，我希望看到所有可用的本地技能列表，以便我能从中选择正确的技能名称。

#### 验收标准

1. 当 GetSkillContent 查找技能失败时，错误信息应该包含所有本地可用技能的 canonical ID 列表
2. 当本地技能列表为空时，错误信息应该提示用户使用 SearchSkills 从远程搜索

### 需求 4 - System reminder 中展示技能文件路径

**用户故事：** 作为智能体，我希望在 system reminder 的技能列表中看到每个技能的文件路径，以便我能直接定位到技能所在的文件夹。

#### 验收标准

1. 当 system reminder 展示本地技能列表时，每个技能元素应该包含 `path` 属性，指向技能的 SKILL.md 或 COMMAND.md 所在目录
2. 路径应该使用相对于 session 目录的相对路径（如 `.agent/skills/ships____航母编队/`）

### 需求 5 - 技能名称规范化避免别名误判（Closes #302）

**用户故事：** 作为系统，在检测对话中使用了哪些技能时，我需要将不同形式的技能名称（别名 vs canonical ID vs frontmatter name）规范化为同一标识，以避免同一技能被误判为多个不同技能。

#### 验收标准

1. 需求 2 中建立的 canonical ID 体系应该使得名称规范化成为可能
2. 具体的 `detect_skill_from_messages` 改造在本次范围外，但 canonical ID 的转换工具函数应该可被外部调用
