package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestCheckpointHandlerReturnsPythonShape(t *testing.T) {
	h, err := NewCheckpointHandler(CheckpointLoaderFunc(func(_ context.Context, id string) (sessions.History, error) {
		if id != "s1" {
			t.Fatalf("id=%q", id)
		}
		b, _ := json.Marshal(map[string]any{"role": "user", "content": "hello"})
		return sessions.History{Entries: []sessions.Entry{{Kind: "message", ID: "m1", Message: b}}}, nil
	}))
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sessions/s1/checkpoints", nil)
	h.Checkpoints(r, req)
	if r.Code != 200 {
		t.Fatalf("status=%d body=%s", r.Code, r.Body.String())
	}
	var payload sessions.CheckpointList
	if err := json.Unmarshal(r.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Nodes) != 1 || payload.Nodes[0].ContentPreview != "hello" {
		t.Fatalf("payload=%+v", payload)
	}
}

func TestCheckpointHandlerRejectsUnsafeSessionID(t *testing.T) {
	h, _ := NewCheckpointHandler(CheckpointLoaderFunc(func(context.Context, string) (sessions.History, error) {
		t.Fatal("loader called")
		return sessions.History{}, nil
	}))
	r := httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/sessions/%2e%2e/checkpoints", nil)
	h.Checkpoints(r, req)
	if r.Code != 400 {
		t.Fatalf("status=%d", r.Code)
	}
}
