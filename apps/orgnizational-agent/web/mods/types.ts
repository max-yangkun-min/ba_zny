export interface RuntimeAttentionView {
  id: string;
  question: string;
  toolCallId: string | null;
  questions: { question: string; options: { label: string; description: string }[]; multiSelect?: boolean }[];
  createdAt: string;
}

export interface RuntimePendingView {
  kind: 'self' | 'external' | 'agent';
  actor: string;
  role?: string;
  ruleId?: string;
  chainId?: string;
  nodeId?: string;
  need?: 'contacted' | 'approved';
}

export interface RuntimeEventView { id: string; type: string; text: string; createdAt: string }

/** 运行事项的稳定 UI 投影；mod 只消费这个结构，不直接读数据库。 */
export interface RuntimeItemView {
  id: string;
  issueKey: string;
  itemType: string;
  title: string;
  source: string;
  content: string;
  stageId: string;
  stageName: string;
  /** 当前阶段没有下一节点时为 true；本人确认/完成它会直接结单。 */
  isLastStage: boolean;
  pending: RuntimePendingView;
  assigneeId: string | null;
  reporterId: string;
  priority: string | null;
  dueAt: string | null;
  labels: string[];
  status: 'active' | 'completed';
  completedAt: string | null;
  attention: RuntimeAttentionView | null;
  agentSessionId: string | null;
  agentStatus: string | null;
  sessionUrl: string | null;
  createdAt: string;
  updatedAt: string;
  events: RuntimeEventView[];
}

export interface StageView { id: string; name: string; order: number }

export interface WorkbenchPageInfo {
  userName: string;
  workbenchName: string;
  position: string;
  version: number;
  counts: { agent: number; self: number; external: number };
  total: number;
  onCreate: () => void;
  onFlow: () => void;
}

export interface WorkbenchModProps {
  items: RuntimeItemView[];
  stages: StageView[];
  theme: string;
  fontScale: string;
  memberNames: Record<string, string>;
  onOpen: (itemId: string) => void;
  page?: WorkbenchPageInfo;
  controls?: React.ReactNode;
}

export interface WorkbenchMod {
  id: string;
  name: string;
  description: string;
  themes: string[]; // 空数组表示这个 Mod 没有可选主题
  fullPage?: boolean;
  component: (props: WorkbenchModProps) => React.ReactNode;
}
