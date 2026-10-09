package socketiogateway

import (
	"bytes"
	"context"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestWorkerFailureDiagnosticsDoNotLogResponseOrCredentials(t *testing.T) {
	for _, c := range []struct {
		name, stage, kind string
		status            int
	}{
		{"status", "worker_status", "error", 503}, {"json", "response_json", "error", 200},
		{"timeout", "worker_http", "deadline", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if c.name == "timeout" {
					<-r.Context().Done()
					return
				}
				w.WriteHeader(c.status)
				_, _ = w.Write([]byte(`private-response-body`))
			}))
			defer server.Close()
			g := &Gateway{http: server.Client(), key: []byte("private-key")}
			ctx := context.Background()
			if c.name == "timeout" {
				var cancel context.CancelFunc
				// A past deadline is deterministic; no wall-clock sleeps.
				ctx, cancel = context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
				defer cancel()
			}
			var result wireValue
			err := g.call(ctx, server.URL, "result", map[string]any{"request_id": "one"}, &result)
			var failure *workerCallError
			if !errors.As(err, &failure) || failure.stage != c.stage || failure.op != "result" || failure.status != c.status || failureKind(err) != c.kind {
				t.Fatalf("wrong failure source: %#v %v", failure, err)
			}
			var output bytes.Buffer
			previous := log.Writer()
			log.SetOutput(&output)
			g.logFailure("session:subscribe", "sid", "session", "owner_route", time.Now(), err)
			log.SetOutput(previous)
			line := output.String()
			if !strings.Contains(line, `stage="`+c.stage+`"`) || !strings.Contains(line, `op="result"`) || strings.Contains(line, "private-") {
				t.Fatal(line)
			}
		})
	}
}
