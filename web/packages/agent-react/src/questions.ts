/**
 * Standalone shadcn Questionnaire cards for hosts that own their timeline.
 * This optional entry requires React 19+, matching @shadcn/react. The existing
 * ChatView renderer retains its React 18 support and does not load this entry.
 */
export { QuestionnaireQuestionBlock, QuestionnaireQuestionBlock as AskUserQuestionBlock } from "./chat/QuestionnaireQuestionBlock"
export type { AskUserQuestionData, AskUserAnswerData } from "@blade-hq/agent-client"
