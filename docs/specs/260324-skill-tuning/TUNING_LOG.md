# MiniMax M2.5 + blade-agent 调优记录

## 目标
跑通 `_通用作战筹划` 五步骤（125 个可用工具）

## 迭代记录

### 基线 (Test 1) — 16% 覆盖率
- 默认系统提示词 + `skill_id=default/_通用作战筹划`
- 步骤一子智能体调了 23 个工具（用了 CHILD_SYSTEM_PROMPT）
- 步骤二到五的子智能体 0 个工具调用（只有 ListSkillTools 对主技能，发现没工具就放弃）

**根因**: 步骤二到五绑定了主技能 ID，子智能体只检查了主技能的工具（为空），没有深入子技能

### Test 2 — 0% 覆盖率（倒退）
- 改了 EXECUTOR 和 CHILD 提示词
- 主 agent 的 Agent 调用 `skill_id=""` → 用了 CHILD_GENERIC_SYSTEM_PROMPT（无工具指令）
- 子智能体虽然读了 6 个子技能内容，但没调任何工具

**根因**: CHILD_GENERIC_SYSTEM_PROMPT 完全没提到 ListSkillTools/RunSkillTool

### Test 3 — 64% 覆盖率 (80/125 工具) ⭐⭐⭐
- 关键改动: CHILD_GENERIC_SYSTEM_PROMPT 加入了和 CHILD_SYSTEM_PROMPT 一样的工具使用指令
- 5 个子智能体全部 spawn，全部调用了工具
- 步骤一到五都有工具覆盖

**缺失的 45 个工具原因**:
1. 子技能内的二级子技能未展开（如 `战场态势获取` → `战场全局概览获取`）
2. 部分 skill 的工具未全部调完（如 `我情分析` 10个工具只调了4个）
3. 深层 skill tree 工具遗漏

## 代码改动

### 1. SkillRegistry: org 前缀 fallback
- `fetch_remote_content` 和 `download_skill` 自动尝试 `default/` 前缀
- 修复了不带 org 时 404 的问题

### 2. .env: 127.0.0.1 替代 0.0.0.0
- httpx 对 0.0.0.0 的行为和 curl 不同，导致 502

### 3. SearchSkills 错误提示
- 搜索失败时返回 hint 引导使用 GetSkillContent

### 4. GetSkillContent 描述
- 描述中明确"当用户提到技能名称或 [[子技能名]] 引用时直接调用"

### 5. EXECUTOR_SYSTEM_PROMPT
- 加入"禁止编造数据"约束
- 强调 Agent 调用时 prompt 中必须列出子技能名

### 6. CHILD_SYSTEM_PROMPT
- 列出三个核心工具名和用法
- 明确工作流程: GetSkillContent → ListSkillTools → RunSkillTool
- 加入"禁止编造数据"和"禁止跳过"约束

### 7. CHILD_GENERIC_SYSTEM_PROMPT (关键突破)
- 从简单的"完成任务"改为和 CHILD_SYSTEM_PROMPT 一致的工具使用指令

## 下一步优化方向

1. **PostToolUse Hook 进度追踪** — RunSkillTool 返回后注入"已调用 3/8，剩余: xxx"
2. **GetSkillContent 返回富信息** — 自动列出工具编号和总数
3. **子智能体 max_turns 调整** — 确保有足够轮次完成所有工具
4. **Agent PostToolUse Hook** — 子智能体完成后提醒主 agent 继续下一步
