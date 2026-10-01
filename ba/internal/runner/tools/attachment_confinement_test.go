package tools

import (
	"context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"testing"
)

type attachmentEnvironment struct {
	*fakeEnvironment
	root string
}

func (e *attachmentEnvironment) ReadWorkspaceFile(ctx context.Context, name, root string, limit int) ([]byte, error) {
	e.root = root
	return e.ReadFile(ctx, name, limit)
}
func TestAttachmentUsesConfinedReadAndFrozenWorkspace(t *testing.T) {
	env := &attachmentEnvironment{fakeEnvironment: &fakeEnvironment{}}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{WorkspaceRoot: "/workspace/project", CWD: "/workspace/project/subdir"}}
	if _, err := d.ReadInputAttachment(context.Background(), "photo.png"); err != nil {
		t.Fatal(err)
	}
	if env.root != "/workspace/project" || env.path != "/workspace/project/subdir/photo.png" {
		t.Fatalf("root=%q path=%q", env.root, env.path)
	}
}
