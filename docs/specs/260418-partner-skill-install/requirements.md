---
name: 合作伙伴 Skill 直注入协议
date: 2026-04-18
status: 待设计
---

# 需求文档：合作伙伴 Skill 直注入协议

## 简介

在已有的 `_meta.ui`（工具可视化 iframe）和 `_meta.bridge`（嵌入式双向通信）协议基础上，新增一条 `installSkill` 指令，让合作伙伴可以**直接把写好的 skill 文本内容注入到当前 session 的 `.agent/skills/` 目录**，而不是让智能体去 Skill Registry 里搜索。

这套协议双向对称，同时支持：
- **场景 A**：外部 host 页面嵌入 blade-agent iframe，host 向 agent 推送 skill
- **场景 B**：blade-agent 页面内嵌第三方 iframe（`_meta.ui` 渲染的工具卡片/预览），第三方 iframe 向父页推送 skill

## 用户故事

**作为合作伙伴开发者**，我想要在自己的页面里通过一条 postMessage 指令把预先写好的 skill 注入到当前 session，**以便**用户无需离开流程就能获得我定义的能力，并且我可以在我的页面迭代时随时热更新 skill 内容。

**作为 blade-agent 终端用户**，我希望合作伙伴推送的 skill 在下一轮对话立即生效，并在会话历史中留下"此处安装了 X 技能"的可回放痕迹。

## 验收标准

### 需求 1 - 协议指令

1. 当 host 页面或子 iframe 向 blade-agent 页面 postMessage `{ __bladeBridge: true, action: "installSkill", payload: { name, files } }` 时，前端 **应该** 将其作为合法指令识别并调用后端 API。
2. 当 `name` 不匹配 `^[a-z0-9-]+____[a-z0-9-]+$` 时，后端 **应该** 返回 422 拒绝写盘。（D-02）
3. 当 `files` 中不包含 `path === "SKILL.md"` 的条目时，后端 **应该** 返回 422 拒绝写盘。（D-03）
4. 当任意 `files[].path` 包含绝对路径、`..`、或指向符号链接时，后端 **应该** 返回 422 拒绝写盘。（D-03）

### 需求 2 - 写盘与生效

1. 当校验通过时，后端 **应该** 将 `files` 写入 `{session_workspace}/.agent/skills/{name}/`，采用**原子替换**（先写 staging 目录、成功后再一次性替换旧目录）：中途任何失败都必须完整保留旧 skill，不能出现"写到一半"的损坏状态（D-04）。
2. 当写盘成功后，下一轮 LLM 调用前 **应该** 能通过 `get_session_skills(session_dir)` 扫描到新 skill（依赖现有机制，D-??）。
3. 当写盘成功后，后端 **应该** emit 一条 `loop:tool_bridge` 事件，kind 为 `installSkill`，data 包含 `{ name, file_count }`，使得流式与历史回放均能呈现 tool_bridge block（D-08）。

### 需求 3 - 载荷能力与信任模型

1. 允许 `files` 中包含 `tools.py`、`scripts/*` 等可执行 Python 文件，不做沙箱隔离（合作伙伴受信，D-05）。
2. 不对 postMessage 的 origin 做白名单校验，不弹窗二次确认（D-09）。
3. 单次调用的总文件大小暂不设硬性上限，如后续出现滥用再补（D-09）。

### 需求 4 - 文档与 Agent 可发现性

1. `docs/embed-bridge-protocol.md` **应该** 新增 `installSkill` 章节，描述载荷格式、命名规则、幂等语义。
2. `_skill_editor_guide/docs/partner-skill-install.md`（新建）**应该** 详细说明协议（面向了解高级用法的 agent / 开发者）。（D-10a）
3. `_skill_editor_guide/SKILL.md` 末尾 **应该** 新增一行指引，告知读者该协议的存在并指向 docs 子文件。（D-10b）

## 关键决策

| ID | 决策 | 理由 |
|---|---|---|
| D-01 | 新增统一 action `installSkill`，双向物理通道共用相同 payload schema | 减少心智负担，协议对称 |
| D-02 | `name` 强制 `org____skill` 结构 | 天然 org 隔离，防止合作伙伴互相覆盖 |
| D-03 | `files[].path` 禁止 `..` / 绝对路径；必须含 `SKILL.md` | 防 path traversal；确保 skill 最小可用 |
| D-04 | 同名 skill 采用 staging + 原子替换 | 幂等热更新；任何中途失败都保留旧版本（回应 PR review） |
| D-05 | 允许 `tools.py` 可执行代码，不沙箱 | 合作伙伴受信 |
| D-06 | 双物理通道：现有 host→agent 监听器 + 新增父页监听子 iframe | 覆盖 `_meta.bridge`、`_meta.ui` 两种嵌入拓扑 |
| D-07 | 前端收到指令走 HTTP `POST /api/sessions/{sid}/skills/install` | 与现有写操作风格一致，socket.io 仅做广播 |
| D-08 | 安装成功 emit `loop:tool_bridge` 事件生成 tool_bridge block | 复用现有历史/回放基础设施 |
| D-09 | 不做 origin 白名单、不做确认弹窗、不限大小 | 合作伙伴受信；延后到出现问题再加 |
| D-10a | 详细协议文档放 `_skill_editor_guide/docs/partner-skill-install.md` | 高级用法，单独成文不污染主 SKILL.md |
| D-10b | `_skill_editor_guide/SKILL.md` 末尾指引一句 | 保持 agent 可发现性 |
