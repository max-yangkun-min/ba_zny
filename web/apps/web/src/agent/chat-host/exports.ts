import { MessageList as SharedMessageList } from "@blade-hq/agent-react/internal"
import { withChatRuntimeEnvironment } from "./chat-environment"

export const MessageList = withChatRuntimeEnvironment(SharedMessageList)
