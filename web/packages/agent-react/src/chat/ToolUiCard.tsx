import type { ToolUiCard as ToolUiCardData } from "@blade-hq/agent-client/internal"
import { ToolUiCardView } from "../components/ToolUiCardView"
import { useChatEnvironment } from "./runtime/environment"

/** 消息里的 tool_ui 卡片：宿主注入了渲染器就用宿主的（内置 Web 的资源桥接），否则用 SDK 的。 */
export function ToolUiCard({ card, sessionId }: { card: ToolUiCardData; sessionId: string }) {
  const Injected = useChatEnvironment().ToolUiCard
  if (Injected) return <Injected card={card} sessionId={sessionId} />
  return <ToolUiCardView card={card} sessionId={sessionId} />
}
