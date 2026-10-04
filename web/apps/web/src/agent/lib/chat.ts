// 保留 Web 导入门面；纯消息规则由 agent-client 唯一维护。
export {
  buildMessageContent,
  extractTextAttachments,
  isHiddenInternalMessage,
  normalizeMessageContent,
} from "@blade-hq/agent-client/internal"
export type { ParsedTextAttachment, ParsedTextContext } from "@blade-hq/agent-client/internal"
export {
  contentPreview,
  getFileParts,
  getImageParts,
  getTextContent,
  groupMessagesByLoop,
  transformSlashCommand,
} from "@blade-hq/agent-client"
export type { SkillMentionAvailability } from "@blade-hq/agent-client"
