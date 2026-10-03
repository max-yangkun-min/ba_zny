package tools

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
)

func fakeTextPage(data []byte, offset, limit int, err error) (execution.TextPage, error) {
	if err != nil {
		return execution.TextPage{}, err
	}
	text := decodeFileText(data)
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	if text == "" {
		lines = nil
	}
	var formatted []string
	for i := offset; i < len(lines) && i-offset < limit; i++ {
		formatted = append(formatted, fmt.Sprintf("%6d\t%s", i+1, strings.TrimSuffix(lines[i], "\r")))
	}
	content := strings.Join(formatted, "\n")
	return execution.TextPage{Content: content, ContentChars: utf8.RuneCountInString(content), TotalLines: len(lines), Checksum: checksum(text)}, nil
}
func (e *fakeEnvironment) ReadText(ctx context.Context, path string, offset, limit int) (execution.TextPage, error) {
	data, err := e.ReadFile(ctx, path, 0)
	return fakeTextPage(data, offset, limit, err)
}
func (e *backgroundExecution) ReadText(ctx context.Context, path string, offset, limit int) (execution.TextPage, error) {
	data, err := e.ReadFile(ctx, path, 0)
	return fakeTextPage(data, offset, limit, err)
}
func (e *inputExecution) ReadText(ctx context.Context, path string, offset, limit int) (execution.TextPage, error) {
	data, err := e.ReadFile(ctx, path, 0)
	return fakeTextPage(data, offset, limit, err)
}
func (e *planWriteEnv) ReadText(ctx context.Context, path string, offset, limit int) (execution.TextPage, error) {
	data, err := e.ReadFile(ctx, path, 0)
	return fakeTextPage(data, offset, limit, err)
}
