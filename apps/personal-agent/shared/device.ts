export interface DesktopDevice { hostname: string; os: 'windows' | 'darwin' | 'linux'; arch: string }
export const INPUT_CONTEXT_ID = 'pa:input-interface';
export const DEVICE_CONTEXT_ID = 'pa-message-device';
export type OperationTarget = { kind: 'sandbox' } | { kind: 'local' } | { kind: 'computer'; computerId: string };
export interface MessageOperationTarget {
  kind: OperationTarget['kind'];
  label: string;
  computerId?: string;
  os?: string | null;
}
