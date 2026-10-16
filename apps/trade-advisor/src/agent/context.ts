
import type { AgentSession } from "@blade-hq/agent-client";
import { getAppData } from "../store";
import { baUrl, client } from "../blade";
import { dataClient } from "../data-client";

export const CLI_COMMAND = "gap-up-data";

export function cliSourceUrl(): string {
  return new URL("/agent/gap_up_cli.py", location.href).href;
}

export function currentUserId(): string {
  return dataClient.authStore.record?.id ?? "anonymous";
}

export function sessionEnv(): Record<string, string> {
  const env: Record<string, string> = { GAPUP_DATA_BASE: location.origin };
  const token = dataClient.authStore.token;
  if (token) env.GAPUP_APP_TOKEN = token;
  return env;
}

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

export async function attachAppCapabilities(session: AgentSession): Promise<void> {
  await client?.sessions.setSessionEnv(session.sessionId, sessionEnv());
  await session.attachApp({
    cli: { command: CLI_COMMAND, runtime: "python", source: cliSourceUrl() },
    getContext: () => pageContext(),
  });
}

export async function attachPageContextOnly(session: AgentSession): Promise<void> {
  await session.attachApp({ getContext: () => pageContext() });
}

export async function declareSessionApp(session: AgentSession): Promise<void> {
  try {
    await attachAppCapabilities(session);
  } catch (error) {
    console.error("[blade] 业务 CLI 安装失败，已降级为仅页面上下文：", error);
    await attachPageContextOnly(session).catch(() => {   });
  }
}
