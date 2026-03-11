/**
 * Mock data for Plan UI development.
 *
 * Simulates a complete plan flow:
 *   user message → assistant calls plan tool → planner sub-loop
 *   (search_skills + get_skill_content) → plan result → assistant follow-up
 */
import type { ChatMessage } from "@agent/core"

export const PLAN_MOCK_SESSION_ID = "plan-dev-mock"

/**
 * Complete message sequence representing a finished plan flow.
 */
export const planMockMessages: ChatMessage[] = [
  // 1. User request
  {
    role: "user",
    content:
      "下周一有 3 个后端工程师入职，帮我把他们的系统账号和开发环境都搞定。他们在用户增长组，按标准后端工程师权限来就行。",
    timestamp: "2026-03-06T03:49:03.981Z",
    entry_id: "user-1",
    loop_name: "root",
  },

  // 2. Assistant decides to call plan tool
  {
    role: "assistant",
    content:
      "我来帮您规划一下这个入职流程。3个后端工程师的账号开通和开发环境配置需要协调多个技能，让我先制定执行计划。\n",
    timestamp: "2026-03-06T03:49:24.483Z",
    entry_id: "assistant-1",
    loop_name: "root",
    tool_calls: [
      {
        id: "call_plan_1",
        name: "plan",
        arguments: JSON.stringify({
          intent:
            "为3个后端工程师办理入职系统账号和开发环境配置。他们将在下周一（2026-03-09）入职，属于用户增长组，需要标准后端工程师权限。需要完成：系统账号创建、权限分配、开发环境配置（包括代码仓库权限、CI/CD配置、本地开发工具链等）",
        }),
        status: "done",
        result: [
          "执行计划已生成并写入 PLAN.md，内容已通过系统直接展示给用户。",
          "匹配技能: IT环境开通, 账号开通, 开发环境配置",
        ].join("\n"),
      },
    ],
  },

  // 3. Planner sub-loop: first turn — search for skills
  {
    role: "assistant",
    content: "我来帮你完成这个任务。首先需要收集相关的 skill 信息。\n",
    timestamp: "2026-03-06T03:49:26.000Z",
    entry_id: "planner-1",
    loop_name: "planner",
    tool_calls: [
      {
        id: "call_search_1",
        name: "search_skills",
        arguments: JSON.stringify({ query: "入职 账号开通 IT 环境配置" }),
        status: "done",
        result: JSON.stringify([
          {
            name: "IT环境开通",
            description: "为新员工执行 IT 入职开通流程，包括系统账号创建、权限分配和开发环境配置。",
          },
          {
            name: "账号开通",
            description: "创建和管理系统账号，包括 LDAP/AD 账号、业务系统账号等。",
          },
          { name: "开发环境配置", description: "配置开发环境，包括代码仓库、CI/CD、工具链等。" },
          { name: "权限审批", description: "处理系统权限的申请、审批和变更流程。" },
          { name: "VPN配置", description: "为员工配置 VPN 连接，确保远程安全访问内部系统。" },
          { name: "邮箱开通", description: "创建企业邮箱账号，配置邮件组和分发列表。" },
        ]),
      },
    ],
  },

  // 4. Planner sub-loop: second turn — fetch skill details
  {
    role: "assistant",
    content: "",
    timestamp: "2026-03-06T03:49:30.000Z",
    entry_id: "planner-2",
    loop_name: "planner",
    tool_calls: [
      {
        id: "call_get_skill_1",
        name: "get_skill_content",
        arguments: JSON.stringify({ skill_name: "IT环境开通" }),
        status: "done",
        result: JSON.stringify({
          name: "IT环境开通",
          description: "为新员工执行 IT 入职开通流程",
          content:
            "# IT环境开通\n\n## 执行指南\n典型工作流：账号开通 → 开发环境配置\n\n引用技能：[[账号开通]]、[[开发环境配置]]",
        }),
      },
      {
        id: "call_get_skill_2",
        name: "get_skill_content",
        arguments: JSON.stringify({ skill_name: "账号开通" }),
        status: "done",
        result: JSON.stringify({
          name: "账号开通",
          description: "创建和管理系统账号",
          content:
            "# 账号开通\n\n## 步骤\n1. 收集员工信息\n2. 创建 LDAP/AD 账号\n3. 分配权限套餐\n4. 加入部门组\n5. 开通业务系统",
        }),
      },
      {
        id: "call_get_skill_3",
        name: "get_skill_content",
        arguments: JSON.stringify({ skill_name: "开发环境配置" }),
        status: "done",
        result: JSON.stringify({
          name: "开发环境配置",
          description: "配置开发环境",
          content:
            "# 开发环境配置\n\n## 步骤\n1. 代码仓库权限\n2. CI/CD pipeline\n3. 本地工具链\n4. 测试环境访问\n5. 环境就绪检查",
        }),
      },
    ],
  },

  // 5. Planner sub-loop: final turn — output plan
  {
    role: "assistant",
    content: [
      "基于收集的信息，我已经获取了三个核心 skills 的详细内容。",
      "根据 IT环境开通 skill 的编排指南，典型工作流是：**账号开通（必须首先）→ 开发环境配置**。",
      "",
      "---",
      "",
      "## 执行清单",
      "",
      "```markdown",
      "- [ ] [IT环境开通 - 整体编排] (IT环境开通)",
      "    - [ ] [账号开通 - 创建系统账号和权限分配] (账号开通)",
      "        - [ ] [收集3名后端工程师基本信息（姓名、邮箱、入职日期）] (无)",
      "        - [ ] [批量创建公司统一认证账号（LDAP/AD）] (无)",
      "        - [ ] [分配标准后端工程师权限套餐] (无)",
      "        - [ ] [将账号加入用户增长组（User Growth组）] (无)",
      "        - [ ] [开通业务系统账号（内部平台、监控、日志等）] (无)",
      "    - [ ] [开发环境配置 - 配置开发环境] (开发环境配置)",
      "        - [ ] [代码仓库权限配置（GitLab/GitHub 仓库访问）] (无)",
      "        - [ ] [CI/CD pipeline 权限配置] (无)",
      "        - [ ] [本地开发工具链配置（IDE、SDK、容器环境）] (无)",
      "        - [ ] [测试/预发布环境访问权限] (无)",
      "        - [ ] [配置验证 - 环境就绪检查] (无)",
      "```",
      "",
      "---",
      "",
      "### 说明",
      "",
      "1. **执行顺序**：遵循 skill 定义的典型工作流，先执行 `账号开通`，再执行 `开发环境配置`（前置依赖关系）",
      "2. **批量处理**：3名后端工程师同属用户增长组、同一角色（标准后端工程师），可以按角色模板批量开通",
      "3. **关键约束**：",
      "   - 入职日期：2026-03-09（下周一），需提前完成配置",
      "   - 权限级别：标准后端工程师权限",
      "   - 部门：用户增长组",
    ].join("\n"),
    timestamp: "2026-03-06T03:49:45.000Z",
    entry_id: "planner-3",
    loop_name: "planner",
  },
]
