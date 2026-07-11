/**
 * SSE hooks 相关类型定义
 */

import type { StreamEvent } from './events';

// 事件监听器类型
export type EventListener = (event: StreamEvent) => void;

// 事件过滤器类型 (类似 Array.filter)
export type EventFilter = (event: StreamEvent) => boolean;

// 事件订阅取消函数
export type EventUnsubscribe = () => void;