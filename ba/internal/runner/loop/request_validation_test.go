package loop

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
)

type validationServer struct {
	fakeServer
	client *serverapi.Client
}

func (s validationServer) GetRunSpec(ctx context.Context, lookup serverapi.Lookup) (serverapi.RunSpec, error) {
	prepared, err := s.client.PrepareRun(ctx, lookup)
	return prepared.Spec, err
}

type validationModel struct{ calls atomic.Int32 }

func (m *validationModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls.Add(1)
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func validationHTTPFixture(t *testing.T, engine *Engine, status *atomic.Int32, calls *atomic.Int32, errorBody ...func() string) {
	t.Helper()
	base := engine.Server.(childServer).fakeServer
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/internal/runner/prepare" {
			t.Errorf("unexpected query: %s", request.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if code := int(status.Load()); code != http.StatusOK {
			body := `{"detail":"unsupported input; private-server-detail"}`
			if len(errorBody) != 0 {
				body = errorBody[0]()
			}
			w.WriteHeader(code)
			_, _ = w.Write([]byte(body))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"spec": base.spec})
	}))
	t.Cleanup(api.Close)
	client, err := serverapi.New(api.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	engine.Server = validationServer{fakeServer: base, client: client}
}

func TestServeSettlesInvalidRunSpecAndAcceptsNextRun(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	var status, queries, tools atomic.Int32
	status.Store(http.StatusUnprocessableEntity)
	validationHTTPFixture(t, engine, &status, &queries)
	model := &validationModel{}
	engine.Model = model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		tools.Add(1)
		return &fakeTool{}, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- engine.Serve(ctx) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(3 * time.Second):
			t.Error("runner did not stop")
		}
	})
	settle := func(id, expected string) {
		t.Helper()
		if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: id, Kind: "start"}); err != nil {
			t.Fatal(err)
		}
		deadline := time.NewTimer(3 * time.Second)
		defer deadline.Stop()
		tick := time.NewTicker(time.Millisecond)
		defer tick.Stop()
		var history sessions.History
		for {
			var err error
			history, err = sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			ended := false
			for _, entry := range history.Entries {
				ended = ended || entry.Kind == "run_end" && string(entry.Extra["run_id"]) == `"`+id+`"`
			}
			if ended && queue.Client.XLen(ctx, "runs:pending").Val() == 0 {
				break
			}
			select {
			case <-deadline.C:
				t.Fatal("delivery did not settle")
			case <-tick.C:
			}
		}
		pending, err := queue.Client.XPending(ctx, "runs:pending", "runners").Result()
		if err != nil || pending.Count != 0 {
			t.Fatalf("unacknowledged delivery: %v %v", pending, err)
		}
		starts, ends := 0, 0
		for _, entry := range history.Entries {
			if string(entry.Extra["run_id"]) != `"`+id+`"` {
				continue
			}
			if entry.Kind == "run_start" {
				starts++
			}
			if entry.Kind == "run_end" {
				ends++
				if string(entry.Extra["status"]) != `"`+expected+`"` {
					t.Fatalf("wrong terminal status: %+v", entry)
				}
				if expected == "failed" && string(entry.Extra["finish_reason"]) != `"invalid_request"` {
					t.Fatalf("missing static failure reason: %+v", entry)
				}
			}
		}
		encoded, _ := json.Marshal(history.Entries)
		if starts != 1 || ends != 1 || strings.Contains(string(encoded), "private-server-detail") {
			t.Fatalf("wrong or unsafe settlement: starts=%d ends=%d history=%s", starts, ends, encoded)
		}
	}
	settle("invalid", "failed")
	if queries.Load() != 1 || model.calls.Load() != 0 || tools.Load() != 0 {
		t.Fatalf("invalid input retried or executed: queries=%d model=%d tools=%d", queries.Load(), model.calls.Load(), tools.Load())
	}
	reader := server.RunnerLogReader{Workspace: workspace, SessionID: "s1", StatusOnly: true}
	records, err := reader.Read(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	last := records[len(records)-1]
	events := last["events"].([]map[string]any)
	if len(events) != 2 || events[0]["type"] != "chat:preparation" || events[1]["type"] != "chat:end" {
		t.Fatalf("missing public terminal event: %+v", last)
	}
	payload := events[1]["payload"].(map[string]any)
	if payload["status"] != "failed" || payload["finish_reason"] != "invalid_request" || payload["chat_run_id"] != "invalid" {
		t.Fatalf("wrong public terminal event: %+v", payload)
	}
	status.Store(http.StatusOK)
	settle("valid", "completed")
	if queries.Load() != 2 || model.calls.Load() != 1 || tools.Load() != 1 {
		t.Fatalf("next run did not execute once: queries=%d model=%d tools=%d", queries.Load(), model.calls.Load(), tools.Load())
	}
}

func TestRunSpecTransientHTTPFailuresRemainPending(t *testing.T) {
	for _, code := range []int{http.StatusTooManyRequests, http.StatusInternalServerError, http.StatusServiceUnavailable} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			var status, queries atomic.Int32
			status.Store(int32(code))
			validationHTTPFixture(t, engine, &status, &queries)
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "retry", Kind: "start"})
			for range 2 {
				err := engine.Run(context.Background(), claim)
				var pending *PreclaimError
				if !errors.As(err, &pending) {
					t.Fatalf("transient failure became permanent: %v", err)
				}
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil || len(history.Entries) != 1 || queries.Load() != 2 {
				t.Fatalf("preclaim wrote history or failed to retry: %+v %v queries=%d", history, err, queries.Load())
			}
			if pending := queue.Client.XPending(context.Background(), "runs:pending", "runners").Val(); pending.Count != 1 {
				t.Fatalf("retryable request was acknowledged: %+v", pending)
			}
		})
	}
}
