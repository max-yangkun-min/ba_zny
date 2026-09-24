// agent-client 的 schemas/message 是唯一来源（#2726）：本文件只做转出，
// 保留 `@/agent/schemas/message` 这个导入路径给消费者用，不再有第二份定义。
export { inferToolStatus } from "@blade-hq/agent-client/internal"
export type {
  ArchivedFileInfo,
  ArchivedToolCallInfo,
  ChatMessage,
  CompactionInfo,
  FileContentPart,
  ImageUrlContentPart,
  MemoryRefInfo,
  MessageContent,
  MessageContentPart,
  TextContentPart,
  ToolBridgeContent,
  ToolCallInfo,
} from "@blade-hq/agent-client/internal"
