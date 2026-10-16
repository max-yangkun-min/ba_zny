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
