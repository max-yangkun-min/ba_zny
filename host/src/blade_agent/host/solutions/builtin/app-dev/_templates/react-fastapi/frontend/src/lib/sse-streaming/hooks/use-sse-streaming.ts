import { useCallback, useRef, useState, useEffect } from 'react';
import type { 
    NewUserMessage, 
    EventData, 
    StreamEvent,
    EventListener,
    EventFilter,
    EventUnsubscribe,
    PlanningItem
} from '../types';

interface UseSSEStreamingProps {
    sessionId: string;
    backendUrl: string;
    authToken?: string;
    onStreamContent: (content: string) => void;
    onEventMessage: (
        eventId: string,
        eventType: string,
        data: unknown,
        agentId?: string,
        agentName?: string,
    ) => void;
    onFinalizeContent: () => void;
}

export function useSSEStreaming({
    sessionId,
    backendUrl,
    authToken,
    onStreamContent,
    onEventMessage,
    onFinalizeContent,
}: UseSSEStreamingProps) {
    const [isStreaming, setIsStreaming] = useState(false);
    const [planState, setPlanState] = useState<PlanningItem[] | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(
        null,
    );
    
    // 事件订阅系统
    const eventSubscriptionsRef = useRef<Map<string, { filter: EventFilter; listener: EventListener }[]>>(new Map());
    
    const subscribe = useCallback((eventType: string, filter: EventFilter, listener: EventListener): EventUnsubscribe => {
        const subscriptions = eventSubscriptionsRef.current.get(eventType) || [];
        subscriptions.push({ filter, listener });
        eventSubscriptionsRef.current.set(eventType, subscriptions);
        
        // 返回取消订阅函数
        return () => {
            const currentSubscriptions = eventSubscriptionsRef.current.get(eventType) || [];
            const filteredSubscriptions = currentSubscriptions.filter(
                sub => sub.filter !== filter || sub.listener !== listener
            );
            if (filteredSubscriptions.length > 0) {
                eventSubscriptionsRef.current.set(eventType, filteredSubscriptions);
            } else {
                eventSubscriptionsRef.current.delete(eventType);
            }
        };
    }, []);
    
    const notifySubscribers = useCallback((event: StreamEvent) => {
        const subscriptions = eventSubscriptionsRef.current.get(event.event_type) || [];
        subscriptions.forEach(({ filter, listener }) => {
            try {
                if (filter(event)) {
                    listener(event);
                }
            } catch (error) {
                console.error('事件订阅处理失败:', error);
            }
        });
    }, []);

    const cleanupSSEConnection = useCallback(() => {
        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
            abortControllerRef.current = null;
        }

        if (readerRef.current) {
            readerRef.current.cancel().catch(() => {
                // 忽略取消时的错误
            });
            readerRef.current = null;
        }

        setIsStreaming(false);
    }, []);

    const sendMessage = useCallback(
        async (message: NewUserMessage) => {
            if (!sessionId) return;

            setIsStreaming(true);

            try {
                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                };

                if (authToken) {
                    headers['Authorization'] = `Basic ${authToken}`;
                }

                const response = await fetch(
                    `${backendUrl}/agent/v1/${sessionId}/chat`,
                    {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({
                            input_type: 'user_message',
                            input_data: message,
                        }),
                        credentials: 'include',
                    },
                );

                if (!response.ok) throw new Error('请求失败');

                const reader = response.body?.getReader();
                if (!reader) throw new Error('无法读取响应流');

                readerRef.current = reader;
                let buffer = '';

                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;

                    buffer += new TextDecoder().decode(value);
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';

                    for (const line of lines) {
                        if (!line.trim()) continue;

                        try {
                            const event: StreamEvent = JSON.parse(
                                line.replace('data:', ''),
                            );

                            if (event.response_type === 'token') {
                                const content =
                                    (event.data as EventData)?.content || '';
                                onStreamContent(content);
                            } else if (event.response_type === 'event') {
                                // 先处理之前累积的内容
                                onFinalizeContent();

                                // 通知事件订阅者
                                notifySubscribers(event);

                                // 对于非 planning 事件，调用默认处理函数
                                // planning 事件由内部自动处理，不传递给外部
                                if (event.event_type !== 'planning') {
                                    onEventMessage(
                                        event.event_id,
                                        event.event_type,
                                        event.data,
                                        event.source.agent_id,
                                        event.source.agent_name,
                                    );
                                }
                            }
                        } catch (error) {
                            console.error('解析事件失败:', error);
                        }
                    }
                }
            } catch (error) {
                console.error('发送消息失败:', error);
            } finally {
                setTimeout(() => {
                    setIsStreaming(false);
                    onFinalizeContent();
                }, 10);
            }
        },
        [
            sessionId,
            backendUrl,
            authToken,
            onStreamContent,
            onEventMessage,
            onFinalizeContent,
            notifySubscribers,
        ],
    );

    const stopStreaming = useCallback(async () => {
        if (!sessionId) return;

        try {
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
            };

            if (authToken) {
                headers['Authorization'] = `Basic ${authToken}`;
            }

            await fetch(`${backendUrl}/agent/v1/${sessionId}/chat/stop`, {
                method: 'POST',
                headers,
                credentials: 'include',
            });

            setIsStreaming(false);
        } catch (error) {
            console.error('停止响应失败:', error);
        }
    }, [sessionId, backendUrl, authToken]);

    // 内部自动订阅 planning 事件
    useEffect(() => {
        const unsubscribe = subscribe(
            'planning',
            () => true, // 接受所有 planning 事件
            (event) => {
                const planningData = event.data as PlanningItem[];
                setPlanState(planningData);
            }
        );
        
        return unsubscribe;
    }, [subscribe]);

    return {
        isStreaming,
        sendMessage,
        stopStreaming,
        cleanupSSEConnection,
        subscribe,
        planState, // 对外暴露 plan 状态
    };
}