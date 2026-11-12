package server

// Only model replies and initial history are controlled peers. Maintenance,
// queue consumption, owner locks, journal writes and application RPC stay real.
import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type economicalFixtureServer struct {
	replayPublicServer
	db       *sql.DB
	postgres bool
	active   atomic.Bool
}

func (s *economicalFixtureServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	prepared, err := s.replayPublicServer.PrepareRun(ctx, lookup)
	if err != nil || !s.active.Load() {
		return prepared, err
	}
	var preference string
	var ratio sql.NullFloat64
	if err = s.db.QueryRowContext(ctx, `SELECT compaction_preference,compaction_ratio FROM sessions WHERE id=`+sqlBind(s.postgres, 1), lookup.SessionID).Scan(&preference, &ratio); err != nil {
		return prepared, err
	}
	prepared.Spec.CompactionPreference = preference
	if ratio.Valid {
		prepared.Spec.CompactionRatio = ratio.Float64
		prepared.Spec.Provider.ContextWindow = 512000
	}
	var input struct {
		StartReason string `json:"start_reason"`
	}
	_ = json.Unmarshal(lookup.Input, &input)
	prepared.Spec.StartReason = input.StartReason
	prepared.Spec.Raw, _ = json.Marshal(prepared.Spec)
	return prepared, nil
}
func (s *economicalFixtureServer) CanCompactIdle(ctx context.Context, lookup serverapi.Lookup, runID, requestID string) (bool, error) {
	return (chatqueue.Store{DB: s.db, Postgres: s.postgres}).IdleAfterRun(ctx, lookup.SessionID, runID, requestID)
}

type economicalFixtureModel struct {
	loop.Model
	mu     sync.Mutex
	fail   bool
	active *atomic.Bool
}

func (m *economicalFixtureModel) Complete(ctx context.Context, req llm.Request, emit func(llm.DeltaEvent)) (llm.Message, error) {
	if !m.active.Load() {
		return m.Model.Complete(ctx, req, emit)
	}
	if llm.CallIdentityFromContext(ctx).CallRole == "compaction" {
		m.mu.Lock()
		fail := m.fail
		m.fail = false
		m.mu.Unlock()
		if fail {
			return llm.Message{}, fmt.Errorf("controlled summary failure")
		}
	}
	result, err := m.Model.Complete(ctx, req, emit)
	if err == nil && llm.CallIdentityFromContext(ctx).CallRole != "compaction" && len(result.ToolCalls) == 0 {
		raw, _ := json.Marshal(req.Messages)
		var messages []struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		}
		_ = json.Unmarshal(raw, &messages)
		for i := len(messages) - 1; i >= 0; i-- {
			if messages[i].Role != "user" {
				continue
			}
			text, _ := json.Marshal(messages[i].Content)
			if strings.Contains(string(text), "economic-grow") {
				result.Usage = map[string]any{"prompt_tokens": 300000}
			}
			break
		}
	}
	return result, err
}

func configurePAEconomical(t *testing.T, db *sql.DB, workspace string, mux *http.ServeMux, engine *loop.Engine, postgres bool) {
	base, ok := engine.Server.(replayPublicServer)
	if !ok {
		t.Fatal("economic fixture requires the shared public server adapter")
	}
	service := &economicalFixtureServer{replayPublicServer: base, db: db, postgres: postgres}
	engine.Server = service
	model := &economicalFixtureModel{Model: engine.Model, active: &service.active}
	engine.Model = model
	mux.HandleFunc("POST /fixture/economical/configure", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID, Preference, Version string
			Seed, Fail                     bool
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		service.active.Store(true)
		writer, err := sessions.OpenWriter(workspace, request.SessionID, nil)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		defer writer.Close()
		if request.Seed {
			history, _ := writer.History()
			parent := history.ActiveBranch
			for i, role := range []string{"user", "assistant", "user", "assistant"} {
				id := fmt.Sprintf("economic-seed-%s-%d", request.Version, i)
				message := map[string]any{"role": role, "content": "retained task and result"}
				if i == 3 {
					message["_usage"] = map[string]int{"prompt_tokens": 300000}
				}
				raw, _ := json.Marshal(message)
				if _, err = writer.Append(r.Context(), sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: raw}); err != nil {
					http.Error(w, err.Error(), 500)
					return
				}
				parent = id
			}
		}
		if _, err = db.Exec(`UPDATE sessions SET compaction_preference=`+sqlBind(postgres, 1)+`,compaction_ratio=.75 WHERE id=`+sqlBind(postgres, 2), request.Preference, request.SessionID); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		model.mu.Lock()
		model.fail = request.Fail
		model.mu.Unlock()
		raw, _ := json.Marshal(map[string]string{"version": request.Version, "compaction_preference": request.Preference})
		if err = scheduleEconomicalCompaction(r.Context(), runner.HistoryWrites{Workspace: workspace, Queue: engine.Redis}, db, postgres, request.SessionID, raw, writer); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.WriteHeader(204)
	})
}
