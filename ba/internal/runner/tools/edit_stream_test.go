package tools

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type editStreamEnvironment struct {
	planWriteEnv
	streamErr error
	readErr   error
	closed    bool
	path      string
}

func (*editStreamEnvironment) ReadFile(context.Context, string, int) ([]byte, error) {
	return nil, errors.New("Edit must not use bounded binary transfer")
}
func (e *editStreamEnvironment) ReadFileStream(_ context.Context, path string) (*execution.FileStream, error) {
	e.path = path
	if e.streamErr != nil {
		return nil, e.streamErr
	}
	var source io.Reader = bytes.NewReader(e.content)
	if e.readErr != nil {
		source = io.MultiReader(source, editReadError{e.readErr})
	}
	return &execution.FileStream{ReadCloser: &editStreamCloser{Reader: source, closed: &e.closed}, Size: int64(len(e.content))}, nil
}

type editReadError struct{ err error }

func (e editReadError) Read([]byte) (int, error) { return 0, e.err }

type editStreamCloser struct {
	io.Reader
	closed *bool
}

func (r *editStreamCloser) Close() error { *r.closed = true; return nil }

func TestEditReadsCompleteTextPastBinaryTransferCap(t *testing.T) {
	source := []byte(strings.Repeat("csv,row\n", 3<<20) + "unique-old\r\n")
	env := &editStreamEnvironment{planWriteEnv: planWriteEnv{content: source}}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace"}}
	result := d.edit(context.Background(), "edit", map[string]any{"path": "large.csv", "expected_checksum": checksum(string(source)), "edits": []any{map[string]any{"old_text": "unique-old\r\n", "new_text": "unique-new\r\n"}}})
	want := strings.ReplaceAll(strings.Replace(string(source), "unique-old", "unique-new", 1), "\r\n", "\n")
	if result.IsError || result.Interrupted || env.writes != 1 || !env.closed || env.path != "/workspace/large.csv" || string(env.content) != want || result.Metadata["checksum"] != checksum(want) {
		t.Fatalf("Edit failed: error=%v interrupted=%v writes=%d closed=%v path=%s size=%d", result.IsError, result.Interrupted, env.writes, env.closed, env.path, len(env.content))
	}
}

func TestEditStreamFailuresNeverMutate(t *testing.T) {
	for _, tc := range []struct {
		name        string
		err         error
		interrupted bool
	}{
		{"copy integrity", errors.New("file changed during read: checksum mismatch"), false},
		{"canceled", context.Canceled, false},
		{"disconnected", execution.ErrDisconnected, true},
		{"desktop unknown", errors.Join(execution.ErrResultUnknown, io.ErrUnexpectedEOF), false},
	} {
		for _, opening := range []bool{false, true} {
			name := tc.name + "/read"
			if opening {
				name = tc.name + "/open"
			}
			t.Run(name, func(t *testing.T) {
				env := &editStreamEnvironment{planWriteEnv: planWriteEnv{content: []byte("old")}}
				if opening {
					env.streamErr = tc.err
				} else {
					env.readErr = tc.err
				}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace"}}
				result := d.edit(context.Background(), "edit", map[string]any{"path": "note.txt", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
				if result.Interrupted != tc.interrupted || (!result.Interrupted && !result.IsError) || env.writes != 0 || string(env.content) != "old" || env.closed == opening || result.Metadata != nil {
					t.Fatalf("result=%+v writes=%d closed=%v", result, env.writes, env.closed)
				}
			})
		}
	}
}

type uncertainFileEnvironment struct {
	planWriteEnv
	writeErr error
}

func (e *uncertainFileEnvironment) WriteFile(context.Context, string, []byte, ...string) error {
	return e.writeErr
}
func TestFileMutationsExplainUnknownCommitWithoutSuccessMetadata(t *testing.T) {
	for _, name := range []string{"Write", "Edit"} {
		for _, disconnected := range []bool{false, true} {
			t.Run(name+map[bool]string{false: "/unknown", true: "/disconnected"}[disconnected], func(t *testing.T) {
				err := errors.Join(execution.ErrResultUnknown, errors.New("malformed commit reply"))
				if disconnected {
					err = errors.Join(err, execution.ErrDisconnected)
				}
				env := &uncertainFileEnvironment{planWriteEnv: planWriteEnv{content: []byte("old")}, writeErr: err}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{CWD: "/workspace", WorkspaceRoot: "/workspace"}}
				result := d.Call(context.Background(), "root", name, "call", map[string]any{"path": "note.txt", "content": "new", "edits": []any{map[string]any{"old_text": "old", "new_text": "new"}}})
				if result.Interrupted != disconnected || result.Metadata != nil || (!disconnected && (!result.IsError || !strings.Contains(result.Output, "文件可能已更新") || !strings.Contains(result.Output, "先检查内容"))) {
					t.Fatalf("unsafe write result: %+v", result)
				}
			})
		}
	}
}
