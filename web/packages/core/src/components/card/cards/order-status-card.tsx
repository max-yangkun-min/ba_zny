import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"
import { AlertCircle, CheckCircle, Clock, Package, Truck } from "lucide-react"

type OrderStatus = "pending" | "confirmed" | "shipped" | "delivering" | "delivered" | "cancelled"

interface LogisticsInfo {
  trackingNumber: string
  carrier: string
  currentLocation?: string
  estimatedDelivery?: string
  lastUpdate?: string
  status: "picked_up" | "in_transit" | "out_for_delivery" | "delivered"
}

interface OrderStatusPayload {
  orderId: string
  status: OrderStatus
  orderDate: string
  totalAmount: number
  itemCount: number
  logistics?: LogisticsInfo
  nextAction?: string
  platform: string
}

const statusConfig = {
  pending: {
    text: "待确认",
    color: "bg-yellow-500/10 text-yellow-400",
    icon: Clock,
    description: "订单已提交，等待确认",
  },
  confirmed: {
    text: "已确认",
    color: "bg-blue-500/10 text-blue-400",
    icon: CheckCircle,
    description: "订单已确认，准备发货",
  },
  shipped: {
    text: "已发货",
    color: "bg-purple-500/10 text-purple-400",
    icon: Package,
    description: "商品已发出",
  },
  delivering: {
    text: "配送中",
    color: "bg-indigo-500/10 text-indigo-400",
    icon: Truck,
    description: "商品正在配送途中",
  },
  delivered: {
    text: "已送达",
    color: "bg-green-500/10 text-green-400",
    icon: CheckCircle,
    description: "订单已完成",
  },
  cancelled: {
    text: "已取消",
    color: "bg-red-500/10 text-red-400",
    icon: AlertCircle,
    description: "订单已取消",
  },
} as const

const logisticsStatusConfig = {
  picked_up: "已揽收",
  in_transit: "运输中",
  out_for_delivery: "派送中",
  delivered: "已送达",
} as const

export function OrderStatusCard({ card }: CardComponentProps) {
  const payload = card.payload as OrderStatusPayload | undefined

  if (!payload || !payload.orderId) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-sm text-red-400">订单状态卡片数据格式错误：需要 orderId</p>
      </div>
    )
  }

  const currentStatus = statusConfig[payload.status] ?? statusConfig.pending
  const StatusIcon = currentStatus.icon

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-sm">
      {/* 卡片标题 */}
      <div className="mb-4 flex items-start justify-between">
        <div>
          {card.title && (
            <h3 className="mb-1 text-lg font-semibold text-[hsl(var(--foreground))]">
              {card.title}
            </h3>
          )}
          <p className="text-sm text-[hsl(var(--muted-foreground))]">订单号: {payload.orderId}</p>
        </div>
        <div
          className={cn(
            "flex items-center gap-1 rounded-full px-3 py-1 text-sm font-medium",
            currentStatus.color,
          )}
        >
          <StatusIcon className="h-4 w-4" />
          {currentStatus.text}
        </div>
      </div>

      {/* 订单基本信息 */}
      <div className="mb-4 grid grid-cols-2 gap-4 rounded-md bg-[hsl(var(--muted)/0.3)] p-3">
        <div>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">下单时间</p>
          <p className="text-sm font-medium">{payload.orderDate}</p>
        </div>
        <div>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">订单金额</p>
          <p className="text-sm font-medium">¥{payload.totalAmount}</p>
        </div>
        <div>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">商品数量</p>
          <p className="text-sm font-medium">{payload.itemCount} 件</p>
        </div>
        <div>
          <p className="text-xs text-[hsl(var(--muted-foreground))]">购买平台</p>
          <p className="text-sm font-medium">{payload.platform}</p>
        </div>
      </div>

      {/* 订单状态描述 */}
      <div className="mb-4">
        <p className="text-sm text-[hsl(var(--foreground))]">{currentStatus.description}</p>
        {payload.nextAction && (
          <p className="mt-1 text-sm text-[hsl(var(--primary))]">下一步: {payload.nextAction}</p>
        )}
      </div>

      {/* 物流信息 */}
      {payload.logistics && (
        <div className="mb-4 border-t border-[hsl(var(--border))] pt-4">
          <h4 className="mb-3 flex items-center gap-2 text-sm font-medium">
            <Truck className="h-4 w-4" />
            物流信息
          </h4>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-[hsl(var(--muted-foreground))]">运单号:</span>
              <span className="font-mono">{payload.logistics.trackingNumber}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[hsl(var(--muted-foreground))]">承运商:</span>
              <span>{payload.logistics.carrier}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[hsl(var(--muted-foreground))]">状态:</span>
              <span className="text-[hsl(var(--primary))]">
                {logisticsStatusConfig[payload.logistics.status]}
              </span>
            </div>
            {payload.logistics.currentLocation && (
              <div className="flex justify-between">
                <span className="text-[hsl(var(--muted-foreground))]">当前位置:</span>
                <span>{payload.logistics.currentLocation}</span>
              </div>
            )}
            {payload.logistics.estimatedDelivery && (
              <div className="flex justify-between">
                <span className="text-[hsl(var(--muted-foreground))]">预计送达:</span>
                <span className="text-green-400">{payload.logistics.estimatedDelivery}</span>
              </div>
            )}
            {payload.logistics.lastUpdate && (
              <div className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                最后更新: {payload.logistics.lastUpdate}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
