/**
 * 聊天动作（发送、停止、等待消息队列）的实现在 agent-react，读的是 SessionSourceProvider 提供的会话
 * （内置 Web 的会话登记表，见 chat-host）。这里只保留原来的导入路径。
 */
export { useChatActions } from "@blade-hq/agent-react/internal"
