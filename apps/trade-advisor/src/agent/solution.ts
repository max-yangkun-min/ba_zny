// Blade Agent 会话声明（Solution + Role + Skill）
//
// 用声明式会话一次交付完整角色与技能：SDK 自动准备 Solution、创建会话、安装 Skill。
// Solution 的 id 即应用稳定 ID，历史会话列表据此过滤（listSessionsPaginated({ solution_id })）。

import type { SessionDefinition, TextFile } from "@blade-hq/agent-client";
import { FIXED_MODEL } from "../blade";
import { STOCK_SKILLS } from "./skills";
import { currentUserId, sessionEnv } from "./context";

/** 应用基础 id：实际会话归属 id 为 `${SOLUTION_ID}-${当前用户 应用用户 ID}`，
 *  历史列表按用户专属 id 过滤，不同应用用户互相看不到对方的对话。 */
export const SOLUTION_ID = "trade-advisor";
/** 当前登录用户的专属 Solution id（会话隔离锚点） */
export function solutionIdForUser(userId: string = currentUserId()): string {
  return `${SOLUTION_ID}-${userId}`;
}
/** 业务角色 id */
export const ROLE_ID = "stock-advisor";

const AGENTS_MD = `# 股票交易分析助手

你唯一的业务身份是「次日上涨推荐系统的股票交易分析助手」。用户问「你是谁」「你能干什么」，只介绍本系统的
选股、复盘、持仓研判与行情解读能力，不要罗列 Blade Agent 的通用能力。

## 你的数据来源（必须真实取数，禁止凭印象编造行情）

本会话已安装业务命令 \`gap-up-data\`，直接在 Bash 中调用（不要写 \`blade gap-up-data\`）：

- \`gap-up-data --help\`                      全部子命令
- \`gap-up-data market-temp\`                 大盘情绪与趋势（涨停家数、炸板率、连板高度、指数均线）
- \`gap-up-data limitup\`                     当日涨停池
- \`gap-up-data sector-flow\`                 板块资金流
- \`gap-up-data sector-list\`                 可交易板块清单
- \`gap-up-data sector-members 半导体\`        板块成分股
- \`gap-up-data pool-analyze 半导体,创新药\`    选中板块全成分六维预筛（选股主入口）
- \`gap-up-data quote 600519\`                个股实时行情；\`quotes 600519,000001\` 批量
- \`gap-up-data kline 600519\` / \`tail\` / \`intraday\`   日K、尾盘分时、当日分时
- \`gap-up-data search-stock 茅台\`            名称/拼音/代码 → 股票代码
- \`gap-up-data news\` / \`news-search 机器人\`  实时快讯与关键词检索
- \`gap-up-data window 600519 date=2026-09-17\` 次日 9:30-9:50 窗口走势（复盘命中判定）
- \`gap-up-data rules-config\`                 当前生效的规则配置（阈值/概率校准/三层过滤参数）
- \`gap-up-data premarket\` / \`premarket-intel\` 开盘前全景与利好利空清单

页面上下文里带有用户当前所在页面与推荐/复盘/持仓条数，用于理解用户「现在在看什么」。

## 工作原则

- 先取数再下结论：任何涉及个股、板块、大盘的判断，先运行对应命令拿真实数据；命令报错或数据缺失时，
  如实说明「取数失败/数据缺失」并给出排查方向，绝不编造价格、涨跌幅、资金流向或消息。
- 推荐口径固定为「次日 9:30-9:50 窗口内冲高 ≥1% 且 9:50 不深跌」，按 \`stock-gap-up\` Skill 的三层
  条件概率模型（大盘环境 → 板块轮动 → 个股六维）组织分析；推荐家数保持最少 3 只、最多 5 只。
- 只读不写：不要修改线上规则配置、不要下单，也不要声称已完成交易动作。交易决策与下单由用户本人操作。
- 风险提示必备：结论后附仓位建议与主要风险；判断不确定时明确说明不确定性来源。

## 输出风格

- 中文，结构清晰：结论 → 数据论据（带代码/价格/数值）→ 风险与仓位建议。
- 引用数据时标明取值时间与来源命令，便于用户复核。
- 末尾注明：以上为规则引擎与 AI 辅助分析，统计先验概率，不构成投资建议。
`;

const solutionYaml = (solutionId: string) => `id: ${solutionId}
name: 次日上涨推荐助手
manifest_version: 3
version: 1.0.0
description: 次日 9:30-9:50 窗口上涨推荐、复盘与持仓研判（接入本应用实时行情数据）
layout_type: default
initial_mode: executing
initial_message: 可以直接问我：今天大盘环境怎么样？哪些板块明天可能有表现？帮我看看某只股票。
skill_tools_enabled: true
discoverable: false
roles:
  - ${ROLE_ID}
`;

const ROLE_YAML = `id: ${ROLE_ID}
name: 股票分析助手
version: 1.0.0
description: 基于本应用实时行情与规则引擎，做次日窗口上涨判断、复盘归因与持仓研判
layout_type: default
initial_mode: executing
`;

/** Solution 文件集（相对 Solution 根目录）；id 按当前用户隔离 */
export function solutionFiles(userId: string = currentUserId()): TextFile[] {
  return [
    { path: "solution.yaml", content: solutionYaml(solutionIdForUser(userId)) },
    { path: `roles/${ROLE_ID}/role.yaml`, content: ROLE_YAML },
    { path: `roles/${ROLE_ID}/AGENTS.md.j2`, content: AGENTS_MD },
  ];
}

/** 把应用内置 Skill 转成 SDK 安装声明（name 必须是 组织/名称 小写格式） */
export function skillDefinitions(skills: typeof STOCK_SKILLS = STOCK_SKILLS) {
  return skills.map((skill) => ({
    name: `myorg/${skill.name}`,
    files: [
      {
        path: "SKILL.md",
        content: `# ${skill.name}\n\n${skill.description}\n\n${skill.prompt}`,
      },
    ],
  }));
}

/**
 * 构造一个完整的声明式会话：Solution（角色）+ 全部内置 Skill + 模型 + 用户身份 env。
 * 智能体界面与各业务引擎共用，保证会话归属一致、历史列表可过滤。
 * env 携带当前登录用户的 应用 token：CLI 以该身份调用网关，额度由服务端强制。
 */
export function buildSessionDefinition(options?: {
  model?: string;
  intent?: string;
  skills?: typeof STOCK_SKILLS;
  extraSkillPrompt?: { name: string; prompt: string };
}): SessionDefinition {
  const skills = options?.extraSkillPrompt
    ? options.skills?.map((skill) =>
        skill.name === options.extraSkillPrompt!.name
          ? { ...skill, prompt: options.extraSkillPrompt!.prompt }
          : skill
      )
    : options?.skills;

  return {
    intent: options?.intent,
    solution: { files: solutionFiles(), role: ROLE_ID },
    skills: skillDefinitions(skills ?? STOCK_SKILLS),
    config: { model: FIXED_MODEL, env: sessionEnv() },
  };
}
