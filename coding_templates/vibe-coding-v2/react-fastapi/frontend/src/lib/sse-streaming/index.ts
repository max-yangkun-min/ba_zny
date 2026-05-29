/**
 * SSE Streaming 模块主导出文件
 * 
 * 这个模块提供了独立的 SSE 流式处理功能，专注于：
 * - Server-Sent Events 处理
 * - 事件订阅系统
 * - 流式消息处理
 * 
 * @example
 * ```typescript
 * import { useSSEStreaming, EventFilters } from '@/lib/sse-streaming';
 * 
 * function ChatComponent() {
 *   const { isStreaming, sendMessage, subscribe } = useSSEStreaming({
 *     sessionId: 'session-123',
 *     backendUrl: 'http://localhost:5001',
 *     authToken: 'your-token',
 *     onStreamContent: (content) => console.log('Token:', content),
 *     onEventMessage: (id, type, data) => console.log('Event:', type, data),
 *     onFinalizeContent: () => console.log('Content finalized')
 *   });
 * 
 *   // 订阅特定事件
 *   useEffect(() => {
 *     const unsubscribe = subscribe('planning', EventFilters.all(), (event) => {
 *       console.log('Planning event:', event);
 *     });
 *     return unsubscribe;
 *   }, [subscribe]);
 * 
 *   return (
 *     <button onClick={() => sendMessage({ content: 'Hello' })}>
 *       Send Message
 *     </button>
 *   );
 * }
 * ```
 */

// 主要 Hook
export { useSSEStreaming } from './hooks/use-sse-streaming';

// 类型定义
export * from './types';

// 工具函数
export { EventFilters } from './utils/event-filters';
