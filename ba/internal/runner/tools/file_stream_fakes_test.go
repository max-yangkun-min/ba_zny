package tools

import (
	"bytes"
	"context"
	"io"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
)

func fakeFileStream(data []byte, err error) (*execution.FileStream, error) {
	if err != nil {
		return nil, err
	}
	return &execution.FileStream{ReadCloser: io.NopCloser(bytes.NewReader(data)), Size: int64(len(data))}, nil
}
func (e *fakeEnvironment) ReadFileStream(ctx context.Context, path string) (*execution.FileStream, error) {
	return fakeFileStream(e.ReadFile(ctx, path, 0))
}
func (e *backgroundExecution) ReadFileStream(ctx context.Context, path string) (*execution.FileStream, error) {
	return fakeFileStream(e.ReadFile(ctx, path, 0))
}
func (e *inputExecution) ReadFileStream(ctx context.Context, path string) (*execution.FileStream, error) {
	return fakeFileStream(e.ReadFile(ctx, path, 0))
}
func (e *planWriteEnv) ReadFileStream(ctx context.Context, path string) (*execution.FileStream, error) {
	return fakeFileStream(e.ReadFile(ctx, path, 0))
}
func (e *fileIdentityEnvironment) ReadFileStream(ctx context.Context, path string) (*execution.FileStream, error) {
	return fakeFileStream(e.ReadFile(ctx, path, 0))
}
