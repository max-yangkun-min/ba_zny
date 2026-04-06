/**
 * Mock event sequences for Chat UI development.
 *
 * Each scenario is an array of MockEvent objects that simulates
 * the Socket.IO event stream by directly calling Zustand store methods.
 *
 * Access the dev page at /chat-dev
 */

export const MOCK_SESSION_ID = "chat-dev-mock"

/**
 * A single mock event that maps to a store method call.
 * `delay` is milliseconds to wait before executing this event.
 */
export type MockEvent =
  | { delay: number; type: "streaming:start" }
  | { delay: number; type: "streaming:stop" }
  | { delay: number; type: "user_message"; content: string }
  | { delay: number; type: "delta"; content: string; loopName?: string }
  | { delay: number; type: "reasoning_delta"; content: string; loopName?: string }
  | {
      delay: number
      type: "tool_call_created"
      id: string
      index: number
      name: string
      arguments: string
      loopName?: string
    }
  | {
      delay: number
      type: "tool_result"
      toolCallId: string
      name: string
      content: string
      loopName?: string
    }
  | {
      delay: number
      type: "response_done"
      content?: string
      reasoning?: string
      loopName?: string
      toolCalls?: { id: string; function: { name: string; arguments: string } }[]
    }
  | {
      delay: number
      type: "agent_start"
      loopName: string
      toolCallId: string
      description: string
    }
  | {
      delay: number
      type: "agent_end"
      loopName: string
      ok: boolean
      error?: string
    }
  | { delay: number; type: "error"; message: string }
  | { delay: number; type: "mark_interrupted" }
  | { delay: number; type: "planning_enter" }
  | { delay: number; type: "planning_exit" }

export interface MockScenarioDefinition {
  key: string
  label: string
  description: string
  group: string
  events: MockEvent[]
}

export interface MockScenarioGroup {
  key: string
  label: string
  scenarios: MockScenarioDefinition[]
}

function json(value: unknown) {
  return JSON.stringify(value)
}

function start(delay: number): MockEvent {
  return { delay, type: "streaming:start" }
}

function stop(delay: number): MockEvent {
  return { delay, type: "streaming:stop" }
}

function user(delay: number, content: string): MockEvent {
  return { delay, type: "user_message", content }
}

function delta(delay: number, content: string, loopName?: string): MockEvent {
  return { delay, type: "delta", content, loopName }
}

function reasoning(delay: number, content: string, loopName?: string): MockEvent {
  return { delay, type: "reasoning_delta", content, loopName }
}

function tool(
  delay: number,
  id: string,
  index: number,
  name: string,
  argumentsValue: unknown,
  loopName?: string,
): MockEvent {
  return {
    delay,
    type: "tool_call_created",
    id,
    index,
    name,
    arguments: typeof argumentsValue === "string" ? argumentsValue : json(argumentsValue),
    loopName,
  }
}

function toolCall(id: string, name: string, argumentsValue: unknown) {
  return {
    id,
    function: {
      name,
      arguments: typeof argumentsValue === "string" ? argumentsValue : json(argumentsValue),
    },
  }
}

function result(
  delay: number,
  toolCallId: string,
  name: string,
  content: string,
  loopName?: string,
): MockEvent {
  return { delay, type: "tool_result", toolCallId, name, content, loopName }
}

function done(
  delay: number,
  options: {
    content?: string
    reasoning?: string
    loopName?: string
    toolCalls?: { id: string; function: { name: string; arguments: string } }[]
  },
): MockEvent {
  return { delay, type: "response_done", ...options }
}

function agentStart(
  delay: number,
  loopName: string,
  toolCallId: string,
  description: string,
): MockEvent {
  return { delay, type: "agent_start", loopName, toolCallId, description }
}

function agentEnd(delay: number, loopName: string, ok: boolean): MockEvent {
  return { delay, type: "agent_end", loopName, ok }
}

function error(delay: number, message: string): MockEvent {
  return { delay, type: "error", message }
}

function interrupted(delay: number): MockEvent {
  return { delay, type: "mark_interrupted" }
}

// ─── 规划 → 执行 完整流程 ─────────────────────────────────

function planEnter(delay: number): MockEvent {
  return { delay, type: "planning_enter" }
}

function planExit(delay: number): MockEvent {
  return { delay, type: "planning_exit" }
}

