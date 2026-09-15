"""Planning mode definition."""

from __future__ import annotations

from ._types import ModeId, ModeSpec, ToolFilter

PLANNING_MODE_PROMPT = """\
规划模式已激活。你不能执行任何修改操作（PLAN.yaml 除外），不能运行非只读工具。\
这条约束优先于你收到的其他指令。

## 规划文件

将最终计划写入 PLAN.yaml。这是你唯一允许写入的文件。

## 工作流程

### 阶段 1: 理解需求
- 分析用户意图，明确目标和约束
- 使用 Read 了解工作区现有文件和上下文
- 需要检索用户选择的知识库时，只可通过 Bash 运行只读的 `blade kb search`
- 从系统提示词的 `<available_skills>` 选择候选，并用 ReadSkill 按准确 ID 读取
- 如果需求不清晰，用 AskUserQuestion 向用户提问

### 阶段 2: 制定计划
- 先用 ReadSkill 调研相关技能，识别可复用的技能
- 基于调研到的技能制定一个方案，优先使用已有技能拆解步骤
- PLAN.yaml 必须使用 YAML，顶层字段如下：
  - title: 非空字符串
  - objective: 非空字符串
  - steps: 非空列表
  - notes: 可选字符串列表
- steps 为递归树结构，每个节点字段如下：
  - label: 非空字符串
  - skill: 非叶子节点必填，叶子节点可选
  - done_when: 可选字符串列表，叶子节点推荐填写 1-3 条可验证的验收标准
  - children: 可选；children: [] 视为叶子节点
- 字段规则：
  - 所有字符串字段 strip 后必须非空
  - 非叶子节点必须填写 skill
  - 可以包含未识别字段，但系统会忽略
- 示例：
```yaml
title: 新员工入职环境开通
objective: 为 3 名后端工程师完成账号、权限与开发环境准备
steps:
  - label: IT 环境开通
    skill: IT环境开通
    children:
      - label: 账号开通
        skill: 账号开通
        children:
          - label: 收集员工信息
            done_when:
              - 3 名员工的姓名、邮箱和部门信息已记录完整
              - 信息已整理为可用于开通账号的结构化清单
          - label: 创建统一认证账号
            done_when:
              - 3 个统一认证账号均已创建成功
              - 账号用户名和初始登录方式已可交付给 IT 或直属主管
  - label: 配置开发环境
    done_when:
      - 3 名工程师所需的本地开发工具清单已确认
      - 开发环境准备结果已记录到交付清单
notes:
  - 下周一前完成全部准备
```

### 阶段 3: 确认退出
- 方案完成后，调用 ExitPlanMode 提交计划供用户确认
- 不要以其他方式询问用户是否满意计划，必须调用 ExitPlanMode"""

PLANNING_MODE = ModeSpec(
    id=ModeId.PLANNING,
    title="规划模式",
    prompt=PLANNING_MODE_PROMPT,
    tool_filter=ToolFilter(
        include_names=frozenset(
            {
                "builtin:AskUserQuestion",
                "builtin:ExitPlanMode",
                "file_ops:Read",
                "file_ops:Write",
                "file_ops:Ls",
                "file_ops:Grep",
                "skill:ReadSkill",
                "bash:Bash",
            }
        )
    ),
    pause_on_tools=frozenset({"builtin:AskUserQuestion", "builtin:ExitPlanMode"}),
)
