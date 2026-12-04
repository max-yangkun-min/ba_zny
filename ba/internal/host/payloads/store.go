// Package payloads owns private LLM snapshots and append-only call metrics.
package payloads

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type Record struct {
	ID               string          `json:"id"`
	SessionID        string          `json:"session_id"`
	UserID           string          `json:"user_id,omitempty"`
	LoopName         string          `json:"loop_name"`
	ChatRunID        *string         `json:"chat_run_id"`
	Model            string          `json:"model"`
	RequestBody      json.RawMessage `json:"request_body"`
	StartedAt        string          `json:"started_at"`
	FinishedAt       *string         `json:"finished_at"`
	StreamDurationMS *int64          `json:"stream_duration_ms"`
	RequestURL       *string         `json:"request_url"`
	Source           string          `json:"source"`
	DecisionTrace    json.RawMessage `json:"decision_trace"`
}

type Summary struct {
	FinishReason *string                    `json:"finish_reason"`
	Usage        map[string]json.RawMessage `json:"usage"`
	ContentLen   int64                      `json:"content_len"`
	CachedTokens *int64                     `json:"cached_tokens,omitempty"`
}

type Observation struct {
	Record
	ClientRequestID string   `json:"client_request_id,omitempty"`
	DurationMS      *int64   `json:"duration_ms"`
	Response        *Summary `json:"response"`
	Error           *string  `json:"error"`
	ParentLoopName  *string  `json:"parent_loop_name,omitempty"`
	CallRole        string   `json:"call_role,omitempty"`
}

type job struct {
	work   func() error
	result chan error
}
type sessionQueue struct {
	pending []job
	idle    chan struct{}
	running bool
}

// Store serializes accepted writes and cleanup for each session. Closing one Python worker never closes the shared writer.
type Store struct {
	DB        *sql.DB
	Postgres  bool
	Workspace string
	NodeID    string
	mu        sync.Mutex
	sessions  map[string]*sessionQueue
	closed    bool
	ctx       context.Context
	cancel    context.CancelFunc
}

func New(db *sql.DB, postgres bool, workspace, nodeID string) *Store {
	ctx, cancel := context.WithCancel(context.Background())
	return &Store{DB: db, Postgres: postgres, Workspace: workspace, NodeID: nodeID, sessions: map[string]*sessionQueue{}, ctx: ctx, cancel: cancel}
}

func SafeSegment(value string) bool {
	return value != "" && value == strings.TrimSpace(value) && !strings.HasPrefix(value, ".") && !strings.ContainsAny(value, "/\\\x00")
}

func (o Observation) Validate() error {
	if !SafeSegment(o.SessionID) || !SafeSegment(o.ID) || o.LoopName == "" || o.StartedAt == "" {
		return errors.New("invalid observation identity")
	}
	body := bytes.TrimSpace(o.RequestBody)
	if len(body) == 0 || body[0] != '{' || !json.Valid(o.RequestBody) {
		return errors.New("request_body must be an object")
	}
	trace := bytes.TrimSpace(o.DecisionTrace)
	if len(trace) > 0 && !bytes.Equal(trace, []byte("null")) && (trace[0] != '{' || !json.Valid(trace)) {
		return errors.New("decision_trace must be an object")
	}
	if o.DurationMS != nil && *o.DurationMS < 0 || o.StreamDurationMS != nil && *o.StreamDurationMS < 0 || o.Response != nil && o.Response.ContentLen < 0 {
		return errors.New("invalid observation duration or content length")
	}
	return nil
}

func (s *Store) Owner(ctx context.Context, sid string) (string, error) {
	var owner string
	err := s.DB.QueryRowContext(ctx, s.query("SELECT user_id FROM sessions WHERE id=?"), sid).Scan(&owner)
	return owner, err
}

func (s *Store) queueLocked(sid string) *sessionQueue {
	q := s.sessions[sid]
	if q == nil {
		q = &sessionQueue{idle: make(chan struct{})}
		close(q.idle)
		s.sessions[sid] = q
	}
	return q
}

func (s *Store) submit(sid string, j job) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, errors.New("observation store is closed")
	}
	q := s.queueLocked(sid)
	// shortcut: preserve the existing unbounded observation backlog; aggregate
	// budgets and overload policy require the measurements tracked by #3237.
	q.pending = append(q.pending, j)
	if !q.running {
		q.running = true
		q.idle = make(chan struct{})
		go s.run(sid, q)
	}
	return true, nil
}

func (s *Store) Enqueue(o Observation) (bool, error) {
	if o.FinishedAt == nil || *o.FinishedAt == "" {
		at := time.Now().UTC().Format(time.RFC3339Nano)
		o.FinishedAt = &at
	}
	if err := o.Validate(); err != nil {
		return false, err
	}
	var trace map[string]json.RawMessage
	_ = json.Unmarshal(o.DecisionTrace, &trace)
	// Keep the consumed input identity in the existing diagnostic metadata.
	if o.ClientRequestID != "" {
		if trace == nil {
			trace = make(map[string]json.RawMessage)
		}
		trace["client_request_id"], _ = json.Marshal(o.ClientRequestID)
		o.DecisionTrace, _ = json.Marshal(trace)
	} else if len(trace) == 0 {
		o.DecisionTrace = nil
	}
	return s.submit(o.SessionID, job{work: func() error { return s.writeObservation(o) }})
}

