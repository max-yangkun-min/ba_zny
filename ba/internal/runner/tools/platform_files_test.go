package tools

import (
	"context"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestPlatformFilesUseSessionEnvironmentAndValidateBeforeWriting(t *testing.T) {
	env := &planWriteEnv{}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{Mode: "executing", CWD: "/workspace"}}
	ctx := context.Background()
	written := d.platformRun(ctx, "files", "writeFile", map[string]any{"path": "data.json", "content": "[]"})
	read := d.platformRun(ctx, "files", "readFile", map[string]any{"path": "data.json"})
	if written.IsError || read.IsError || env.writes != 1 || !strings.Contains(read.Output, `"content":"[]"`) {
		t.Fatalf("write=%+v read=%+v writes=%d", written, read, env.writes)
	}
	for _, args := range []map[string]any{
		{"path": "x", "content": 42},
		{"path": "x", "content": strings.Repeat("x", (1<<20)+1)},
		{"path": "x", "content": string([]byte{0xff})},
	} {
		if out := d.platformRun(ctx, "files", "writeFile", args); !out.IsError || env.writes != 1 {
			t.Fatalf("invalid write accepted: %+v", out)
		}
	}
	for _, content := range [][]byte{[]byte(strings.Repeat("x", (1<<20)+1)), {0xff}} {
		env.content = content
		if out := d.platformRun(ctx, "files", "readFile", map[string]any{"path": "x"}); !out.IsError {
			t.Fatalf("truncated/binary read accepted: %+v", out)
		}
	}
}
