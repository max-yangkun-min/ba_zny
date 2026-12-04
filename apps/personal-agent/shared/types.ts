import type { AskUserAnswerData, AskUserQuestionData } from '@blade-hq/agent-client';
import type { MessageCard } from './cards';

export type TaskStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopping' | 'stopped';
export type DeliveryStatus = 'pending' | 'sent' | 'failed';
export interface Attachment { id: string; name: string; mime: string; size: number }
export interface Artifact extends Attachment { sequence: number; createdAt: string }
export type ArtifactCursor = Pick<Artifact, 'createdAt' | 'sequence' | 'id'>;
export interface BrowserCard { conversationId: string; tabId: string; title: string; host: string; status: string; previewRevision?: number }
export interface ConnectorCard { name: string; label: string; completed: boolean }
export interface ConfirmationOption { value: string; label: string; description?: string }
export interface ConfirmationDefinition { title: string; options: ConfirmationOption[] }
export interface ConfirmationResponse { value: string; label: string; messageId: string; respondedAt: string }
export interface ConfirmationCard extends ConfirmationDefinition { response: ConfirmationResponse | null }
export interface AskUserQuestionCard extends AskUserQuestionData {
  sourceMod?: import('./mod').ModSource | null;
  toolCallId: string;
  status: 'waiting' | 'submitting' | 'answered' | 'closed';
  answer: AskUserAnswerData | null;
}
export interface ScheduleRunCard {
  scheduleId: string; title: string;
  runs: { id: string; scheduledAt: string; status: 'running' | 'completed' | 'incomplete'; commandId: string | null; activityId: string | null; error: string | null }[];
}
export interface McpAppCardItem {
  cardId: string
  sourceId: string
  title: string
  plugin: string
  height: number
}
export interface UserMessage {
  scheduleRun?: ScheduleRunCard;
  feishuSource?: { chatId: string; chatName: string; senderId: string; senderName: string; messageId: string };
  sourceMod?: import('./mod').ModSource | null;
  operationTarget?: import('./device').MessageOperationTarget;
  connector?: ConnectorCard;
  browser?: BrowserCard;
  card?: MessageCard;
  mcpApp?: McpAppCardItem;
  confirmation?: ConfirmationCard;
  askUserQuestion?: AskUserQuestionCard;
  id: string;
  sequence: number;
  role: 'user' | 'assistant';
  content: string;
  attachments: Attachment[];
  createdAt: string;
  replyTo: string | null;
  delivery: DeliveryStatus;
  deliveryError?: string;
}
export interface Task {
  requesterConversationId?: string | null;
  id: string; title: string; instruction: string; status: TaskStatus;
  createdAt: string; updatedAt: string; error: string | null;
}
export interface DebugEntry { id: number; conversationId: string; kind: string; data?: unknown; createdAt: string }
export interface AssistantActivity { phase: 'idle' | 'working' | 'waiting' | 'reconnecting'; description: string; detail?: string; animation?: 'thinking' | 'working'; updatedAt: number }
export interface Conversation { role?: 'main' | 'worker' | 'display' | 'title' | 'assistant'; browserPreviewRevision?: number; activeExecutionId?: string | null; lastToolDescription?: string; lastToolSequence?: number; configurationError?: string; preparationError?: string; deliveryError?: string; deliveryCommandId?: string; activity?: AssistantActivity; baUrl: string | null; id: string; taskId: string | null; title: string; status: string; error: string | null }
export interface Profile { id: string; name: string; avatar: string | null; isAdmin?: boolean }
export interface ModelSettings { model: string; reasoningLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null; thinking: boolean }
export interface Snapshot { messages: UserMessage[]; tasks: Task[]; conversations: Conversation[]; works: WorkSummary[]; cursor: number }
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
  pushSource: string | null;
  messageId: string;
  status: string;
  reason: string | null;
  createdAt: string;
}
export const CHANNEL_STATUS_LABELS: Record<string, string> = {
  pending: '待处理', routed: '已排队', cancelled: '已取消', consumed: '已处理', dropped: '已忽略', failed: '失败',
};

export const TASK_LABELS: Record<TaskStatus, string> = {
  queued: '等待执行', running: '进行中', waiting: '等待信息', succeeded: '已完成',
  failed: '未完成', stopping: '正在停止', stopped: '已停止',
};

export interface WorkStep { id: number; taskId: string | null; conversationId: string; toolId: string; toolName?: string; description: string; completed: boolean; createdAt: string }
export interface WorkToolDetail { name: string; arguments: unknown; result?: unknown; mcpApp?: McpAppCardItem }
export interface WorkActivity {
  sourceMod?: import('./mod').ModSource;
  id: string; title: string; markdown: string; status: TaskStatus;
  taskIds: string[]; messageSequences: number[]; stepIds: number[]; fileIds: string[];
  createdAt: string; updatedAt: string;
}
export type WorkSummary = Omit<WorkActivity, 'markdown' | 'stepIds' | 'messageSequences' | 'fileIds'> & { titlePending?: boolean };
