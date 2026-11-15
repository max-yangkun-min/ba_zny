export const forwardingMode = ['off','needed','all'] as const;
export type ForwardingMode = typeof forwardingMode[number];
/** Unset means the product default: sync everything. */
export function effectiveForwardingMode(value: unknown): ForwardingMode { return forwardingMode.includes(value as ForwardingMode) ? value as ForwardingMode : 'all'; }