func (s *Store) run(sid string, q *sessionQueue) {
	for {
		s.mu.Lock()
		if len(q.pending) == 0 {
			q.running = false
			close(q.idle)
			delete(s.sessions, sid)
			s.mu.Unlock()
			return
		}
		j := q.pending[0]
		q.pending[0] = job{}
		q.pending = q.pending[1:]
		s.mu.Unlock()
		err := j.work()
		if j.result != nil {
			j.result <- err
			close(j.result)
		} else if err != nil {
			log.Printf("payload observation write failed: %v", err)
		}
	}
}

func wait(ctx context.Context, done <-chan struct{}) error {
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) Flush(ctx context.Context, sid string) error {
	s.mu.Lock()
	q := s.sessions[sid]
	if q == nil {
		s.mu.Unlock()
		return nil
	}
	idle := q.idle
	s.mu.Unlock()
	return wait(ctx, idle)
}

func (s *Store) Close(ctx context.Context) error {
	s.mu.Lock()
	s.closed = true
	var idle []<-chan struct{}
	for _, q := range s.sessions {
		idle = append(idle, q.idle)
	}
	s.mu.Unlock()
	defer s.cancel()
	for _, done := range idle {
		if err := wait(ctx, done); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) Control(ctx context.Context, sid, operation, cutoff string) (bool, error) {
	if !SafeSegment(sid) {
		return false, errors.New("invalid session")
	}
	if operation == "flush" {
		return false, s.Flush(ctx, sid)
	}
	var changed bool
	result := make(chan error, 1)
	accepted, err := s.submit(sid, job{result: result, work: func() error { var e error; changed, e = s.purge(sid, operation, cutoff); return e }})
	if err != nil || !accepted {
		return false, err
	}
	select {
	case err := <-result:
		return changed, err
	case <-ctx.Done():
		return false, ctx.Err()
	}
}

func (s *Store) query(q string) string {
	if !s.Postgres {
		return q
	}
	var b strings.Builder
	n := 0
	for _, c := range q {
		if c == '?' {
			n++
			fmt.Fprintf(&b, "$%d", n)
		} else {
			b.WriteRune(c)
		}
	}
	return b.String()
}

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (s *Store) transaction(ctx context.Context, sid string, work func(queryer) error) error {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if s.Postgres {
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", sid); err != nil {
			return err
		}
		if err = work(tx); err != nil {
			return err
		}
		return tx.Commit()
	}
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer conn.ExecContext(context.Background(), "ROLLBACK")
	if err = work(conn); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

func nullableJSON(raw []byte) any {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	return string(raw)
}
func count(raw json.RawMessage) int {
	var entries []json.RawMessage
	if json.Unmarshal(raw, &entries) != nil {
		return 0
	}
	return len(entries)
}
func token(raw json.RawMessage) *int64 {
	if len(raw) == 0 || raw[0] < '0' || raw[0] > '9' {
		return nil
	}
	var value json.Number
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	n, e := value.Int64()
	if e != nil || n < 0 {
		return nil
	}
	return &n
}
func usageValues(summary *Summary) (any, *int64, *int64, *int64) {
	if summary == nil {
		return nil, nil, nil, nil
	}
	wire, _ := json.Marshal(struct {
		FinishReason *string                    `json:"finish_reason"`
		Usage        map[string]json.RawMessage `json:"usage"`
		ContentLen   int64                      `json:"content_len"`
	}{summary.FinishReason, summary.Usage, summary.ContentLen})
	var details map[string]json.RawMessage
	json.Unmarshal(summary.Usage["prompt_tokens_details"], &details)
	cached := summary.CachedTokens
	if cached == nil {
		for _, raw := range []json.RawMessage{details["cached_tokens"], summary.Usage["cached_tokens"], summary.Usage["prompt_cache_hit_tokens"]} {
			if cached = token(raw); cached != nil {
				break
			}
		}
	}
	return string(wire), token(summary.Usage["prompt_tokens"]), token(summary.Usage["completion_tokens"]), cached
}

func (s *Store) writeObservation(o Observation) error {
	if err := s.writeBody(o.SessionID, o.ID, o.RequestBody); err != nil {
		log.Printf("payload body write failed: %v", err)
	}
	summary, prompt, completion, cached := usageValues(o.Response)
	var fields map[string]json.RawMessage
	json.Unmarshal(o.RequestBody, &fields)
	messages, tools := count(fields["messages"]), count(fields["tools"])
	trace := nullableJSON(o.DecisionTrace)

	var oldID string
	var saved bool
	err := s.transaction(s.ctx, o.SessionID, func(q queryer) error {
		if s.Postgres {
			// Payload and call metrics are observability records; avoid blocking on
			// synchronous WAL fsync under high concurrency.
			if _, err := q.ExecContext(s.ctx, "SET LOCAL synchronous_commit = off"); err != nil {
				return err
			}
		}
		var owner string
		err := q.QueryRowContext(s.ctx, s.query("SELECT user_id FROM sessions WHERE id=?"), o.SessionID).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if o.UserID != "" && o.UserID != owner {
			return errors.New("observation owner changed")
		}
		var existing sql.NullString
		err = q.QueryRowContext(s.ctx, s.query("SELECT id FROM llm_payloads WHERE session_id=? AND loop_name=?"), o.SessionID, o.LoopName).Scan(&existing)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if existing.Valid {
			if !SafeSegment(existing.String) {
				return errors.New("invalid previous payload identity")
			}
			if _, err = q.ExecContext(s.ctx, s.query("DELETE FROM payload_annotations WHERE payload_id=?"), existing.String); err != nil {
				return err
			}
		}
		cols := "id,session_id,loop_name,chat_run_id,seq,model,request_body_json,message_count,tools_count,response_summary_json,started_at,finished_at,duration_ms,error,source,prompt_tokens,completion_tokens,cached_tokens,request_url,decision_trace_json"
		values := "?,?,?, ?, (SELECT COALESCE(MAX(seq),0)+1 FROM llm_payloads WHERE session_id=?), ?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?"
		update := "id=excluded.id,chat_run_id=excluded.chat_run_id,model=excluded.model,request_body_json=NULL,response_summary_json=excluded.response_summary_json,started_at=excluded.started_at,finished_at=excluded.finished_at,duration_ms=excluded.duration_ms,error=excluded.error,source=excluded.source,prompt_tokens=excluded.prompt_tokens,completion_tokens=excluded.completion_tokens,cached_tokens=excluded.cached_tokens,request_url=excluded.request_url,decision_trace_json=excluded.decision_trace_json"
		_, err = q.ExecContext(s.ctx, s.query("INSERT INTO llm_payloads ("+cols+") VALUES ("+values+") ON CONFLICT(session_id,loop_name) DO UPDATE SET "+update), o.ID, o.SessionID, o.LoopName, o.ChatRunID, o.SessionID, o.Model, messages, tools, summary, o.StartedAt, o.FinishedAt, o.DurationMS, o.Error, o.Source, prompt, completion, cached, o.RequestURL, trace)
		if err != nil {
			return err
		}
		_, err = q.ExecContext(s.ctx, s.query("INSERT INTO llm_call_metrics(id,session_id,loop_name,chat_run_id,model,source,node_id,finished_at,duration_ms,stream_duration_ms,error,prompt_tokens,completion_tokens,cached_tokens) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"), o.ID, o.SessionID, o.LoopName, o.ChatRunID, o.Model, o.Source, s.NodeID, o.FinishedAt, o.DurationMS, o.StreamDurationMS, o.Error, prompt, completion, cached)
		saved = err == nil
		oldID = existing.String
		return err
	})
	if err != nil || !saved {
		s.removeBody(o.SessionID, o.ID)
	} else if oldID != "" && oldID != o.ID {
		s.removeBody(o.SessionID, oldID)
	}
	return err
}

func (s *Store) removeBody(sid, id string) {
	if err := os.Remove(s.bodyPath(sid, id)); err != nil && !os.IsNotExist(err) {
		log.Printf("payload body removal failed: %v", err)
	}
}

func (s *Store) bodyPath(sid, id string) string {
	return filepath.Join(s.Workspace, ".payloads", sid, id+".json")
}
func (s *Store) writeBody(sid, id string, body []byte) error {
	dir := filepath.Dir(s.bodyPath(sid, id))
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".tmp-*.json")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	_, err = f.Write(body)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(name, s.bodyPath(sid, id))
}

