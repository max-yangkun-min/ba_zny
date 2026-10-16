package server

import (
	"context"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

type hiddenListingDelegate struct {
	DaemonFileDelegate
	showHidden bool
}

func (d *hiddenListingDelegate) ListDirWithHidden(_ context.Context, _ string, showHidden bool) ([]workspace.ListEntry, error) {
	d.showHidden = showHidden
	return []workspace.ListEntry{}, nil
}

func TestWorkspaceListingForwardsHiddenFlag(t *testing.T) {
	for _, flag := range []string{"false", "true"} {
		t.Run(flag, func(t *testing.T) {
			d := &hiddenListingDelegate{}
			h := &WorkspaceFileHandlers{}
			r := httptest.NewRequest("GET", "/api/sessions/example/ls/?show_hidden="+flag, nil)
			r = r.WithContext(context.WithValue(r.Context(), daemonResolutionContextKey{}, cachedDaemonResolution{sessionID: "example", delegate: d, daemon: true}))
			w := httptest.NewRecorder()
			h.listDir(w, r)
			if w.Code != 200 || d.showHidden != (flag == "true") {
				t.Fatalf("status=%d, showHidden=%v", w.Code, d.showHidden)
			}
		})
	}
}
