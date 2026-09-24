// agent-client 的 schemas/session 是唯一来源（#2726）：本文件只做转出，
// 保留 `@/agent/schemas/session` 这个导入路径给消费者用，不再有第二份定义。
export { DEFAULT_REPLAY_SPEED, SessionInfo, SessionStatus } from "@blade-hq/agent-client/internal"
export type {
  ModeId,
  PrimarySkillParallelMode,
  PrimarySkillSnapshot,
  PrimarySkillStageSpec,
  PrimarySkillStepSpec,
  PublishedSolutionRef,
  ReplayPreview,
  ReplaySpeed,
  ReplayState,
  SessionDetail,
  SessionPortMapping,
  SessionSearchMatch,
  SkillEditorTemplateId,
  TemplateId,
} from "@blade-hq/agent-client/internal"
