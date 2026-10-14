package execution

import "context"

type workspaceKey struct{}

func WithWorkspace(ctx context.Context, workspace string) context.Context {
	return context.WithValue(ctx, workspaceKey{}, workspace)
}

func WorkspaceFromContext(ctx context.Context) string {
	value, _ := ctx.Value(workspaceKey{}).(string)
	return value
}
