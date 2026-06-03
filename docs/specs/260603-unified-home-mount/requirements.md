# 需求文档：统一用户 home 挂载

## 背景

Blade OS 新增了用户级文件管理器（PR #70），每个用户有独立目录 `/opt/box/files/users/{user_id}/`。blade-agent 需要适配，让沙盒容器直接挂载用户文件目录作为 `$HOME`，实现用户文件的持久化和跨会话共享。

## 关键决策

- **D-01**：容器 `$HOME` 统一改为 `/home`，bind mount blade-os 用户目录
- **D-02**：不再区分 persistent/temporary 容器挂载逻辑——所有会话共享同一个用户 home，通过 working_dir 区分模式（云电脑 = `/home`，非云电脑 = `/home/.blade/sessions/{session_id}`）
- **D-03**：去掉 `/root` named volume（`blade-home-{user_id}`），baked AGENTS.md 改为容器启动时从镜像层复制到 `/home/.blade/AGENTS.md`
- **D-04**：blade-os 内部 user_id（自增整数）通过调 blade-os API 获取，映射 oauth sub → user_id → 文件路径
- **D-05**：精简环境变量——`WORKSPACE_PATH` 硬编码默认值，`BLADE_AGENT_HOST_DIR` 等仅在嵌套容器场景保留，不作为常规配置项

## 验收标准

### 提示词正确性（最高优先级，直接影响 agent 行为）

1. LLM 系统提示词中所有路径引用从 `/workspace` 更新为 `/home`（或 `/home/.blade/sessions/{id}`）
2. `{{ workspace_dir }}` 模板变量在沙盒模式下注入实际 working_dir，不再硬编码 `/workspace`
3. `_build_cwd_info()` 展示的 cwd 与容器内实际 `pwd` 一致
4. `_build_skills_prompt()` 中技能路径用 `/home/...` 前缀
5. blade-cli SKILL.md 示例路径更新
6. workspace tree 注入基于实际 working_dir
7. compaction archive hint 中的相对路径在新目录结构下仍有效

### 挂载与运行时

8. 云电脑模式会话：容器内 `$HOME=/home`，`pwd=/home`，用户可在 blade-os 文件管理器看到 agent 创建的文件
9. 非云电脑模式会话：容器内 `$HOME=/home`，`pwd=/home/.blade/sessions/{session_id}`，session 工作目录在文件管理器中不可见（隐藏目录）
10. baked AGENTS.md 在容器启动后可正常读取（从 `/home/.blade/AGENTS.md`）
11. pip/npm 缓存落在 `/home` 下，跨会话持久
12. 文件工具（Read/Write/Ls/Grep）在新路径结构下正常工作
13. 重置用户电脑功能仍正常工作（清理 blade-os 用户目录下的 `.blade/` 内容）

### 环境变量

14. 不新增任何环境变量；`WORKSPACE_PATH` 可选但有合理默认值
