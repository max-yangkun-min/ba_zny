import { DeviceConnection } from "./DeviceConnection"
import { ManagedConnection } from "./ManagedConnection"

// 各宿主只提供服务端回调，连接流程与链接校验由共享组件统一负责。
export function ConnectorConnection({ type, ...props }: React.ComponentProps<typeof DeviceConnection> & { type: "device" | "managed" }) {
  return type === "managed" ? <ManagedConnection {...props} /> : <DeviceConnection {...props} />
}
