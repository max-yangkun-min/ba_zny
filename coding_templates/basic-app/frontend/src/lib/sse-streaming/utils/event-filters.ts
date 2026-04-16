/**
 * 事件过滤器工厂函数
 */

import type { StreamEvent } from '../types';

export const EventFilters = {
    // 接受所有事件
    all: () => true,
    
    // 按事件类型过滤
    byType: (eventType: string) => (event: StreamEvent) => event.event_type === eventType,
    
    // 按代理 ID 过滤
    byAgentId: (agentId: string) => (event: StreamEvent) => event.source?.agent_id === agentId,
    
    // 按代理名称过滤
    byAgentName: (agentName: string) => (event: StreamEvent) => event.source?.agent_name === agentName,
    
    // 组合过滤器
    and: (...filters: Array<(event: StreamEvent) => boolean>) => 
        (event: StreamEvent) => filters.every(filter => filter(event)),
    
    // 或过滤器
    or: (...filters: Array<(event: StreamEvent) => boolean>) => 
        (event: StreamEvent) => filters.some(filter => filter(event)),
};