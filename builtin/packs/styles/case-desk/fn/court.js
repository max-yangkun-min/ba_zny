export default function ({ event }) {
  const payload = event?.payload;
  const text = typeof payload === "string" ? payload :
    [payload?.subject, payload?.body, payload?.text, payload?.content].filter(Boolean).join("\n");
  const number = text.match(/案号\s*[:：]?\s*([^\s，,。；;]+)/);
  if (!text.includes("传票") || !number) return { match: false };
  const caseNo = number[1];
  return {
    match: true,
    tag: `case:${caseNo}`,
    vars: { case_no: caseNo },
    message: `${payload?.simulated === true ? "【模拟来函】请在案件记录写入 simulated: true。" : "【正式来函】案件记录应为 simulated: false。"}\n法院传票（案号 ${caseNo}）\n${text}`,
  };
}