func (s *Store) purge(sid, operation, cutoff string) (bool, error) {
	changed := false
	var ids []string
	err := s.transaction(s.ctx, sid, func(q queryer) error {
		query := "DELETE FROM llm_payloads WHERE session_id=?"
		args := []any{sid}
		if operation == "purge-stale" {
			query += " AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND is_pinned=FALSE AND updated_at<?)"
			args = append(args, sid, cutoff)
		} else if operation != "purge" && operation != "purge-snapshots" {
			return errors.New("unknown payload operation")
		}
		rows, err := q.QueryContext(s.ctx, s.query(query+" RETURNING id"), args...)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
			if SafeSegment(id) {
				ids = append(ids, id)
			}
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		changed = len(ids) > 0 || operation != "purge-stale"
		if operation == "purge" {
			_, err = q.ExecContext(s.ctx, s.query("DELETE FROM llm_call_metrics WHERE session_id=?"), sid)
		}
		return err
	})
	if err == nil {
		for _, id := range ids {
			s.removeBody(sid, id)
		}
	}
	return changed, err
}
func (s *Store) PurgeMetrics(ctx context.Context, cutoff string) error {
	_, err := s.DB.ExecContext(ctx, s.query("DELETE FROM llm_call_metrics WHERE finished_at<?"), cutoff)
	return err
}
