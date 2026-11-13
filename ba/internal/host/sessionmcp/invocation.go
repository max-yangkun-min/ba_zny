package sessionmcp

import "context"

// Invocation belongs to one call, never to the pooled session connection.
type Invocation struct {
	ExecutionID string `json:"executionId,omitempty"`
	RequestID   string `json:"requestId,omitempty"`
	ToolCallID  string `json:"toolCallId,omitempty"`
	InnerCallID string `json:"innerCallId,omitempty"`
}
type invocationKey struct{}

func WithInvocation(ctx context.Context, call Invocation) context.Context {
	return context.WithValue(ctx, invocationKey{}, call)
}
func InvocationFromContext(ctx context.Context) Invocation {
	call, _ := ctx.Value(invocationKey{}).(Invocation)
	return call
}
