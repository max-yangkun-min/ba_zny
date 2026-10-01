package tools

import (
	"context"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
)

func (*fakeEnvironment) ReadFileStream(context.Context, string) (*execution.FileStream, error) {
	return nil, errors.New("unexpected PDF read")
}
func (*backgroundExecution) ReadFileStream(context.Context, string) (*execution.FileStream, error) {
	return nil, errors.New("unexpected PDF read")
}
func (*inputExecution) ReadFileStream(context.Context, string) (*execution.FileStream, error) {
	return nil, errors.New("unexpected PDF read")
}
func (*planWriteEnv) ReadFileStream(context.Context, string) (*execution.FileStream, error) {
	return nil, errors.New("unexpected PDF read")
}
