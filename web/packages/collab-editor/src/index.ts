export { CollabEditor, EditorModeSwitch } from "./components/CollabEditor"
export { DiffAttachment } from "./components/DiffAttachment"
export { EditorToolbar } from "./components/EditorToolbar"
export { QuoteAttachment } from "./components/QuoteAttachment"
export { SelectionQuoteButton } from "./components/SelectionQuoteButton"
export { serializeQuotesForAgent, useCoEditStore } from "./stores/co-edit-store"
export { computeFileDiff, serializeDiffsForAgent } from "./utils/diff"
export { parseFrontmatter, splitFrontmatter } from "./utils/markdown"
export type {
  CollabEditorMode,
  CollabEditorProps,
  CoEditDiffStatus,
  CoEditStoreState,
  DiffAttachmentProps,
  EditorToolbarProps,
  FileDiff,
  QuoteAttachmentProps,
  QuotePayload,
  SelectionQuoteButtonProps,
} from "./types"
