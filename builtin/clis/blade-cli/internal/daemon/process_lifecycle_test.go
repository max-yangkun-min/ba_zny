package daemon

import (
	"context"

	"encoding/json"
	"errors"
	"os"

	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

func lifecycleServer(t *testing.T) *Server {
	t.Helper()
	home := t.TempDir()
	return &Server{home: home, workspace: home}
}

func runtimeRPC(t *testing.T, s *Server, method string, params map[string]any) response {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return s.dispatch(request{Method: method, Params: raw})
}

func requireRuntimeOK(t *testing.T, r response) {
	t.Helper()
	if !r.OK {
		t.Fatalf("RPC failed: %+v", r)
	}
}

func TestExclusiveWritePreservesContentAndExecuteBits(t *testing.T) {
	s := lifecycleServer(t)

	path := filepath.Join(s.home, "bin", "demo")
	params := map[string]any{"path": path, "content_base64": "Zmlyc3Q=", "exclusive": true, "mode": 0o755}
	requireRuntimeOK(t, runtimeRPC(t, s, "write_file", params))
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("mode = %v %v", info, err)
		}
	}
	if err := os.WriteFile(path, []byte("user edit"), 0o644); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := runtimeRPC(t, s, "write_file", params)
			if !r.OK || r.Result.(map[string]bool)["written"] {
				t.Errorf("existing file overwritten: %+v", r)
			}
		}()
	}
	wg.Wait()
	if data, err := os.ReadFile(path); err != nil || string(data) != "user edit" {
		t.Fatalf("user content lost: %q %v", data, err)
	}
	params["mode"] = 0o4755
	if r := runtimeRPC(t, s, "write_file", params); r.Code != "bad_params" {
		t.Fatalf("privileged mode accepted: %+v", r)
	}
}

func TestHandoverResumesOnlyConfirmedRollback(t *testing.T) {
	for _, outcome := range []string{"success", "confirmed", "unknown"} {
		t.Run(outcome, func(t *testing.T) {
			s := lifecycleServer(t)

			disconnected, reconnected := false, false
			s.disconnectForHandover = func() { disconnected = true }
			s.reconnectAfterRollback = func() { reconnected = true }
			err := s.handoverRuntime(context.Background(), ClientConfig{}, "unused", func(ClientConfig, string) error {
				if !s.runtimeIsStopping() || !disconnected {
					t.Fatal("successor started before receiver quiesced")
				}
				if r := runtimeRPC(t, s, "write_file", map[string]any{"path": filepath.Join(s.home, "old-receiver"), "content_base64": "eA=="}); r.Code != "daemon_stopping" {
					t.Fatalf("old receiver still admitted: %+v", r)
				}
				if outcome == "success" {
					return nil
				}
				return &handoverFailure{cause: errors.New("handover failed"), rollbackSafe: outcome == "confirmed"}
			})
			if outcome == "success" {
				if err != nil || !s.runtimeIsStopping() || reconnected {
					t.Fatal("successful handover reopened old receiver")
				}
				return
			}
			if err == nil {
				t.Fatal("failed handover returned success")
			}
			if outcome == "unknown" {
				if !s.runtimeIsStopping() || reconnected {
					t.Fatal("unknown successor ownership reopened old receiver")
				}
				return
			}
			if s.runtimeIsStopping() || !reconnected {
				t.Fatal("confirmed rollback did not resume old receiver")
			}

		})
	}
}
