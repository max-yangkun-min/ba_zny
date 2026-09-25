import { MessageList as SharedMessageList } from "@blade-hq/agent-react/internal"
import { withChatRuntimeEnvironment } from "./chat-environment"

/** 给运行时加载的方案布局用的消息列表（带内置 Web 的完整聊天环境）。 */
export const MessageList = withChatRuntimeEnvironment(SharedMessageList)
