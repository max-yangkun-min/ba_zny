// 页面上下文 + 业务 CLI 声明
//
// 规则：持续变化的页面状态用 session.attachApp({ cli, getContext }) 声明；
// SDK 在每次发送前执行一次 getContext，不做响应式依赖追踪。
// CLI 是开发者自有业务命令（gap-up-data），由智能体在 Bash 中直接调用。

import type { AgentSession } from "@blade-hq/agent-client";
import { getAppData } from "../store";
import { baUrl, client } from "../blade";
import { dataClient } from "../data-client";

/** 业务命令名（智能体直接执行 `gap-up-data ...`，不写 `blade` 前缀） */
export const CLI_COMMAND = "gap-up-data";

/** CLI 脚本同源地址（随应用静态资源交付） */
export function cliSourceUrl(): string {
  return new URL("/agent/gap_up_cli.py", location.href).href;
}

/** 当前登录用户在 应用数据库 的 id（会话隔离用） */
export function currentUserId(): string {
  return dataClient.authStore.record?.id ?? "anonymous";
}

/** 会话级环境变量：CLI 以当前应用用户身份调用网关，额度由服务端强制 */
export function sessionEnv(): Record<string, string> {
  const env: Record<string, string> = { GAPUP_DATA_BASE: location.origin };
  const token = dataClient.authStore.token;
  if (token) env.GAPUP_APP_TOKEN = token;
  return env;
}

/** 当前页面状态快照：只放回答当前问题真正有用、可 JSON 序列化的内容 */
export async function pageContext(): Promise<Record<string, unknown>> {
  const path = typeof window !== "undefined" ? window.location.pathname : "/";
  const { skills, recommendations, reviewResults, autoReviews } = getAppData();
  return {
    当前页面: path,
    页面名称: pageName(path),
    当前用户: dataClient.authStore.record?.username ?? null,
    用户角色: dataClient.authStore.record?.role ?? null,
    今日额度: await quotaSummary(),
    数据概览: {
      Skill库: skills.length,
      推荐记录: recommendations.length,
      复盘记录: reviewResults.length,
      自动复盘: autoReviews.length,
    },
    当前分析方法: skills.find((s) => s.is_default)?.name ?? "stock-gap-up",
    最近推荐: recommendations.slice(0, 3).map((r: any) => ({
      日期: r.date,
      动作: r.action,
      摘要: String(r.summary ?? "").slice(0, 120),
      推荐只数: Array.isArray(r.picks) ? r.picks.length : 0,
    })),
    Skill库列表: skills.map((s) => ({ 名称: s.name, 说明: String(s.description ?? "").slice(0, 80) })),
    数据服务地址: baUrl,
  };
}

async function quotaSummary(): Promise<string> {
  try {
    const r = await fetch("/api/gap-up/quota");
    const data = await r.json();
    if (r.ok) return `剩余 ${data.remaining} / ${data.daily_limit} 次（北京时间每日重置）`;
    return `额度查询失败：${data.error ?? r.status}`;
  } catch {
    return "额度暂不可用";
  }
}

function pageName(path: string): string {
  if (path.startsWith("/holdings")) return "持仓监控";
  if (path.startsWith("/review")) return "推荐复盘";
  if (path.startsWith("/weekly")) return "周度总结";
  if (path.startsWith("/skills")) return "Skill 库";
  return "次日上涨推荐";
}

/**
 * 在可见会话上声明页面上下文与业务 CLI。
 * CLI 安装成功后 SDK 才会保留 getContext，因此调用方应在会话就绪后立刻 await。
 * 身份说明：会话创建时已通过 SessionConfig.env 注入 GAPUP_APP_TOKEN（当前登录用户），
 * CLI 请求自动携带该身份；额度与权限由网关服务端强制，不可绕过。
 */
export async function attachAppCapabilities(session: AgentSession): Promise<void> {
  await client?.sessions.setSessionEnv(session.sessionId, sessionEnv());
  await session.attachApp({
    cli: { command: CLI_COMMAND, runtime: "python", source: cliSourceUrl() },
    getContext: () => pageContext(),
  });
}

/** 只声明页面上下文（无 CLI 时的降级路径，例如 CLI 资源不可达） */
export async function attachPageContextOnly(session: AgentSession): Promise<void> {
  await session.attachApp({ getContext: () => pageContext() });
}

/**
 * 会话能力声明统一入口：先装业务 CLI + 页面上下文；CLI 失败时退化为仅页面上下文，
 * 并把失败原因写到控制台（不静默伪装成已安装）。
 */
export async function declareSessionApp(session: AgentSession): Promise<void> {
  try {
    await attachAppCapabilities(session);
  } catch (error) {
    console.error("[blade] 业务 CLI 安装失败，已降级为仅页面上下文：", error);
    await attachPageContextOnly(session).catch(() => { /* 上下文声明失败不阻塞对话 */ });
  }
}
