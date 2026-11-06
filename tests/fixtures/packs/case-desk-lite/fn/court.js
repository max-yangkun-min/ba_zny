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
    message: `法院传票（案号 ${caseNo}）\n${text}`,
  };
}
