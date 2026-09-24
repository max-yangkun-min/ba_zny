// agent-client 的 schemas/projection 是唯一来源（#2726）：本文件只做转出，
// 保留 `@/agent/schemas/projection` 这个导入路径给消费者用，不再有第二份定义。
export type {
  ArchivedFileInfo,
  ArchivedToolCallInfo,
  ContentBlock,
  FinalArtifact,
  MemoryRef,
  PatchEnvelope,
  PendingQuestionRef,
  PostChatFollowup,
  RunTiming,
  ToolBridgeContent,
  ToolCallProjection,
  TurnProjection,
} from "@blade-hq/agent-client/internal"
