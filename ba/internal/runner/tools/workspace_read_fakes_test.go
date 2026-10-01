package tools

import "context"

func (e *fakeEnvironment) ReadWorkspaceFile(ctx context.Context, name, _ string, limit int) ([]byte, error) {
	return e.ReadFile(ctx, name, limit)
}
func (e *backgroundExecution) ReadWorkspaceFile(ctx context.Context, name, _ string, limit int) ([]byte, error) {
	return e.ReadFile(ctx, name, limit)
}
func (e *planWriteEnv) ReadWorkspaceFile(ctx context.Context, name, _ string, limit int) ([]byte, error) {
	return e.ReadFile(ctx, name, limit)
}
func (e *inputExecution) ReadWorkspaceFile(ctx context.Context, name, _ string, limit int) ([]byte, error) {
	return e.ReadFile(ctx, name, limit)
}