const PLAN_YAML = [
  "title: 敌方舰队多轴打击方案",
  "objective: 制定针对敌方舰队的多轴饱和打击方案",
  "steps:",
  "  - label: 第一阶段：态势感知与威胁评估",
  "    skill: 航母编队多轴反舰饱和打击",
  "  - label: 第二阶段：弱点分析与目标优先级",
  "    skill: 敌弱点要害分析",
  "  - label: 第三阶段：火力打击规划",
  "    skill: 火力支援计划",
].join("\n")

/**
 * 场景 1：规划模式 → 执行模式
 *
 * 覆盖：planning_enter/exit、search_skills、get_skill_content、Write、
 * ExitPlanMode、第二轮用户发言（自动折叠）、Agent 子智能体、
 * run_skill_tool、Bash、FinishTask
 */
const scenarioPlanToExec: MockScenarioDefinition = {
  key: "plan_to_exec",
  label: "规划 → 执行",
  description: "完整规划流程 + 用户确认 + 子智能体执行，覆盖所有工具类型和二轮折叠。",
  group: "comprehensive",
  events: [
    // ── 第一轮：用户提问，进入规划模式 ──
    user(0, "帮我制定一个打击敌方舰队的多轴打击方案"),
    planEnter(80),
    start(160),

    // 搜索技能
    delta(240, "我来帮你制定打击方案。先搜索相关技能。"),
    tool(360, "p_search", 0, "search_skills", { query: "航母编队 反舰 打击" }),
    done(460, {
      content: "我来帮你制定打击方案。先搜索相关技能。",
      toolCalls: [toolCall("p_search", "search_skills", { query: "航母编队 反舰 打击" })],
    }),
    result(
      560,
      "p_search",
      "search_skills",
      json([
        { name: "航母编队多轴反舰饱和打击", description: "模拟航母编队对敌水面舰艇编队实施多方向同时到达饱和打击" },
        { name: "敌弱点要害分析", description: "分析敌方编队结构性和能力性弱点" },
        { name: "火力支援计划", description: "制定火力支援计划" },
      ]),
    ),

    // 读取技能内容
    delta(660, "找到 3 个相关技能，读取详细内容。"),
    tool(760, "p_get_1", 0, "get_skill_content", { skill_name: "航母编队多轴反舰饱和打击" }),
    tool(820, "p_get_2", 1, "get_skill_content", { skill_name: "敌弱点要害分析" }),
    tool(880, "p_get_3", 2, "get_skill_content", { skill_name: "火力支援计划" }),
    done(960, {
      content: "找到 3 个相关技能，读取详细内容。",
      toolCalls: [
        toolCall("p_get_1", "get_skill_content", { skill_name: "航母编队多轴反舰饱和打击" }),
        toolCall("p_get_2", "get_skill_content", { skill_name: "敌弱点要害分析" }),
        toolCall("p_get_3", "get_skill_content", { skill_name: "火力支援计划" }),
      ],
    }),
    result(1060, "p_get_1", "get_skill_content", json({ name: "航母编队多轴反舰饱和打击", content: "# 航母编队多轴反舰饱和打击\n\n9个步骤形成严格的计算链" })),
    result(1120, "p_get_2", "get_skill_content", json({ name: "敌弱点要害分析", content: "# 敌弱点要害分析\n\n1. 结构性弱点\n2. 能力性弱点\n3. 打击优先级" })),
    result(1180, "p_get_3", "get_skill_content", json({ name: "火力支援计划", content: "# 火力支援计划\n\n1. 目标清单\n2. 武器-目标分配\n3. 时间窗口" })),

    // 写入计划 + 退出规划
    delta(1280, "基于技能分析，已制定打击方案计划。"),
    tool(1380, "p_write", 0, "Write", { file_path: "PLAN.yaml", content: PLAN_YAML }),
    tool(1440, "p_exit", 1, "ExitPlanMode", {}),
    done(1540, {
      content: "基于技能分析，已制定打击方案计划。",
      toolCalls: [
        toolCall("p_write", "Write", { file_path: "PLAN.yaml", content: PLAN_YAML }),
        toolCall("p_exit", "ExitPlanMode", {}),
      ],
    }),
    result(1640, "p_write", "Write", "已写入 PLAN.yaml"),
    result(1700, "p_exit", "ExitPlanMode", json({ status: "awaiting_confirmation", plan: PLAN_YAML })),
    stop(1800),
    planExit(1900),

    // ── 第二轮：用户确认执行（测试前一轮自动折叠）──
    user(2200, "计划已确认，开始执行"),
    start(2300),

    // 主智能体说明
    delta(2400, "开始执行打击方案。我会派子智能体完成第一阶段。"),
    tool(2520, "e_agent_root", 0, "Agent", {
      prompt: "执行第一阶段：态势感知与威胁评估",
      description: "第一阶段：态势感知与威胁评估",
    }),
    done(2620, {
      content: "开始执行打击方案。我会派子智能体完成第一阶段。",
      toolCalls: [toolCall("e_agent_root", "Agent", { prompt: "执行第一阶段", description: "第一阶段：态势感知与威胁评估" })],
    }),

    // 子智能体启动
    agentStart(2720, "exec-loop", "e_agent_root", "第一阶段：态势感知与威胁评估"),

    // 子智能体内部：run_skill_tool
    delta(2840, "开始获取战场态势数据。", "exec-loop"),
    tool(2940, "e_run_1", 0, "run_skill_tool", { tool_name: "collect_battlefield_data", display_name: "采集战场态势数据", args: { area: "东海" } }, "exec-loop"),
    done(3040, { loopName: "exec-loop", content: "开始获取战场态势数据。", toolCalls: [toolCall("e_run_1", "run_skill_tool", { tool_name: "collect_battlefield_data", display_name: "采集战场态势数据" })] }),
    result(3140, "e_run_1", "run_skill_tool", json({ result: "态势数据已采集" }), "exec-loop"),

    // 子智能体内部：Bash
    delta(3240, "生成威胁评估报表。", "exec-loop"),
    tool(3340, "e_bash_1", 0, "Bash", { command: "python3 threat_eval.py --area east-sea", description: "运行威胁评估脚本" }, "exec-loop"),
    done(3440, { loopName: "exec-loop", content: "生成威胁评估报表。", toolCalls: [toolCall("e_bash_1", "Bash", { command: "python3 threat_eval.py", description: "运行威胁评估脚本" })] }),
    result(3540, "e_bash_1", "Bash", json({ exit_code: 0, output: "威胁评估完成，已生成报表" }), "exec-loop"),

    // 子智能体内部：run_skill_tool + Write
    delta(3640, "生成态势图并写入报告。", "exec-loop"),
    tool(3740, "e_run_2", 0, "run_skill_tool", { tool_name: "generate_situation_map", display_name: "生成态势图", args: { data: "east-sea" } }, "exec-loop"),
    tool(3800, "e_write_1", 1, "Write", { file_path: "态势评估报告.md", content: "# 态势评估报告" }, "exec-loop"),
    done(3900, { loopName: "exec-loop", content: "生成态势图并写入报告。", toolCalls: [toolCall("e_run_2", "run_skill_tool", { tool_name: "generate_situation_map", display_name: "生成态势图" }), toolCall("e_write_1", "Write", { file_path: "态势评估报告.md" })] }),
    result(4000, "e_run_2", "run_skill_tool", json({ output_file: "态势图.png" }), "exec-loop"),
    result(4060, "e_write_1", "Write", "态势评估报告.md", "exec-loop"),

    // 子智能体完成
    delta(4160, "第一阶段完成。", "exec-loop"),
    tool(4260, "e_finish", 0, "FinishTask", { title: "态势评估已完成" }, "exec-loop"),
    done(4360, { loopName: "exec-loop", content: "第一阶段完成。", toolCalls: [toolCall("e_finish", "FinishTask", { title: "态势评估已完成" })] }),
    result(4460, "e_finish", "FinishTask", "ok", "exec-loop"),
    agentEnd(4560, "exec-loop", true),
    result(4660, "e_agent_root", "Agent", "第一阶段执行完成，态势评估报告已生成。"),

    // 主智能体总结
    delta(4760, "第一阶段已完成。态势评估报告显示：\n\n1. 敌方舰队在东海海域部署了两个航母战斗群\n2. 主要威胁来自反舰导弹覆盖区域\n3. 建议从西南和东北两个方向同时发起打击\n\n下一步将进入第二阶段：弱点分析与目标优先级排序。"),
    done(4960, { content: "第一阶段已完成。态势评估报告显示：\n\n1. 敌方舰队在东海海域部署了两个航母战斗群\n2. 主要威胁来自反舰导弹覆盖区域\n3. 建议从西南和东北两个方向同时发起打击\n\n下一步将进入第二阶段：弱点分析与目标优先级排序。" }),
    stop(5060),
  ],
}

