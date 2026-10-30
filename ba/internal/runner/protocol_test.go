package runner

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func assertProtocolJSON(t *testing.T, want json.RawMessage, actual any) {
	t.Helper()
	encoded, err := json.Marshal(actual)
	if err != nil {
		t.Fatal(err)
	}
	var a, b any
	if err := json.Unmarshal(want, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(encoded, &b); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("wire data changed:\nwant %s\ngot %s", want, encoded)
	}
}

func TestPreviousProtocolSamples(t *testing.T) {
	raw, err := os.ReadFile("testdata/protocol_previous.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Runs     []json.RawMessage `json:"runs"`
		Commands []json.RawMessage `json:"commands"`
		Events   []json.RawMessage `json:"events"`
		Records  []json.RawMessage `json:"records"`
		Lookup   json.RawMessage   `json:"lookup"`
		RunSpec  json.RawMessage   `json:"run_spec"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	queue, closeRedis := redisFixture(t)
	defer closeRedis()
	for _, raw := range f.Runs {
		var request RunRequest
		if err := json.Unmarshal(raw, &request); err != nil {
			t.Fatal(err)
		}
		assertProtocolJSON(t, raw, request)
		if _, err := queue.SubmitRun(ctx, request); err != nil {
			t.Fatal(err)
		}
		claims, err := queue.ClaimNew(ctx, "sample", 1)
		if err != nil || len(claims) != 1 {
			t.Fatalf("claims=%v err=%v", claims, err)
		}
		assertProtocolJSON(t, raw, claims[0].Request)
	}
	for _, raw := range f.Commands {
		var command Command
		if err := json.Unmarshal(raw, &command); err != nil {
			t.Fatal(err)
		}
		if _, err := queue.SendCommand(ctx, "s1", command); err != nil {
			t.Fatal(err)
		}
	}
	commands, err := queue.ReadCommandsAfter(ctx, "s1", "0-0")
	if err != nil || len(commands) != len(f.Commands) {
		t.Fatalf("commands=%v err=%v", commands, err)
	}
	for i, command := range commands {
		assertProtocolJSON(t, f.Commands[i], command.Command)
	}
	for _, raw := range f.Events {
		var event Event
		if err := json.Unmarshal(raw, &event); err != nil {
			t.Fatal(err)
		}
		if err := queue.Publish(ctx, event); err != nil {
			t.Fatal(err)
		}
	}
	events, err := queue.Client.XRange(ctx, eventKey("s1"), "-", "+").Result()
	if err != nil || len(events) != len(f.Events) {
		t.Fatalf("events=%v err=%v", events, err)
	}
	for i, event := range events {
		var payload any
		if err := json.Unmarshal([]byte(event.Values["payload"].(string)), &payload); err != nil {
			t.Fatal(err)
		}
		assertProtocolJSON(t, f.Events[i], payload)
	}
	var lookup serverapi.Lookup
	if err := json.Unmarshal(f.Lookup, &lookup); err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/prepare" {
			t.Errorf("path=%s", r.URL.Path)
		}
		var input any
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		fields := input.(map[string]any)
		assertProtocolJSON(t, f.Lookup, fields)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(append(append([]byte(`{"spec":`), f.RunSpec...), byte('}')))
	}))
	defer httpServer.Close()
	client, err := serverapi.New(httpServer.URL, []byte("01234567890123456789012345678901"))
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := client.PrepareRun(ctx, lookup)
	spec := prepared.Spec
	if err != nil {
		t.Fatal(err)
	}
	var expectedSpec map[string]any
	if err := json.Unmarshal(f.RunSpec, &expectedSpec); err != nil {
		t.Fatal(err)
	}
	// Current tool preparation derives this map; keep the historical fixture intact.
	expectedSpec["tool_intent_only"] = map[string]bool{}
	expected, err := json.Marshal(expectedSpec)
	if err != nil {
		t.Fatal(err)
	}
	assertProtocolJSON(t, expected, spec.Raw)
	if spec.SessionID != "s1" || !spec.Headless || spec.Provider.ContextWindow != 64000 || spec.MaxTurns != 30 {
		t.Fatalf("spec=%+v", spec)
	}
	assertProtocolRecords(t, f.Records)
}

func TestCurrentProtocolRecords(t *testing.T) {
	raw, err := os.ReadFile("testdata/protocol_current.json")
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Records []json.RawMessage `json:"records"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	assertProtocolRecords(t, f.Records)
}

func assertProtocolRecords(t *testing.T, records []json.RawMessage) {
	t.Helper()
	workspace, root := historyFixture(t)
	var lines []byte
	for _, raw := range records {
		var value any
		if err := json.Unmarshal(raw, &value); err != nil {
			t.Fatal(err)
		}
		compact, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		lines = append(append(lines, compact...), '\n')
	}
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), lines, 0600); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil || len(history.Entries) != len(records) {
		t.Fatalf("history=%v err=%v", history, err)
	}
	for i, entry := range history.Entries {
		data, err := json.Marshal(entry)
		if err != nil {
			t.Fatal(err)
		}
		var want, got map[string]any
		_ = json.Unmarshal(records[i], &want)
		_ = json.Unmarshal(data, &got)
		for key, value := range want {
			if !reflect.DeepEqual(value, got[key]) {
				t.Fatalf("record %d field %s: want %v got %v", i, key, value, got[key])
			}
		}
		if entry.Kind == "run_end" {
			var outcome sessions.RunOutcome
			if err := json.Unmarshal(records[i], &outcome); err != nil {
				t.Fatal(err)
			}
			generated, err := sessions.RunEndEntry("r1", outcome)
			if err != nil {
				t.Fatal(err)
			}
			for _, key := range []string{"status", "finish_reason", "structured_result"} {
				assertProtocolJSON(t, entry.Extra[key], generated.Extra[key])
			}
		}
	}
}
