/**
 * SSE 事件相关类型定义
 * 从项目的 types/api_types.ts 复制而来，保证模块独立性
 */

// 事件数据联合类型
export interface EventData {
    message?: string;
    content?: string;
    is_final_token?: boolean;
    error_code?: string;
    error_message?: string;
}

// 工具调用数据
export interface ToolCallData {
    id: string;
    name: string;
    tool_name: string;
    args: Record<string, unknown>;
}

// 工具结果数据
export interface ToolResultData {
    content: string;
    name: string;
    tool_call_id: string;
    tool_name: string;
}

// 组使用事件数据
export interface GroupUseData {
    task: string;
    group_use_id: string;
    group_name: string;
}

// 组使用结果事件数据
export interface GroupUseResultData {
    group_use_id: string;
    group_name: string;
    task: string;
    result: string;
}

// 智能体使用事件数据
export interface AgentUseData {
    agent_id: string;
    agent_name: string;
    task_id: string | null;
    task: string;
}

// 智能体使用结果事件数据
export interface AgentUseResultData {
    agent_id: string;
    agent_name: string;
    task_id: string | null;
    result: string;
}

// 自定义智能体使用事件数据
export interface CustomAgentUseData {
    agent_id: string;
    agent_name: string;
    args: Record<string, unknown>;
}

// 规划项数据
export interface PlanningItem {
    id: string;
    parent_id: string | null;
    task: string;
    agent_or_tool_id: string;
    agent_name: string;
    status: 'waiting' | 'running' | 'success' | 'failed' | 'canceled';
}

// 错误事件数据
export type ErrorData = string;

// 智能体开始事件数据
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface AgentStartData {
    // 空对象，agent_name在source中
}

// 智能体结束事件数据
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface AgentEndData {
    // 空对象，agent_name在source中
}

// 流事件类型
export interface StreamEvent {
    event_id: string;
    event_type: string;
    response_type: 'token' | 'event';
    source: {
        agent_id: string;
        agent_name: string;
    };
    data:
        | EventData
        | GroupUseData
        | GroupUseResultData
        | AgentUseData
        | AgentUseResultData
        | CustomAgentUseData
        | ToolCallData
        | ToolResultData
        | PlanningItem[]
        | ErrorData
        | AgentStartData
        | AgentEndData;
    is_end?: boolean;
    end_reason?: string;
}

// 文件附件类型
export interface TextFileAttachment {
    type?: 'text_file';
    path: string;
}

// 用户消息类型
export interface NewUserMessage {
    content: string;
    attachments?: TextFileAttachment[];
}