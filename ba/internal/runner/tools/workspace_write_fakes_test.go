package tools

import "context"

func (e *fakeEnvironment) WriteWorkspaceFile(ctx context.Context, name, _ string, content []byte, tags ...string) error {
	return e.WriteFile(ctx, name, content, tags...)
}
func (e *backgroundExecution) WriteWorkspaceFile(ctx context.Context, name, _ string, content []byte, tags ...string) error {
	return e.WriteFile(ctx, name, content, tags...)
}
func (e *planWriteEnv) WriteWorkspaceFile(ctx context.Context, name, _ string, content []byte, tags ...string) error {
	return e.WriteFile(ctx, name, content, tags...)
}
func (e *inputExecution) WriteWorkspaceFile(ctx context.Context, name, _ string, content []byte, tags ...string) error {
	return e.WriteFile(ctx, name, content, tags...)
}
