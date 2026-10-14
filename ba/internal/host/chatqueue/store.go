// Package chatqueue owns durable input receipts and queue transitions. It does
// not assign Python workers or own runner execution leases.
package chatqueue

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	Pending    = "pending"
	Delivering = "delivering"
	Claimed    = "claimed"
	Consumed   = "consumed"
	Cancelled  = "cancelled"
)

type Item struct {
	ID          string  `json:"id"`
	SessionID   string  `json:"-"`
	Content     string  `json:"content"`
	Position    int64   `json:"position"`
	Version     int64   `json:"version"`
	Status      string  `json:"status"`
	RequestID   *string `json:"-"`
	RunID       *string `json:"target_run_id,omitempty"`
	ExecutionID *string `json:"-"`
	Error       *string `json:"error,omitempty"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

type Snapshot struct {
	SessionID   string  `json:"session_id"`
	Revision    int64   `json:"revision"`
	Paused      bool    `json:"paused"`
	PauseReason *string `json:"pause_reason"`
	Items       []Item  `json:"items"`
}

type Receipt struct {
	Status      string          `json:"status"`
	RequestID   string          `json:"request_id"`
	ItemID      string          `json:"item_id,omitempty"`
	QueueStatus string          `json:"queue_status,omitempty"`
	ExecutionID *string         `json:"execution_id,omitempty"`
	Options     json.RawMessage `json:"options,omitempty"`
}

type Conflict struct {
	Message  string
	Snapshot Snapshot
}

func (e *Conflict) Error() string { return e.Message }

type Store struct {
	DB       *sql.DB
	Postgres bool
}
type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

const columns = "id,session_id,content,position,version,status,client_request_id,target_run_id,execution_id,error,created_at,updated_at"

func (s Store) query(raw string) string {
	if !s.Postgres {
		return raw
	}
	var b strings.Builder
	n := 0
	for _, c := range raw {
		if c == '?' {
			n++
			fmt.Fprintf(&b, "$%d", n)
		} else {
			b.WriteRune(c)
		}
	}
	return b.String()
}
func id(prefix string) (string, error) {
	var b [6]byte
	if _, e := rand.Read(b[:]); e != nil {
		return "", e
	}
	return prefix + hex.EncodeToString(b[:]), nil
}
func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }
func scanItem(row interface{ Scan(...any) error }) (Item, error) {
	var i Item
	e := row.Scan(&i.ID, &i.SessionID, &i.Content, &i.Position, &i.Version, &i.Status, &i.RequestID, &i.RunID, &i.ExecutionID, &i.Error, &i.CreatedAt, &i.UpdatedAt)
	return i, e
}
func (s Store) snapshot(ctx context.Context, q queryer, sid string) (Snapshot, error) {
	v := Snapshot{SessionID: sid, Items: []Item{}}
	e := q.QueryRowContext(ctx, s.query("SELECT revision,paused,pause_reason FROM session_message_queues WHERE session_id=?"), sid).Scan(&v.Revision, &v.Paused, &v.PauseReason)
	if e != nil && !errors.Is(e, sql.ErrNoRows) {
		return v, e
	}
	rows, e := q.QueryContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND status IN ('pending','delivering') ORDER BY position,created_at,id"), sid)
	if e != nil {
		return v, e
	}
	defer rows.Close()
	for rows.Next() {
		i, e := scanItem(rows)
		if e != nil {
			return v, e
		}
		v.Items = append(v.Items, i)
	}
	return v, rows.Err()
}
func (s Store) Snapshot(ctx context.Context, sid string) (Snapshot, error) {
	// Both header and items must describe one database snapshot.
	tx, e := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if e != nil {
		return Snapshot{}, e
	}
	defer tx.Rollback()
	v, e := s.snapshot(ctx, tx, sid)
	if e != nil {
		return v, e
	}
	return v, tx.Commit()
}
func (s Store) Item(ctx context.Context, sid, item string) (Item, error) {
	return scanItem(s.DB.QueryRowContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND id=?"), sid, item))
}

// write uses the same PostgreSQL advisory key as Python's queue/deletion
// transactions. SQLite acquires its write lock before reading any versions.
func (s Store) write(ctx context.Context, sid string, work func(queryer) error) error {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return e
	}
	defer conn.Close()
	var q queryer = conn
	var tx *sql.Tx
	if s.Postgres {
		tx, e = conn.BeginTx(ctx, nil)
		if e != nil {
			return e
		}
		defer tx.Rollback()
		q = tx
		if _, e = q.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", sid); e != nil {
			return e
		}
		// The history consumer locks the queue header before settling receipts.
		// Take that same row lock before reading item versions.
		var header string
		if e = q.QueryRowContext(ctx, "SELECT session_id FROM session_message_queues WHERE session_id=$1 FOR UPDATE", sid).Scan(&header); e != nil && !errors.Is(e, sql.ErrNoRows) {
			return e
		}
	} else {
		if _, e = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); e != nil {
			return e
		}
		defer func() {
			cleanup, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_, _ = conn.ExecContext(cleanup, "ROLLBACK")
		}()
	}
	if e = work(q); e != nil {
		return e
	}
	if e = ctx.Err(); e != nil {
		return e
	}
	if tx != nil {
		return tx.Commit()
	}
	_, e = conn.ExecContext(ctx, "COMMIT")
	return e
}
func (s Store) bump(ctx context.Context, q queryer, sid, at string) error {
	_, e := q.ExecContext(ctx, s.query("INSERT INTO session_message_queues(session_id,revision,paused,pause_reason,updated_at) VALUES(?,1,?,NULL,?) ON CONFLICT(session_id) DO UPDATE SET revision=session_message_queues.revision+1,updated_at=excluded.updated_at"), sid, false, at)
	return e
}
func (s Store) conflict(ctx context.Context, q queryer, sid, message string) error {
	v, e := s.snapshot(ctx, q, sid)
	if e != nil {
		return e
	}
	return &Conflict{message, v}
}
func (s Store) mutate(ctx context.Context, sid string, work func(queryer, string) error) (Snapshot, error) {
	var v Snapshot
	e := s.write(ctx, sid, func(q queryer) error {
		if e := work(q, now()); e != nil {
			return e
		}
		var e error
		v, e = s.snapshot(ctx, q, sid)
		return e
	})
	return v, e
}
func sameJSON(a, b []byte) bool {
	decode := func(raw []byte) (any, error) {
		d := json.NewDecoder(strings.NewReader(string(raw)))
		d.UseNumber()
		var v any
		e := d.Decode(&v)
		return v, e
	}
	av, ae := decode(a)
	bv, be := decode(b)
	return ae == nil && be == nil && sameJSONValue(av, bv)
}

func sameJSONValue(a, b any) bool {
	switch left := a.(type) {
	case json.Number:
		right, ok := b.(json.Number)
		if !ok {
			return false
		}
		if left == right {
			return true
		}
		zero := func(n json.Number) bool {
			coefficient := strings.FieldsFunc(string(n), func(c rune) bool { return c == 'e' || c == 'E' })[0]
			return strings.Trim(coefficient, "-+0.") == ""
		}
		if zero(left) && zero(right) {
			return true
		}
		// Gateway JSON numbers are finite float64 values. Keep exact decimal
		// comparison for money/IDs, without expanding arbitrary huge exponents.
		for _, number := range []json.Number{left, right} {
			value, err := strconv.ParseFloat(string(number), 64)
			if err != nil || value == 0 {
				return false
			}
		}
		x, ok := new(big.Rat).SetString(string(left))
		if !ok {
			return false
		}
		y, ok := new(big.Rat).SetString(string(right))
		return ok && x.Cmp(y) == 0
	case map[string]any:
		right, ok := b.(map[string]any)
		if !ok || len(left) != len(right) {
			return false
		}
		for key, value := range left {
			other, exists := right[key]
			if !exists || !sameJSONValue(value, other) {
				return false
			}
		}
		return true
	case []any:
		right, ok := b.([]any)
		if !ok || len(left) != len(right) {
			return false
		}
		for i, value := range left {
			if !sameJSONValue(value, right[i]) {
				return false
			}
		}
		return true
	default:
		return reflect.DeepEqual(a, b)
	}
}

// Enqueue atomically records the immutable prepared payload and queue item.
// options == nil retains the existing unprepared-input contract.
func (s Store) Enqueue(ctx context.Context, sid, content string, request *string, options json.RawMessage) (Snapshot, error) {
	if options != nil && (request == nil || *request == "") {
		return Snapshot{}, errors.New("prepared input requires client_request_id")
	}
	if options != nil && !json.Valid(options) {
		return Snapshot{}, errors.New("invalid prepared options")
	}
	opts := options
	if opts == nil {
		opts = json.RawMessage(`null`)
	}
	payload, e := json.Marshal(map[string]any{"message": content, "options": opts})
	if e != nil {
		return Snapshot{}, e
	}
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		if request != nil && *request != "" {
			var existing string
			e := q.QueryRowContext(ctx, s.query("SELECT id FROM queued_chat_messages WHERE session_id=? AND client_request_id=?"), sid, *request).Scan(&existing)
			if e == nil {
				var previous string
				e = q.QueryRowContext(ctx, s.query("SELECT payload FROM prepared_chat_requests WHERE session_id=? AND client_request_id=?"), sid, *request).Scan(&previous)
				if e != nil && !errors.Is(e, sql.ErrNoRows) {
					return e
				}
				if (e == nil || options != nil) && (e != nil || !sameJSON([]byte(previous), payload)) {
					return s.conflict(ctx, q, sid, "同一请求 ID 不能变更发送内容或参数")
				}
				return nil
			}
			if !errors.Is(e, sql.ErrNoRows) {
				return e
			}
		}
		item, e := id("qm_")
		if e != nil {
			return e
		}
		_, e = q.ExecContext(ctx, s.query("INSERT INTO queued_chat_messages(id,session_id,client_request_id,position,content,version,status,created_at,updated_at) SELECT ?,?,?,COALESCE(MAX(position),-1)+1,?,1,'pending',?,? FROM queued_chat_messages WHERE session_id=? AND status IN ('pending','delivering')"), item, sid, request, content, at, at, sid)
		if e != nil {
			return e
		}
		if options != nil {
			if _, e = q.ExecContext(ctx, s.query("INSERT INTO prepared_chat_requests(session_id,client_request_id,item_id,payload) VALUES(?,?,?,?)"), sid, *request, item, string(payload)); e != nil {
				return e
			}
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Prepared(ctx context.Context, sid, request string) (Receipt, error) {
	v := Receipt{Status: "not_found", RequestID: request}
	var payload string
	e := s.DB.QueryRowContext(ctx, s.query("SELECT p.item_id,p.payload,q.status,q.execution_id FROM prepared_chat_requests p LEFT JOIN queued_chat_messages q ON q.id=p.item_id AND q.session_id=p.session_id WHERE p.session_id=? AND p.client_request_id=?"), sid, request).Scan(&v.ItemID, &payload, &v.QueueStatus, &v.ExecutionID)
	if errors.Is(e, sql.ErrNoRows) {
		return v, nil
	}
	if e != nil {
		return v, e
	}
	var raw struct {
		Options json.RawMessage `json:"options"`
	}
	if e = json.Unmarshal([]byte(payload), &raw); e != nil {
		return v, e
	}
	v.Status = "accepted"
	v.Options = raw.Options
	return v, nil
}
func (s Store) pending(ctx context.Context, q queryer, sid, item string, version *int64, action string) (Item, error) {
	v, e := scanItem(q.QueryRowContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND id=?"), sid, item))
	if errors.Is(e, sql.ErrNoRows) {
		return v, s.conflict(ctx, q, sid, "该消息已不在队列中，无法"+action)
	}
	if e != nil {
		return v, e
	}
	if v.Status != Pending {
		return v, s.conflict(ctx, q, sid, "该消息已开始执行，无法"+action)
	}
	if version != nil && *version != v.Version {
		return v, s.conflict(ctx, q, sid, "该消息已被其他操作更新，无法"+action)
	}
	return v, nil
}
func (s Store) immutable(ctx context.Context, q queryer, i Item) (bool, error) {
	if i.RequestID == nil {
		return false, nil
	}
	var n int
	e := q.QueryRowContext(ctx, s.query("SELECT 1 FROM prepared_chat_requests WHERE session_id=? AND client_request_id=?"), i.SessionID, *i.RequestID).Scan(&n)
	if errors.Is(e, sql.ErrNoRows) {
		return false, nil
	}
	return e == nil, e
}
func (s Store) Update(ctx context.Context, sid, item, content string, version int64) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		i, e := s.pending(ctx, q, sid, item, &version, "修改")
		if e != nil {
			return e
		}
		fixed, e := s.immutable(ctx, q, i)
		if e != nil {
			return e
		}
		if fixed {
			return s.conflict(ctx, q, sid, "已保存的发送请求不能修改，请取消后重新发送")
		}
		if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET content=?,version=version+1,updated_at=? WHERE id=? AND session_id=?"), content, at, item, sid); e != nil {
			return e
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Cancel(ctx context.Context, sid, item string, version *int64) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		if _, e := s.pending(ctx, q, sid, item, version, "删除"); e != nil {
			return e
		}
		if _, e := q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='cancelled',version=version+1,updated_at=? WHERE id=? AND session_id=?"), at, item, sid); e != nil {
			return e
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Reorder(ctx context.Context, sid string, revision int64, ordered []string) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		v, e := s.snapshot(ctx, q, sid)
		if e != nil {
			return e
		}
		if v.Revision != revision {
			return &Conflict{"队列已被其他操作更新，请按最新顺序重试", v}
		}
		ids := []string{}
		for _, i := range v.Items {
			if i.Status == Pending {
				ids = append(ids, i.ID)
			}
		}
		sorted := append([]string{}, ordered...)
		sort.Strings(sorted)
		sort.Strings(ids)
		if !reflect.DeepEqual(ids, sorted) {
			return &Conflict{"队列内容已变化，请刷新后重试", v}
		}
		for n, item := range ordered {
			if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET position=?,updated_at=? WHERE id=? AND session_id=?"), n, at, item, sid); e != nil {
				return e
			}
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Pause(ctx context.Context, sid string, paused bool, reason *string, onlyActive bool) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		v, e := s.snapshot(ctx, q, sid)
		if e != nil {
			return e
		}
		if onlyActive && len(v.Items) == 0 {
			var n int
			e = q.QueryRowContext(ctx, s.query("SELECT 1 FROM queued_chat_messages WHERE session_id=? AND status='claimed' LIMIT 1"), sid).Scan(&n)
			if errors.Is(e, sql.ErrNoRows) {
				return nil
			}
			if e != nil {
				return e
			}
		}
		if paused && v.Paused && reflect.DeepEqual(v.PauseReason, reason) {
			return nil
		}
		if !paused && !v.Paused && len(v.Items) == 0 {
			return nil
		}
		if !paused {
			reason = nil
		}
		if _, e = q.ExecContext(ctx, s.query("INSERT INTO session_message_queues(session_id,revision,paused,pause_reason,updated_at) VALUES(?,0,?,?,?) ON CONFLICT(session_id) DO UPDATE SET paused=excluded.paused,pause_reason=excluded.pause_reason"), sid, paused, reason, at); e != nil {
			return e
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Claim(ctx context.Context, sid string) (*Item, error) {
	var item *Item
	e := s.write(ctx, sid, func(q queryer) error {
		var paused bool
		e := q.QueryRowContext(ctx, s.query("SELECT paused FROM session_message_queues WHERE session_id=?"), sid).Scan(&paused)
		if e != nil && !errors.Is(e, sql.ErrNoRows) {
			return e
		}
		if paused {
			return nil
		}
		i, e := scanItem(q.QueryRowContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM queued_chat_messages claimed WHERE claimed.session_id=? AND claimed.status='claimed') ORDER BY position,created_at,id LIMIT 1"), sid, sid))
		if errors.Is(e, sql.ErrNoRows) {
			return nil
		}
		if e != nil {
			return e
		}
		execution, e := id("ex_")
		if e != nil {
			return e
		}
		at := now()
		if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='claimed',execution_id=?,error=NULL,version=version+1,updated_at=? WHERE id=? AND session_id=?"), execution, at, i.ID, sid); e != nil {
			return e
		}
		i.Status = Claimed
		i.ExecutionID = &execution
		i.Error = nil
		i.Version++
		i.UpdatedAt = at
		item = &i
		return s.bump(ctx, q, sid, at)
	})
	return item, e
}
func (s Store) Deliver(ctx context.Context, sid, item string, version int64, run *string) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		i, e := s.pending(ctx, q, sid, item, &version, "立即补充")
		if e != nil {
			return e
		}
		fixed, e := s.immutable(ctx, q, i)
		if e != nil {
			return e
		}
		if fixed {
			return s.conflict(ctx, q, sid, "已保存的发送请求应作为独立输入执行")
		}
		if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='delivering',target_run_id=?,error=NULL,version=version+1,updated_at=? WHERE id=? AND session_id=?"), run, at, item, sid); e != nil {
			return e
		}
		return s.bump(ctx, q, sid, at)
	})
}

// RecoverAttempt fences late compensation by the complete immutable attempt.
func (s Store) RecoverAttempt(ctx context.Context, i Item, message string, rejected bool) (Snapshot, bool, error) {
	if i.Status != Claimed && i.Status != Delivering {
		return Snapshot{}, false, errors.New("only an in-flight queue attempt can be recovered")
	}
	changed := false
	v, e := s.mutate(ctx, i.SessionID, func(q queryer, at string) error {
		status, execution, run := i.Status, i.ExecutionID, i.RunID
		if rejected {
			status = Pending
			execution = nil
			run = nil
		}
		r, e := q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status=?,execution_id=?,target_run_id=?,error=?,version=version+1,updated_at=? WHERE id=? AND session_id=? AND status=? AND version=? AND COALESCE(execution_id,'')=COALESCE(?,'') AND COALESCE(target_run_id,'')=COALESCE(?,'')"), status, execution, run, message, at, i.ID, i.SessionID, i.Status, i.Version, i.ExecutionID, i.RunID)
		if e != nil {
			return e
		}
		n, e := r.RowsAffected()
		if e != nil {
			return e
		}
		changed = n == 1
		if !changed {
			return nil
		}
		return s.bump(ctx, q, i.SessionID, at)
	})
	return v, changed, e
}
func (s Store) RetryAttempt(ctx context.Context, i Item) (*Item, error) {
	if i.Error == nil || (i.Status != Claimed && i.Status != Delivering) {
		return nil, nil
	}
	var result *Item
	e := s.write(ctx, i.SessionID, func(q queryer) error {
		at := now()
		r, e := q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET error=NULL,version=version+1,updated_at=? WHERE id=? AND session_id=? AND status=? AND version=? AND COALESCE(execution_id,'')=COALESCE(?,'') AND COALESCE(target_run_id,'')=COALESCE(?,'') AND error IS NOT NULL"), at, i.ID, i.SessionID, i.Status, i.Version, i.ExecutionID, i.RunID)
		if e != nil {
			return e
		}
		n, e := r.RowsAffected()
		if e != nil {
			return e
		}
		if n != 1 {
			return nil
		}
		i.Version++
		i.UpdatedAt = at
		result = &i
		return s.bump(ctx, q, i.SessionID, at)
	})
	return result, e
}

func (s Store) Attempts(ctx context.Context, sid string) ([]Item, error) {
	rows, e := s.DB.QueryContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND status IN ('claimed','delivering') ORDER BY position,created_at,id"), sid)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	items := []Item{}
	for rows.Next() {
		i, e := scanItem(rows)
		if e != nil {
			return nil, e
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

func (s Store) FailedAttempts(ctx context.Context, sid string) ([]Item, error) {
	rows, e := s.DB.QueryContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND status IN ('claimed','delivering') AND error IS NOT NULL ORDER BY position,created_at,id"), sid)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	items := []Item{}
	for rows.Next() {
		i, e := scanItem(rows)
		if e != nil {
			return nil, e
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

// RecoverableSessions intentionally has no service URL: persisted work belongs
// to sessions, never to the process or port that originally received it.
func (s Store) RecoverableSessions(ctx context.Context) ([]string, error) {
	rows, e := s.DB.QueryContext(ctx, "SELECT DISTINCT session_id FROM queued_chat_messages WHERE status IN ('pending','delivering','claimed') ORDER BY session_id")
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var sid string
		if e = rows.Scan(&sid); e != nil {
			return nil, e
		}
		ids = append(ids, sid)
	}
	return ids, rows.Err()
}
func (s Store) FinishClaim(ctx context.Context, sid, item string) error {
	return s.write(ctx, sid, func(q queryer) error {
		_, e := q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='consumed',updated_at=? WHERE session_id=? AND id=? AND status='claimed'"), now(), sid, item)
		return e
	})
}
func (s Store) ReleaseClaimed(ctx context.Context, sid string) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		r, e := q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='pending',execution_id=NULL,target_run_id=NULL,version=version+1,updated_at=? WHERE session_id=? AND status='claimed'"), at, sid)
		if e != nil {
			return e
		}
		n, e := r.RowsAffected()
		if e != nil {
			return e
		}
		if n == 0 {
			return nil
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) ReleaseDeliveries(ctx context.Context, sid string, run *string) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		query := "UPDATE queued_chat_messages SET status='pending',target_run_id=NULL,version=version+1,updated_at=? WHERE session_id=? AND status='delivering'"
		args := []any{at, sid}
		if run != nil {
			query += " AND (target_run_id=? OR target_run_id IS NULL)"
			args = append(args, *run)
		}
		r, e := q.ExecContext(ctx, s.query(query), args...)
		if e != nil {
			return e
		}
		n, e := r.RowsAffected()
		if e != nil {
			return e
		}
		if n == 0 {
			return nil
		}
		return s.bump(ctx, q, sid, at)
	})
}
func (s Store) Delete(ctx context.Context, sid string) error {
	return s.write(ctx, sid, func(q queryer) error {
		for _, table := range []string{"prepared_chat_requests", "queued_chat_messages", "session_message_queues"} {
			if _, e := q.ExecContext(ctx, s.query("DELETE FROM "+table+" WHERE session_id=?"), sid); e != nil {
				return e
			}
		}
		return nil
	})
}

func (s Store) RequestActive(ctx context.Context, sid, request string) (bool, error) {
	var item string
	err := s.DB.QueryRowContext(ctx, s.query("SELECT id FROM queued_chat_messages WHERE session_id=? AND client_request_id=? AND status IN ('pending','claimed') LIMIT 1"), sid, request).Scan(&item)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}
