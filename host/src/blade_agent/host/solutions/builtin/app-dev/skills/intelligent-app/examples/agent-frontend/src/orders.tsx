// 应用自己的业务数据和查询接口——"智能体回调原生系统"回调的就是它。
export interface Order {
  id: string
  customer: string
  amount: number
  status: "已发货" | "待付款" | "退款中" | "已完成"
  owner: string
}

export const ORDERS: Order[] = [
  { id: "SO-1024", customer: "海城食品", amount: 12800, status: "已发货", owner: "周敏" },
  { id: "SO-1025", customer: "云岭建材", amount: 4300, status: "待付款", owner: "周敏" },
  { id: "SO-1026", customer: "明和电子", amount: 20600, status: "退款中", owner: "李航" },
  { id: "SO-1027", customer: "远通物流", amount: 7900, status: "已完成", owner: "李航" },
]

/** 一个真实业务查询：按状态、负责人、最小金额筛，顺带给个合计 */
export function queryOrders(filter: { status?: string; owner?: string; minAmount?: number } = {}) {
  const items = ORDERS.filter(
    (o) =>
      (!filter.status || o.status === filter.status) &&
      (!filter.owner || o.owner === filter.owner) &&
      (filter.minAmount === undefined || o.amount >= filter.minAmount),
  )
  return { total: items.length, amount: items.reduce((s, o) => s + o.amount, 0), items }
}

/** 挂到自己的 HTTP 服务上：GET /api/orders?status=待付款&owner=周敏&minAmount=1000 */
export function handleOrdersRequest(url: string): unknown | null {
  if (!url.startsWith("/api/orders")) return null
  const params = new URL(url, "http://x").searchParams
  return queryOrders({
    status: params.get("status") ?? undefined,
    owner: params.get("owner") ?? undefined,
    minAmount: params.get("minAmount") ? Number(params.get("minAmount")) : undefined,
  })
}
