import type { PreparedSendOptions } from '@blade-hq/agent-client';

export type TaskStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopping' | 'stopped';
export type DeliveryStatus = 'pending' | 'sent' | 'failed' | 'uncertain';
export interface Attachment { id: string; name: string; mime: string; size: number }
export interface Artifact extends Attachment { sequence: number; createdAt: string }
export type ArtifactCursor = Pick<Artifact, 'sequence' | 'id'>;
export interface UserMessage {
  id: string;
  sequence: number;
  role: 'user' | 'assistant';
  content: string;
  attachments: Attachment[];
  createdAt: string;
  replyTo: string | null;
  delivery: DeliveryStatus;
}
export interface Task {
  id: string; title: string; instruction: string; status: TaskStatus;
  createdAt: string; updatedAt: string; error: string | null;
}
export interface DebugEntry { id: number; conversationId: string; kind: string; data?: unknown; createdAt: string }
export interface AssistantActivity { phase: 'idle' | 'working' | 'waiting' | 'reconnecting'; description: string; detail?: string; animation?: 'thinking' | 'working'; updatedAt: number }
export interface Conversation { configurationError?: string; activity?: AssistantActivity; baUrl: string | null; id: string; taskId: string | null; title: string; status: string; error: string | null }
export interface Profile { id: string; name: string; avatar: string | null; isAdmin?: boolean }
export interface ModelSettings { model: string; reasoningLevel: NonNullable<PreparedSendOptions['reasoningLevel']> | null; thinking: boolean }
export interface Snapshot { messages: UserMessage[]; tasks: Task[]; conversations: Conversation[]; cursor: number }
/** One event pushed by an external system, as the 事件 list shows it. */
export interface ChannelEvent {
  id: number;
  eventUid: string;
  platform: string;
  chatId: string;
  chatType: string;
  title: string;
  senderId: string;
  senderName: string;
  content: string;
  mentionsMe: boolean;
  /** Caller-supplied source name; null on rows that were not pushed. */
  pushSource: string | null;
  /** The caller's own message id. */
  messageId: string;
  status: string;
  reason: string | null;
  createdAt: string;
}
export const CHANNEL_STATUS_LABELS: Record<string, string> = {
  pending: '待处理', routed: '已排队', consumed: '已处理', dropped: '已忽略', failed: '失败',
};

export const TASK_LABELS: Record<TaskStatus, string> = {
  queued: '等待执行', running: '进行中', waiting: '等待信息', succeeded: '已完成',
  failed: '未完成', stopping: '正在停止', stopped: '已停止',
};
