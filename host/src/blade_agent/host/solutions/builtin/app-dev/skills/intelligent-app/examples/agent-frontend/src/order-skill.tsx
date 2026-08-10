// 交给智能体的 Skill：告诉它怎么调用这个应用自己的订单接口。
// Skill 只写"什么时候用、参数怎么给、有哪些坑"，真正干活的是应用自己的 API。
//
// 建会话时通过 skills 传进去，只属于这个会话，不进 skill registry。
export function buildOrderSkill(appBaseUrl: string) {
  return {
    // 必须是小写的「组织/名称」两段式
    name: "demo/order-query",
    files: [
      {
        // 必须有根目录 SKILL.md
        path: "SKILL.md",
        content: `---
name: 订单查询
description: 用户问订单情况（有多少单、谁的单、金额多少、哪些待付款/退款中）时使用，通过本应用的接口查真实数据
---

# 订单查询

**不要凭印象回答订单问题，也不要编造单号。** 用户问到订单就调下面的接口拿真实数据。

\`\`\`bash
curl -s '${appBaseUrl}/api/orders'
curl -s '${appBaseUrl}/api/orders?status=待付款'
curl -s '${appBaseUrl}/api/orders?owner=周敏&minAmount=5000'
\`\`\`

参数都可以省略，省略就是不过滤：

- \`status\`：已发货 / 待付款 / 退款中 / 已完成，必须原样传中文，不要翻译
- \`owner\`：负责人姓名
- \`minAmount\`：金额下限，含等于

返回形如 \`{"total":2,"amount":17100,"items":[{"id":"SO-1024",...}]}\`。
\`amount\` 是筛选后的合计，直接用它回答"一共多少钱"，不要自己把 items 加一遍。

回答时报单号和客户名，别只说数量。查不到就直说没有符合条件的单，不要放宽条件再查一次。
`,
      },
    ],
  }
}
