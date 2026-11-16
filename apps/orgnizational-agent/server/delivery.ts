import type { DeliveryReceipt } from '@blade-hq/agent-client';

/**
 * SDK 的 `send` 返回送达回执而不是 boolean：只有服务端明确接收了这次输入，
 * 才能当作提交成功。其他状态（rejected / not_found / unknown）都要让调用方
 * 报错并保留原输入，不能按“已发出”处理。
 */
export function accepted(receipt: DeliveryReceipt | null | undefined): boolean {
  return receipt?.status === 'accepted';
}
