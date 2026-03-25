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

export interface MockScenarioDefinition {
  key: string
  label: string
  description: string
  group: "text" | "tools" | "agents"
  events: MockEvent[]
}

export interface MockScenarioGroup {
  key: MockScenarioDefinition["group"]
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

const longReleaseDraft = [
  "# B2B AI 产品上线说明草案",
  "",
  "## 一、发布目标",
  "",
  "本次发布聚焦三个结果：让销售更容易解释价值，让客户成功团队更快接手实施，让试点客户在一周内看到第一批可量化结果。",
  "",
  "## 二、范围说明",
  "",
  "- 新增工作区级知识源接入与权限隔离",
  "- 新增规划模式下的任务分解和执行回放",
  "- 优化消息流展示，降低工具过程噪音",
  "",
  "## 三、上线建议",
  "",
  "建议采用灰度发布。第一阶段只开放给内部销售支持团队和 3 家试点客户，验证工作流稳定性和文档沉淀质量；第二阶段再放开给全部企业租户。",
  "",
  "## 四、风险与应对",
  "",
  "主要风险在于外部知识源导入后的权限边界不清，以及长轮次任务中用户对执行阶段感知不足。前者需要通过空间隔离和只读凭证规避，后者则通过新的阶段摘要与文件预览来补足。",
  "",
  "## 五、验收标准",
  "",
  "1. 试点客户能够在 30 分钟内完成首个工作区初始化",
  "2. 单次规划任务能稳定生成计划文件并可预览",
  "3. 历史消息回放与流式过程在结构上保持一致",
].join("\n")

const databaseComparisonTable = [
  "## OLTP 场景数据库对比",
  "",
  "| 数据库 | 写入延迟 | 事务能力 | 扩展方式 | 典型使用场景 |",
  "| --- | --- | --- | --- | --- |",
  "| PostgreSQL | 低 | 强一致、事务完整 | 读写分离、分区 | 核心交易系统、订单与结算 |",
  "| MySQL | 低 | 成熟稳定 | 分库分表、主从复制 | 电商、会员、内容平台 |",
  "| TiDB | 中 | 分布式事务 | 水平扩容 | 高并发订单、跨区域部署 |",
  "",
  "如果强调事务能力和生态成熟度，优先 PostgreSQL；如果团队已有成熟 MySQL 运维体系，延续 MySQL 成本更低；如果一开始就要跨节点扩展，TiDB 会更合适。",
].join("\n")

const conciseReasoning = [
  "用户想知道为什么缓存预热值得做。",
  "需要从冷启动、尾延迟和回源压力三个维度解释。",
  "最后给出一个简单的落地判断标准。",
].join("")

const reasoningAnswer = [
  "缓存预热的价值不在于平均延迟，而在于避免系统在流量刚上来时出现明显抖动。",
  "",
  "1. 首次访问不再全部打到数据库或上游接口",
  "2. 热点内容能在峰值来临前进入缓存",
  "3. 尾延迟会更稳定，监控曲线也更平滑",
  "",
  "如果你的业务存在固定时间段流量高峰，或者新发布内容会立刻触发大量访问，缓存预热通常值得做。",
].join("\n")

const scenarioShortText: MockScenarioDefinition = {
  key: "text_short",
  label: "短文本回答",
  description: "验证用户气泡、assistant 无气泡文本流，以及短句回答的基础间距。",
  group: "text",
  events: [
    user(0, "用一句话总结 Blade Agent 的定位"),
    start(80),
    delta(180, "Blade Agent 是一个面向复杂任务的多智能体执行工作台。"),
    done(320, {
      content: "Blade Agent 是一个面向复杂任务的多智能体执行工作台。",
    }),
    stop(420),
  ],
}

const scenarioLongText: MockScenarioDefinition = {
  key: "text_long_markdown",
  label: "长文本回答",
  description: "验证长段落、标题、列表的排版密度与阅读节奏。",
  group: "text",
  events: [
    user(0, "给我一份 B2B AI 产品的上线说明草案"),
    start(80),
    delta(180, "# B2B AI 产品上线说明草案\n\n"),
    delta(280, "## 一、发布目标\n\n本次发布聚焦三个结果：让销售更容易解释价值，"),
    delta(420, "让客户成功团队更快接手实施，让试点客户在一周内看到第一批可量化结果。\n\n"),
    delta(
      560,
      "## 二、范围说明\n\n- 新增工作区级知识源接入与权限隔离\n- 新增规划模式下的任务分解和执行回放\n",
    ),
    delta(720, "- 优化消息流展示，降低工具过程噪音\n\n## 三、上线建议\n\n建议采用灰度发布。"),
    done(940, { content: longReleaseDraft }),
    stop(1040),
  ],
}

const scenarioTableText: MockScenarioDefinition = {
  key: "text_table_markdown",
  label: "表格回答",
  description: "验证 Markdown 表格、段落说明和末尾说明文字的渲染。",
  group: "text",
  events: [
    user(0, "整理三种数据库在 OLTP 场景的对比"),
    start(80),
    delta(160, "## OLTP 场景数据库对比\n\n"),
    delta(260, "| 数据库 | 写入延迟 | 事务能力 | 扩展方式 | 典型使用场景 |\n"),
    delta(360, "| --- | --- | --- | --- | --- |\n"),
    delta(
      460,
      "| PostgreSQL | 低 | 强一致、事务完整 | 读写分离、分区 | 核心交易系统、订单与结算 |\n",
    ),
    delta(560, "| MySQL | 低 | 成熟稳定 | 分库分表、主从复制 | 电商、会员、内容平台 |\n"),
    delta(660, "| TiDB | 中 | 分布式事务 | 水平扩容 | 高并发订单、跨区域部署 |\n\n"),
    done(820, { content: databaseComparisonTable }),
    stop(920),
  ],
}

const scenarioReasoning: MockScenarioDefinition = {
  key: "text_reasoning",
  label: "推理后回答",
  description: "验证 reasoning 块独立折叠，且不影响正文布局。",
  group: "text",
  events: [
    user(0, "解释为什么有些系统需要缓存预热"),
    start(80),
    reasoning(160, "用户想知道为什么缓存预热值得做。"),
    reasoning(260, "需要从冷启动、尾延迟和回源压力三个维度解释。"),
    reasoning(360, "最后给出一个简单的落地判断标准。"),
    delta(520, "缓存预热的价值不在于平均延迟，而在于避免系统在流量刚上来时出现明显抖动。\n\n"),
    delta(660, "1. 首次访问不再全部打到数据库或上游接口\n2. 热点内容能在峰值来临前进入缓存\n"),
    done(840, { content: reasoningAnswer, reasoning: conciseReasoning }),
    stop(940),
  ],
}

const scenarioSingleInlineTool: MockScenarioDefinition = {
  key: "tool_single_inline",
  label: "单工具行内展示",
  description: "验证只有一条 assistant 消息且只调用一个工具时，不出现摘要行。",
  group: "tools",
  events: [
    user(0, "先读取 README，再告诉我项目结构"),
    start(80),
    delta(180, "我先读取 README，确认项目结构和模块边界。"),
    tool(320, "readme_read", 0, "Read", { file_path: "README.md" }),
    done(460, {
      content: "我先读取 README，确认项目结构和模块边界。",
      toolCalls: [toolCall("readme_read", "Read", { file_path: "README.md" })],
    }),
    result(620, "readme_read", "Read", "# Blade Agent\n\n- core\n- tui\n- server\n- web\n"),
    stop(760),
  ],
}

const scenarioCollapsedHistoryTurn: MockScenarioDefinition = {
  key: "turn_collapsed_history",
  label: "历史轮次折叠",
  description: "验证锚点前工具聚合为摘要行，锚点文本和锚点后的工具完整显示。",
  group: "tools",
  events: [
    user(0, "基于通用作战筹划，生成攻占岛屿的执行计划"),
    start(80),
    delta(180, "我先搜索相关技能。"),
    tool(300, "turn_search_1", 0, "search_skills", { query: "通用作战筹划 五步骤" }),
    done(420, {
      content: "我先搜索相关技能。",
      toolCalls: [toolCall("turn_search_1", "search_skills", { query: "通用作战筹划 五步骤" })],
    }),
    result(
      560,
      "turn_search_1",
      "search_skills",
      json([{ name: "default/_通用作战筹划", description: "五步骤框架" }]),
    ),
    delta(720, "继续读取关键技能内容。"),
    tool(840, "turn_get_1", 0, "get_skill_content", { skill_name: "default/_通用作战筹划" }),
    tool(920, "turn_get_2", 1, "get_skill_content", { skill_name: "default/战场态势获取" }),
    done(1080, {
      content: "继续读取关键技能内容。",
      toolCalls: [
        toolCall("turn_get_1", "get_skill_content", { skill_name: "default/_通用作战筹划" }),
        toolCall("turn_get_2", "get_skill_content", { skill_name: "default/战场态势获取" }),
      ],
    }),
    result(1200, "turn_get_1", "get_skill_content", json({ name: "default/_通用作战筹划" })),
    result(1280, "turn_get_2", "get_skill_content", json({ name: "default/战场态势获取" })),
    delta(1440, "基于技能分析，已制定计划并写入 PLAN.yaml。"),
    tool(1560, "turn_write_1", 0, "Write", {
      file_path: "PLAN.yaml",
      content: "title: 攻岛作战计划\n",
    }),
    done(1700, {
      content: "基于技能分析，已制定计划并写入 PLAN.yaml。",
      toolCalls: [
        toolCall("turn_write_1", "Write", {
          file_path: "PLAN.yaml",
          content: "title: 攻岛作战计划\n",
        }),
      ],
    }),
    result(1820, "turn_write_1", "Write", "PLAN.yaml"),
    stop(1940),
  ],
}

const scenarioCollapsedStreamingTurn: MockScenarioDefinition = {
  key: "turn_collapsed_streaming",
  label: "流式锚点折叠",
  description: "验证流式过程中主轮次仍保持折叠，只显示摘要行、最新文本和当前工具。",
  group: "tools",
  events: [
    user(0, "继续完善刚才的作战计划，并写入最终版 PLAN.yaml"),
    start(80),
    delta(180, "先补充态势研判资料。"),
    tool(280, "stream_search_1", 0, "search_skills", { query: "敌情研判" }),
    done(400, {
      content: "先补充态势研判资料。",
      toolCalls: [toolCall("stream_search_1", "search_skills", { query: "敌情研判" })],
    }),
    result(
      520,
      "stream_search_1",
      "search_skills",
      json([{ name: "default/敌情研判", description: "敌方部署分析" }]),
    ),
    delta(660, "继续读取敌情研判技能。"),
    tool(760, "stream_get_1", 0, "get_skill_content", { skill_name: "default/敌情研判" }),
    done(880, {
      content: "继续读取敌情研判技能。",
      toolCalls: [
        toolCall("stream_get_1", "get_skill_content", { skill_name: "default/敌情研判" }),
      ],
    }),
    result(1000, "stream_get_1", "get_skill_content", json({ name: "default/敌情研判" })),
    delta(1160, "开始写入最终版执行计划。"),
    tool(1280, "stream_write_1", 0, "Write", {
      file_path: "PLAN.yaml",
      content: "title: 最终版攻岛作战计划\n",
    }),
    done(1420, {
      content: "开始写入最终版执行计划。",
      toolCalls: [
        toolCall("stream_write_1", "Write", {
          file_path: "PLAN.yaml",
          content: "title: 最终版攻岛作战计划\n",
        }),
      ],
    }),
  ],
}

const scenarioAgentCompleted: MockScenarioDefinition = {
  key: "agent_completed",
  label: "子智能体完成",
  description: "验证子智能体默认一行折叠，完成后显示 FinishTask.title、工具数量和产出文件。",
  group: "agents",
  events: [
    user(0, "先完成步骤一：战场态势分析"),
    start(80),
    delta(160, "我会派一个子智能体完成步骤一。"),
    tool(260, "agent_done_root", 0, "Agent", {
      prompt: "完成步骤一",
      description: "步骤一：战场态势分析",
    }),
    done(380, {
      content: "我会派一个子智能体完成步骤一。",
      toolCalls: [
        toolCall("agent_done_root", "Agent", {
          prompt: "完成步骤一",
          description: "步骤一：战场态势分析",
        }),
      ],
    }),
    agentStart(520, "agent-done-loop", "agent_done_root", "步骤一：战场态势分析"),
    delta(660, "开始分析战场态势。", "agent-done-loop"),
    tool(
      780,
      "agent_done_get",
      0,
      "get_skill_content",
      { skill_name: "default/战场态势获取" },
      "agent-done-loop",
    ),
    tool(
      860,
      "agent_done_list",
      1,
      "list_skill_tools",
      { skill_name: "default/战场态势获取" },
      "agent-done-loop",
    ),
    done(980, {
      loopName: "agent-done-loop",
      content: "开始分析战场态势。",
      toolCalls: [
        toolCall("agent_done_get", "get_skill_content", { skill_name: "default/战场态势获取" }),
        toolCall("agent_done_list", "list_skill_tools", { skill_name: "default/战场态势获取" }),
      ],
    }),
    result(
      1100,
      "agent_done_get",
      "get_skill_content",
      json({ name: "default/战场态势获取" }),
      "agent-done-loop",
    ),
    result(
      1180,
      "agent_done_list",
      "list_skill_tools",
      json(["generate_situation_map"]),
      "agent-done-loop",
    ),
    delta(1320, "写入态势报告并结束任务。", "agent-done-loop"),
    tool(
      1440,
      "agent_done_run",
      0,
      "run_skill_tool",
      { tool_name: "generate_situation_map", output_file: "战场态势图.png" },
      "agent-done-loop",
    ),
    tool(
      1520,
      "agent_done_write",
      1,
      "Write",
      { file_path: "战场态势分析报告.md", content: "# 战场态势分析报告" },
      "agent-done-loop",
    ),
    done(1660, {
      loopName: "agent-done-loop",
      content: "写入态势报告并结束任务。",
      toolCalls: [
        toolCall("agent_done_run", "run_skill_tool", {
          tool_name: "generate_situation_map",
          output_file: "战场态势图.png",
        }),
        toolCall("agent_done_write", "Write", {
          file_path: "战场态势分析报告.md",
          content: "# 战场态势分析报告",
        }),
      ],
    }),
    result(
      1780,
      "agent_done_run",
      "run_skill_tool",
      json({ output_file: "战场态势图.png" }),
      "agent-done-loop",
    ),
    result(1860, "agent_done_write", "Write", "战场态势分析报告.md", "agent-done-loop"),
    delta(2000, "分析完成。", "agent-done-loop"),
    tool(
      2120,
      "agent_done_finish",
      0,
      "FinishTask",
      { title: "态势报告已生成" },
      "agent-done-loop",
    ),
    done(2240, {
      loopName: "agent-done-loop",
      content: "分析完成。",
      toolCalls: [toolCall("agent_done_finish", "FinishTask", { title: "态势报告已生成" })],
    }),
    result(2360, "agent_done_finish", "FinishTask", "ok", "agent-done-loop"),
    agentEnd(2480, "agent-done-loop", true),
    result(2580, "agent_done_root", "Agent", "步骤一完成，已生成态势报告。"),
    stop(2700),
  ],
}

const scenarioAgentNoTextCompleted: MockScenarioDefinition = {
  key: "agent_completed_no_text",
  label: "子智能体无文本完成",
  description: "验证子智能体内部没有自然语言文本时，折叠行仍能正确显示 title、工具计数和产物。",
  group: "agents",
  events: [
    user(0, "让子智能体静默生成敌情报告"),
    start(80),
    delta(160, "我会派一个静默子智能体生成报告。"),
    tool(260, "agent_silent_root", 0, "Agent", {
      prompt: "静默生成敌情报告",
      description: "步骤三：敌情研判",
    }),
    done(380, {
      content: "我会派一个静默子智能体生成报告。",
      toolCalls: [
        toolCall("agent_silent_root", "Agent", {
          prompt: "静默生成敌情报告",
          description: "步骤三：敌情研判",
        }),
      ],
    }),
    agentStart(520, "agent-silent-loop", "agent_silent_root", "步骤三：敌情研判"),
    tool(
      660,
      "agent_silent_get",
      0,
      "get_skill_content",
      { skill_name: "default/敌情研判" },
      "agent-silent-loop",
    ),
    tool(
      740,
      "agent_silent_list",
      1,
      "list_skill_tools",
      { skill_name: "default/敌情研判" },
      "agent-silent-loop",
    ),
    done(860, {
      loopName: "agent-silent-loop",
      toolCalls: [
        toolCall("agent_silent_get", "get_skill_content", { skill_name: "default/敌情研判" }),
        toolCall("agent_silent_list", "list_skill_tools", { skill_name: "default/敌情研判" }),
      ],
    }),
    result(
      980,
      "agent_silent_get",
      "get_skill_content",
      json({ name: "default/敌情研判" }),
      "agent-silent-loop",
    ),
    result(
      1060,
      "agent_silent_list",
      "list_skill_tools",
      json(["analyze_enemy_forces"]),
      "agent-silent-loop",
    ),
    tool(
      1200,
      "agent_silent_run",
      0,
      "run_skill_tool",
      { tool_name: "analyze_enemy_forces", output_file: "敌情态势图.png" },
      "agent-silent-loop",
    ),
    tool(
      1280,
      "agent_silent_write",
      1,
      "Write",
      { file_path: "敌情分析报告.md", content: "# 敌情分析报告" },
      "agent-silent-loop",
    ),
    done(1420, {
      loopName: "agent-silent-loop",
      toolCalls: [
        toolCall("agent_silent_run", "run_skill_tool", {
          tool_name: "analyze_enemy_forces",
          output_file: "敌情态势图.png",
        }),
        toolCall("agent_silent_write", "Write", {
          file_path: "敌情分析报告.md",
          content: "# 敌情分析报告",
        }),
      ],
    }),
    result(
      1540,
      "agent_silent_run",
      "run_skill_tool",
      json({ output_file: "敌情态势图.png" }),
      "agent-silent-loop",
    ),
    result(1620, "agent_silent_write", "Write", "敌情分析报告.md", "agent-silent-loop"),
    tool(
      1760,
      "agent_silent_finish",
      0,
      "FinishTask",
      { title: "敌情报告已完成" },
      "agent-silent-loop",
    ),
    done(1880, {
      loopName: "agent-silent-loop",
      toolCalls: [toolCall("agent_silent_finish", "FinishTask", { title: "敌情报告已完成" })],
    }),
    result(2000, "agent_silent_finish", "FinishTask", "ok", "agent-silent-loop"),
    agentEnd(2120, "agent-silent-loop", true),
    result(2220, "agent_silent_root", "Agent", "敌情报告已完成。"),
    stop(2340),
  ],
}

const scenarioAgentRunning: MockScenarioDefinition = {
  key: "agent_running",
  label: "子智能体运行中",
  description: "验证子智能体运行中的一行折叠态，以及展开后完整显示所有内部消息。",
  group: "agents",
  events: [
    user(0, "启动步骤二：任务理解与分析"),
    start(80),
    delta(160, "我会派一个子智能体执行步骤二。"),
    tool(260, "agent_running_root", 0, "Agent", {
      prompt: "执行步骤二",
      description: "步骤二：任务理解与分析",
    }),
    done(380, {
      content: "我会派一个子智能体执行步骤二。",
      toolCalls: [
        toolCall("agent_running_root", "Agent", {
          prompt: "执行步骤二",
          description: "步骤二：任务理解与分析",
        }),
      ],
    }),
    agentStart(520, "agent-running-loop", "agent_running_root", "步骤二：任务理解与分析"),
    delta(640, "先根据背景设定补齐态势输入。", "agent-running-loop"),
    tool(
      760,
      "agent_running_run_1",
      0,
      "run_skill_tool",
      { tool_name: "generate_situation_map", output_file: "态势图.png" },
      "agent-running-loop",
    ),
    tool(
      840,
      "agent_running_write_1",
      1,
      "Write",
      { file_path: "敌情分析报告.md", content: "# 敌情分析报告" },
      "agent-running-loop",
    ),
    done(980, {
      loopName: "agent-running-loop",
      content: "先根据背景设定补齐态势输入。",
      toolCalls: [
        toolCall("agent_running_run_1", "run_skill_tool", {
          tool_name: "generate_situation_map",
          output_file: "态势图.png",
        }),
        toolCall("agent_running_write_1", "Write", {
          file_path: "敌情分析报告.md",
          content: "# 敌情分析报告",
        }),
      ],
    }),
    result(
      1100,
      "agent_running_run_1",
      "run_skill_tool",
      json({ output_file: "态势图.png" }),
      "agent-running-loop",
    ),
    result(1180, "agent_running_write_1", "Write", "敌情分析报告.md", "agent-running-loop"),
    delta(1320, "态势图工具仍未实现，继续分析己方兵力。", "agent-running-loop"),
    tool(
      1440,
      "agent_running_run_2",
      0,
      "run_skill_tool",
      { tool_name: "analyze_own_forces" },
      "agent-running-loop",
    ),
    done(1560, {
      loopName: "agent-running-loop",
      content: "态势图工具仍未实现，继续分析己方兵力。",
      toolCalls: [
        toolCall("agent_running_run_2", "run_skill_tool", { tool_name: "analyze_own_forces" }),
      ],
    }),
    stop(1680),
  ],
}

const scenarioAgentInterrupted: MockScenarioDefinition = {
  key: "agent_interrupted",
  label: "子智能体中断",
  description: "验证中断后子智能体状态变为取消，pending 工具变为 cancelled，错误消息独立展示。",
  group: "agents",
  events: [
    user(0, "并行分析三个竞品的市场策略"),
    start(80),
    delta(160, "我会派一个子智能体先分析竞品 A。"),
    tool(260, "agent_interrupt_root", 0, "Agent", {
      prompt: "分析竞品 A",
      description: "分析竞品 A",
    }),
    done(380, {
      content: "我会派一个子智能体先分析竞品 A。",
      toolCalls: [
        toolCall("agent_interrupt_root", "Agent", {
          prompt: "分析竞品 A",
          description: "分析竞品 A",
        }),
      ],
    }),
    agentStart(520, "agent-interrupt-loop", "agent_interrupt_root", "分析竞品 A"),
    delta(660, "开始汇总竞品 A 的投放与定价策略。", "agent-interrupt-loop"),
    tool(
      780,
      "agent_interrupt_run",
      0,
      "run_skill_tool",
      { tool_name: "collect_market_signals" },
      "agent-interrupt-loop",
    ),
    done(920, {
      loopName: "agent-interrupt-loop",
      content: "开始汇总竞品 A 的投放与定价策略。",
      toolCalls: [
        toolCall("agent_interrupt_run", "run_skill_tool", {
          tool_name: "collect_market_signals",
        }),
      ],
    }),
    error(1120, "用户中断了执行"),
    interrupted(1200),
    stop(1280),
  ],
}

export const mockScenarioGroups: MockScenarioGroup[] = [
  {
    key: "text",
    label: "文本渲染",
    scenarios: [scenarioShortText, scenarioLongText, scenarioTableText, scenarioReasoning],
  },
  {
    key: "tools",
    label: "工具与折叠",
    scenarios: [
      scenarioSingleInlineTool,
      scenarioCollapsedHistoryTurn,
      scenarioCollapsedStreamingTurn,
    ],
  },
  {
    key: "agents",
    label: "子智能体",
    scenarios: [
      scenarioAgentCompleted,
      scenarioAgentNoTextCompleted,
      scenarioAgentRunning,
      scenarioAgentInterrupted,
    ],
  },
]

export const mockScenarios: Record<string, MockScenarioDefinition> = Object.fromEntries(
  mockScenarioGroups.flatMap((group) =>
    group.scenarios.map((scenario) => [scenario.key, scenario]),
  ),
)
