# SSE Streaming 模块

独立的 Server-Sent Events 流式处理模块，专注于 SSE 连接管理和事件订阅功能。

## 特性

- ✅ Server-Sent Events (SSE) 流式消息处理
- ✅ 事件订阅系统 (subscribe/unsubscribe)
- ✅ 自动连接管理和清理
- ✅ 完全的 TypeScript 支持
- ✅ 轻量级，易于集成

## 安装使用

### 基本使用

```typescript
import { useSSEStreaming, EventFilters } from '@/lib/sse-streaming';

function ChatComponent() {
  const { 
    isStreaming, 
    sendMessage, 
    stopStreaming, 
    subscribe,
    planState  // 自动管理的 plan 状态
  } = useSSEStreaming({
    sessionId: 'session-123',
    backendUrl: 'http://localhost:5001',
    authToken: 'your-auth-token',
    onStreamContent: (content) => {
      // 处理流式 token 内容
      console.log('Received token:', content);
    },
    onEventMessage: (eventId, eventType, data, agentId, agentName) => {
      // 处理事件消息
      console.log('Event:', eventType, data);
    },
    onFinalizeContent: () => {
      // 内容完成时的回调
      console.log('Content stream finished');
    }
  });

  return (
    <div>
      <button 
        onClick={() => sendMessage({ content: 'Hello!' })}
        disabled={isStreaming}
      >
        {isStreaming ? 'Sending...' : 'Send Message'}
      </button>
      
      {isStreaming && (
        <button onClick={stopStreaming}>
          Stop
        </button>
      )}
    </div>
  );
}
```

### Planning 状态管理

```typescript
import { useSSEStreaming } from '@/lib/sse-streaming';

function PlanningComponent() {
  const { planState } = useSSEStreaming({...});

  // planState 自动更新，无需手动订阅
  useEffect(() => {
    if (planState) {
      console.log('Planning updated:', planState);
      // 同步到你的全局状态
      setPlan(sessionId, { data: planState });
    }
  }, [planState]);

  return (
    <div>
      {planState && (
        <div>
          <h3>当前计划:</h3>
          {planState.map(item => (
            <div key={item.id}>{item.task} - {item.status}</div>
          ))}
        </div>
      )}
    </div>
  );
}
```

### 自定义事件订阅

```typescript
import { useEffect } from 'react';
import { useSSEStreaming, EventFilters } from '@/lib/sse-streaming';

function CustomEventComponent() {
  const { subscribe } = useSSEStreaming({...});

  // 订阅工具调用事件
  useEffect(() => {
    const unsubscribe = subscribe(
      'tool_call',
      EventFilters.byAgentName('Assistant'),
      (event) => {
        console.log('Tool call from Assistant:', event.data);
      }
    );
    
    return unsubscribe;
  }, [subscribe]);

  return <div>Custom event handling</div>;
}
```

### 事件过滤器

```typescript
import { EventFilters } from '@/lib/sse-streaming';

// 可用的过滤器
EventFilters.all()                    // 所有事件
EventFilters.byType('tool_call')      // 按事件类型过滤
EventFilters.byAgentId('agent-123')   // 按代理 ID 过滤
EventFilters.byAgentName('Assistant') // 按代理名称过滤

// 组合过滤器
EventFilters.and(
  EventFilters.byType('tool_call'),
  EventFilters.byAgentId('agent-123')
) // 同时满足多个条件

EventFilters.or(
  EventFilters.byType('tool_call'),
  EventFilters.byType('tool_result')
) // 满足任一条件

// 自定义过滤器
const customFilter = (event) => {
  return event.event_type === 'planning' && 
         event.source.agent_name.startsWith('Plan');
};
```

## API 参考

### useSSEStreaming

```typescript
const {
  isStreaming,      // 是否正在流式传输
  sendMessage,      // 发送消息函数
  stopStreaming,    // 停止流式传输
  subscribe         // 事件订阅函数
} = useSSEStreaming(props);
```

#### Props

| 参数 | 类型 | 描述 |
|------|------|------|
| sessionId | string | 会话 ID |
| backendUrl | string | 后端服务地址 |
| authToken | string? | 认证令牌 |
| onStreamContent | (content: string) => void | token 内容回调 |
| onEventMessage | (eventId, eventType, data, agentId?, agentName?) => void | 事件消息回调 |
| onFinalizeContent | () => void | 内容完成回调 |

#### 返回值

| 属性 | 类型 | 描述 |
|------|------|------|
| isStreaming | boolean | 当前是否在流式传输 |
| sendMessage | (message: NewUserMessage) => Promise<void> | 发送消息 |
| stopStreaming | () => Promise<void> | 停止当前传输 |
| subscribe | (eventType, filter, listener) => unsubscribe | 订阅事件 |

### 事件类型

支持的事件类型包括：
- `token` - 流式文本内容
- `tool_call` - 工具调用
- `tool_result` - 工具结果
- `agent_use` - 代理使用
- `planning` - 计划事件
- `error` - 错误事件
- 等等...

## 复制到其他项目

这个模块是完全独立的，可以直接复制 `src/lib/sse-streaming/` 文件夹到其他项目使用。

唯一的要求是：
- React 18+
- TypeScript 4.9+

## 注意事项

1. **内存管理**: 模块自动处理 SSE 连接的清理，无需手动管理
2. **错误处理**: 内置错误处理和重试机制
3. **类型安全**: 所有接口都有完整的 TypeScript 类型定义
4. **事件订阅**: 记得在 useEffect 中返回 unsubscribe 函数以避免内存泄漏
