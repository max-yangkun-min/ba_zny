/** 自动解读只读已有授权；显式点击才允许打开登录窗口。 */
export async function authorizeInterpretation(client: any, explicit: boolean): Promise<boolean> {
  if (!client) throw new Error("Blade Agent 服务地址不可用，请检查设置");
  if (client.hasToken()) return true;
  if (!explicit) return false;
  await client.auth.login();
  if (!client.hasToken()) throw new Error("授权未完成，请重新登录 Blade Agent");
  return true;
}
const text = (v: unknown): string => typeof v === "string" ? v : "";
/** 模型只写独立文字字段，规则对象中的数值、顺序及依据均保持原值。 */
export function applyInterpretation(rule: any, model: any, raw: string) {
  const rows = Array.isArray(model?.picks) ? model.picks : [];
  const picks = (rule.picks || []).map((p: any) => {
    const m = rows.find((r: any) => String(r?.code) === p.code);
    const explanation = m ? [text(m.main_intent), text(m.news_lifecycle), ...(Array.isArray(m.reasons) ? m.reasons.map(text) : []), ...(Array.isArray(m.risks) ? m.risks.map(text).map((s: string) => s ? `风险：${s}` : "") : [])].filter(Boolean).join("\n") : "";
    return { ...p, ai_interpretation: explanation || text(model?.summary) || raw };
  });
  return { ...rule, picks, ai_interpretation: text(model?.summary) || raw, interpretation_status: "generated", interpretation_note: "大模型解读已生成，规则选股及评分保持原值" };
}
export function interpretationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|超时/i.test(message)) return "AI 解读超时，请重试";
  if (/401|403|auth|授权|登录|popup|closed/i.test(message)) return "Blade Agent 授权失败或窗口已关闭，请重新登录后重试";
  if (/fetch|network|cors|网络|跨域/i.test(message)) return "连接 Blade Agent 失败（网络或跨域限制），请检查连接后重试";
  return `AI 解读失败：${message}`;
}
