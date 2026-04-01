# 需求文档

## 简介

修复 builtin skills 未注入 LLM 上下文的问题（#260），并改进技能搜索结果的格式和标注。

## 目标输出示例

### 首条消息 + 自动搜索触发（有 remote 结果）

```xml
<system-reminder>
<skills>
  <skill name="技能A" source="local">技能A的描述</skill>
  <skill name="技能B" source="remote">技能B的描述</skill>
</skills>
<instructions>
- local 技能已在本地，可直接使用
- remote 技能需要先调用 GetSkillContent 下载到本地后再使用
- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户
- 如果结果不相关，可忽略此提醒
</instructions>
</system-reminder>
```

### 首条消息 + 自动搜索未触发（"你好"等短消息）

```xml
<system-reminder>
<skills>
  <skill name="技能A" source="local">技能A的描述</skill>
</skills>
</system-reminder>
```

### 后续消息首次触发自动搜索（local 已在首条消息注入过）

```xml
<system-reminder>
<skills>
  <skill name="技能B" source="remote">技能B的描述</skill>
</skills>
<instructions>
- remote 技能需要先调用 GetSkillContent 下载到本地后再使用
- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户
- 如果结果不相关，可忽略此提醒
</instructions>
</system-reminder>
```

### session 无本地技能 + 自动搜索未触发

不注入任何 reminder。

### local 已注入 + remote 已搜索过

不注入任何 reminder。

## 注入去重逻辑

两个独立标记、两个独立去重判断：

| 消息 | local 已注入？ | remote 已搜索？ | 注入内容 |
|------|-------------|--------------|---------|
| "你好" | 否 → 注入 | 未触发 | 只有 local skills |
| "帮我分析数据" | 已注入，跳过 | 否 → 触发搜索 | 只有 remote results + instructions |
| "继续" | 已注入 | 已搜索 | 无 |

## 需求

### 需求 1 - 首条消息注入 local skills

**用户故事：** 作为 LLM，我想要在首次对话中看到本地可用的技能列表，以便我知道有哪些技能可以直接使用。

#### 验收标准

1. 当用户发送 session 首条消息时，系统应该将 session 级别 `.agent/skills/` 目录下的所有技能（包括 builtin skills）以 XML 格式注入到用户消息末尾的 `<system-reminder>` 中
2. 当 session 无本地技能时，不注入
3. 后续消息不再重复注入 local skills（通过对话历史中的标记去重）

### 需求 2 - 自动搜索结果改为 XML 格式并标注来源

**用户故事：** 作为 LLM，我想要在搜索结果中清楚区分哪些技能是本地已有的、哪些是远程的，以便我知道如何获取和使用它们。

#### 验收标准

1. 当自动搜索触发时，系统应该将远程搜索结果以 XML 格式（`<skill name="..." source="remote">`）注入 reminder
2. 如果是首条消息且同时触发自动搜索，local 和 remote 结果合并到同一个 reminder 中
3. 当搜索结果包含 remote 技能时，reminder 应该包含 `<instructions>` 说明使用方式
4. remote 搜索去重独立于 local 注入：对话历史中已有 remote 搜索标记时，不再重复搜索

### 需求 3 - 移除旧格式标记

**用户故事：** 作为系统，我需要用新的标记替代旧的 `[auto-skill-search]` 和序号列表格式。

#### 验收标准

1. 新 reminder 不包含 `[auto-skill-search]` 文本和 `查询：` 行
2. 使用新的 XML 标记进行去重判断