// ─── 执行模式 完整流程 ─────────────────────────────────

/**
 * 场景 2：始终执行模式（非规划）
 *
 * 覆盖：search_skills、get_skill_content、run_skill_tool、Bash、
 * Read、Write、Agent 子智能体、推理块、第二轮用户发言（自动折叠）、
 * 长文本回复、中断恢复
 */
const scenarioExecOnly: MockScenarioDefinition = {
  key: "exec_only",
  label: "执行模式",
  description: "多轮对话 + 子智能体 + 全部工具类型 + 推理 + 第二轮折叠。",
  group: "comprehensive",
  events: [
    // ── 第一轮：用户提问 ──
    user(0, "帮我分析竞品 A 和竞品 B 的市场策略，输出对比报告"),
    start(80),

    // 推理
    reasoning(160, "用户想对比两个竞品，需要先搜索市场分析技能，然后派两个子智能体分别分析。"),

    // 搜索技能
    delta(260, "我来帮你做竞品分析。先搜索相关技能。"),
    tool(360, "x_search", 0, "search_skills", { query: "竞品分析 市场策略" }),
    done(460, {
      content: "我来帮你做竞品分析。先搜索相关技能。",
      reasoning: "用户想对比两个竞品，需要先搜索市场分析技能，然后派两个子智能体分别分析。",
      toolCalls: [toolCall("x_search", "search_skills", { query: "竞品分析 市场策略" })],
    }),
    result(560, "x_search", "search_skills", json([
      { name: "竞品市场分析", description: "收集竞品公开信息并生成分析报告" },
      { name: "营收指标提取", description: "从财报中提取核心营收指标" },
    ])),

    // 读取技能
    delta(660, "找到相关技能，获取详细内容。"),
    tool(760, "x_get_1", 0, "get_skill_content", { skill_name: "竞品市场分析" }),
    done(860, {
      content: "找到相关技能，获取详细内容。",
      toolCalls: [toolCall("x_get_1", "get_skill_content", { skill_name: "竞品市场分析" })],
    }),
    result(960, "x_get_1", "get_skill_content", json({ name: "竞品市场分析", content: "# 竞品市场分析\n\n1. 收集公开信息\n2. 提取核心指标\n3. 生成对比报告" })),

    // 派出子智能体分析竞品 A
    delta(1060, "我会派两个子智能体分别分析竞品 A 和竞品 B。"),
    tool(1160, "x_agent_a", 0, "Agent", { prompt: "分析竞品 A", description: "分析竞品 A 市场策略" }),
    done(1260, {
      content: "我会派两个子智能体分别分析竞品 A 和竞品 B。",
      toolCalls: [toolCall("x_agent_a", "Agent", { prompt: "分析竞品 A", description: "分析竞品 A 市场策略" })],
    }),

    agentStart(1360, "loop-a", "x_agent_a", "分析竞品 A 市场策略"),

    // 子智能体 A：run_skill_tool
    delta(1460, "开始收集竞品 A 的公开信息。", "loop-a"),
    tool(1560, "a_run_1", 0, "run_skill_tool", { tool_name: "collect_competitor_info", display_name: "收集竞品信息", args: { competitor: "竞品 A" } }, "loop-a"),
    done(1660, { loopName: "loop-a", content: "开始收集竞品 A 的公开信息。", toolCalls: [toolCall("a_run_1", "run_skill_tool", { tool_name: "collect_competitor_info", display_name: "收集竞品信息" })] }),
    result(1760, "a_run_1", "run_skill_tool", json({ result: "竞品 A 信息已收集" }), "loop-a"),

    // 子智能体 A：run_skill_tool + Bash
    delta(1860, "提取营收指标并生成报表。", "loop-a"),
    tool(1960, "a_run_2", 0, "run_skill_tool", { tool_name: "extract_revenue_metrics", display_name: "提取营收指标", args: { source: "竞品 A 财报" } }, "loop-a"),
    tool(2020, "a_bash_1", 1, "Bash", { command: "python3 gen_chart.py --name '竞品A'", description: "生成营收趋势图" }, "loop-a"),
    done(2120, { loopName: "loop-a", content: "提取营收指标并生成报表。", toolCalls: [toolCall("a_run_2", "run_skill_tool", { tool_name: "extract_revenue_metrics", display_name: "提取营收指标" }), toolCall("a_bash_1", "Bash", { command: "python3 gen_chart.py", description: "生成营收趋势图" })] }),
    result(2220, "a_run_2", "run_skill_tool", json({ revenue: "12.3亿", growth: "15%" }), "loop-a"),
    result(2280, "a_bash_1", "Bash", json({ exit_code: 0, output: "图表已生成" }), "loop-a"),

    // 子智能体 A：Write + FinishTask
    delta(2380, "写入分析报告。", "loop-a"),
    tool(2480, "a_write", 0, "Write", { file_path: "竞品A分析报告.md", content: "# 竞品 A 市场策略分析" }, "loop-a"),
    done(2580, { loopName: "loop-a", content: "写入分析报告。", toolCalls: [toolCall("a_write", "Write", { file_path: "竞品A分析报告.md" })] }),
    result(2680, "a_write", "Write", "竞品A分析报告.md", "loop-a"),
    tool(2780, "a_finish", 0, "FinishTask", { title: "竞品 A 分析完成" }, "loop-a"),
    done(2880, { loopName: "loop-a", toolCalls: [toolCall("a_finish", "FinishTask", { title: "竞品 A 分析完成" })] }),
    result(2940, "a_finish", "FinishTask", "ok", "loop-a"),
    agentEnd(3040, "loop-a", true),
    result(3140, "x_agent_a", "Agent", "竞品 A 分析完成。"),

    // 派出子智能体分析竞品 B
    tool(3240, "x_agent_b", 0, "Agent", { prompt: "分析竞品 B", description: "分析竞品 B 市场策略" }),
    done(3340, { toolCalls: [toolCall("x_agent_b", "Agent", { prompt: "分析竞品 B", description: "分析竞品 B 市场策略" })] }),
    agentStart(3440, "loop-b", "x_agent_b", "分析竞品 B 市场策略"),

    // 子智能体 B（简化）
    delta(3540, "开始分析竞品 B。", "loop-b"),
    tool(3640, "b_run_1", 0, "run_skill_tool", { tool_name: "collect_competitor_info", display_name: "收集竞品信息", args: { competitor: "竞品 B" } }, "loop-b"),
    done(3740, { loopName: "loop-b", content: "开始分析竞品 B。", toolCalls: [toolCall("b_run_1", "run_skill_tool", { tool_name: "collect_competitor_info", display_name: "收集竞品信息" })] }),
    result(3840, "b_run_1", "run_skill_tool", json({ result: "竞品 B 信息已收集" }), "loop-b"),

    delta(3940, "生成分析报告。", "loop-b"),
    tool(4040, "b_run_2", 0, "run_skill_tool", { tool_name: "extract_revenue_metrics", display_name: "提取营收指标" }, "loop-b"),
    tool(4100, "b_write", 1, "Write", { file_path: "竞品B分析报告.md", content: "# 竞品 B 市场策略分析" }, "loop-b"),
    done(4200, { loopName: "loop-b", content: "生成分析报告。", toolCalls: [toolCall("b_run_2", "run_skill_tool", { tool_name: "extract_revenue_metrics", display_name: "提取营收指标" }), toolCall("b_write", "Write", { file_path: "竞品B分析报告.md" })] }),
    result(4300, "b_run_2", "run_skill_tool", json({ revenue: "8.7亿", growth: "22%" }), "loop-b"),
    result(4360, "b_write", "Write", "竞品B分析报告.md", "loop-b"),
    tool(4460, "b_finish", 0, "FinishTask", { title: "竞品 B 分析完成" }, "loop-b"),
    done(4560, { loopName: "loop-b", toolCalls: [toolCall("b_finish", "FinishTask", { title: "竞品 B 分析完成" })] }),
    result(4620, "b_finish", "FinishTask", "ok", "loop-b"),
    agentEnd(4720, "loop-b", true),
    result(4820, "x_agent_b", "Agent", "竞品 B 分析完成。"),

    // 主智能体：汇总 + Bash 生成对比
    delta(4920, "两个竞品分析已完成，生成对比报告。"),
    tool(5020, "x_bash_compare", 0, "Bash", { command: "python3 compare.py", description: "生成竞品对比报表" }),
    done(5120, { content: "两个竞品分析已完成，生成对比报告。", toolCalls: [toolCall("x_bash_compare", "Bash", { command: "python3 compare.py", description: "生成竞品对比报表" })] }),
    result(5220, "x_bash_compare", "Bash", json({ exit_code: 0, output: "对比报表已生成" })),

    // 主智能体：Write 最终报告
    delta(5320, "写入最终对比报告。"),
    tool(5420, "x_write_final", 0, "Write", { file_path: "竞品对比报告.md", content: "# 竞品 A vs 竞品 B 市场策略对比" }),
    done(5520, { content: "写入最终对比报告。", toolCalls: [toolCall("x_write_final", "Write", { file_path: "竞品对比报告.md" })] }),
    result(5620, "x_write_final", "Write", "竞品对比报告.md"),

    // 长文本总结
    delta(5720, [
      "综合分析结果如下：\n\n",
      "## 竞品 A\n\n",
      "- 营收 12.3 亿，同比增长 15%\n",
      "- 核心优势：品牌知名度高、渠道覆盖广\n",
      "- 定价策略偏高端，客单价约 2800 元\n\n",
      "## 竞品 B\n\n",
      "- 营收 8.7 亿，同比增长 22%\n",
      "- 核心优势：增速快、产品迭代频率高\n",
      "- 定价策略偏性价比，客单价约 1200 元\n\n",
      "## 建议\n\n",
      "如果目标市场偏中高端，建议参考竞品 A 的渠道策略；如果追求快速增长，可参考竞品 B 的性价比打法。",
    ].join("")),
    done(5920, {}),
    stop(6020),

    // ── 第二轮：用户追问（测试前一轮自动折叠）──
    user(6320, "能不能再深入分析一下竞品 A 的定价策略？"),
    start(6420),

    // 读取之前的报告
    delta(6520, "好的，我先读取之前的分析报告，再做深入研究。"),
    tool(6620, "x2_read", 0, "Read", { file_path: "竞品A分析报告.md" }),
    done(6720, { content: "好的，我先读取之前的分析报告，再做深入研究。", toolCalls: [toolCall("x2_read", "Read", { file_path: "竞品A分析报告.md" })] }),
    result(6820, "x2_read", "Read", "# 竞品 A 市场策略分析\n\n营收 12.3 亿，客单价 2800 元..."),

    // 调用技能深入分析
    delta(6920, "调用定价分析技能进行深入研究。"),
    tool(7020, "x2_run", 0, "run_skill_tool", { tool_name: "analyze_pricing_strategy", display_name: "分析定价策略", args: { competitor: "竞品 A" } }),
    done(7120, { content: "调用定价分析技能进行深入研究。", toolCalls: [toolCall("x2_run", "run_skill_tool", { tool_name: "analyze_pricing_strategy", display_name: "分析定价策略" })] }),
    result(7220, "x2_run", "run_skill_tool", json({ result: "定价策略分析完成" })),

    // 最终回复
    delta(7320, "竞品 A 的定价策略分析如下：\n\n1. **分层定价**：基础版 1200 元/年、专业版 2800 元/年、企业版面议\n2. **捆绑销售**：专业版以上赠送数据分析模块\n3. **年度折扣**：年付享 8 折优惠\n\n核心发现是他们通过分层定价锁定不同规模客户，专业版是主要营收来源。"),
    done(7520, {}),
    stop(7620),
  ],
}


export const mockScenarioGroups: MockScenarioGroup[] = [
  {
    key: "comprehensive",
    label: "综合场景",
    scenarios: [scenarioPlanToExec, scenarioExecOnly],
  },
]

export const mockScenarios: Record<string, MockScenarioDefinition> = Object.fromEntries(
  mockScenarioGroups.flatMap((group) =>
    group.scenarios.map((scenario) => [scenario.key, scenario]),
  ),
)
