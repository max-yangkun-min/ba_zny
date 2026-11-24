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

type InputMeta struct {
	InputKind  string
	ReceivedAt string
	TimeZone   string
}

type Item struct {
	NextTurnOnly bool    `json:"next_turn_only,omitempty"`
	ID           string  `json:"id"`
	SessionID    string  `json:"-"`
	Content      string  `json:"content"`
	Position     int64   `json:"position"`
	Version      int64   `json:"version"`
	Status       string  `json:"status"`
	RequestID    *string `json:"-"`
	RunID        *string `json:"target_run_id,omitempty"`
	ExecutionID  *string `json:"-"`
	Error        *string `json:"error,omitempty"`
	InputKind    string  `json:"-"`
	ReceivedAt   string  `json:"-"`
	TimeZone     string  `json:"-"`
	CreatedAt    string  `json:"created_at"`
	UpdatedAt    string  `json:"updated_at"`
}

type Snapshot struct {
	SessionID   string  `json:"session_id"`
	Revision    int64   `json:"revision"`
	Paused      bool    `json:"paused"`
	PauseReason *string `json:"pause_reason"`
	Items       []Item  `json:"items"`
}

// State is the queue header used by background scheduling. Reading it must
// not decode every pending message just to check whether the queue changed.
type State struct {
	Revision    int64
	Paused      bool
	PauseReason *string
}

func (s Store) State(ctx context.Context, sid string) (State, error) {
	var state State
	err := s.DB.QueryRowContext(ctx, s.query("SELECT revision,paused,pause_reason FROM session_message_queues WHERE session_id=?"), sid).Scan(&state.Revision, &state.Paused, &state.PauseReason)
	if errors.Is(err, sql.ErrNoRows) {
		return state, nil
	}
	return state, err
}

// IdleAfterRun excludes only the current leader whose consumption the owning
// runner has verified in its journal. All other unfinished inputs stay busy.
func (s Store) IdleAfterRun(ctx context.Context, sid, runID, consumedRequest string) (bool, error) {
	var busy bool
	err := s.DB.QueryRowContext(ctx, s.query(`SELECT EXISTS (
		SELECT 1 FROM queued_chat_messages WHERE session_id=?
		AND status IN ('pending','claimed','delivering')
		AND NOT (status='claimed' AND COALESCE(execution_id,'')=?
		AND COALESCE(client_request_id,'')=? AND client_request_id<>'')
	)`), sid, runID, consumedRequest).Scan(&busy)
	return !busy, err
}

type Receipt struct {
	Message          json.RawMessage `json:"-"`
	AppContext       json.RawMessage `json:"-"`
	ReplayResolution string          `json:"-"`
	Status           string          `json:"status"`
	RequestID        string          `json:"request_id"`
	ItemID           string          `json:"item_id,omitempty"`
	QueueStatus      string          `json:"queue_status,omitempty"`
	ExecutionID      *string         `json:"execution_id,omitempty"`
	Options          json.RawMessage `json:"options,omitempty"`
}

type Conflict struct {
	Message  string
	Snapshot Snapshot
}

func (e *Conflict) Error() string { return e.Message }

type Store struct {
	DB         *sql.DB
	Postgres   bool
	OnPrepared func(context.Context, PreparedWriter, string, string, string) error
}
type PreparedWriter interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type queryer interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

const columns = "id,session_id,content,position,version,status,client_request_id,target_run_id,execution_id,error,input_kind,received_at,time_zone,created_at,updated_at,(SELECT payload FROM prepared_chat_requests p WHERE p.session_id=queued_chat_messages.session_id AND p.client_request_id=queued_chat_messages.client_request_id)"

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
	var inputKind, receivedAt, timeZone, payload sql.NullString
	e := row.Scan(&i.ID, &i.SessionID, &i.Content, &i.Position, &i.Version, &i.Status, &i.RequestID, &i.RunID, &i.ExecutionID, &i.Error, &inputKind, &receivedAt, &timeZone, &i.CreatedAt, &i.UpdatedAt, &payload)
	i.InputKind = inputKind.String
	i.ReceivedAt = receivedAt.String
	i.TimeZone = timeZone.String
	if e == nil && payload.Valid {
		var prepared struct {
			Options struct {
				NextTurnOnly bool `json:"next_turn_only"`
			} `json:"options"`
		}
		e = json.Unmarshal([]byte(payload.String), &prepared)
		i.NextTurnOnly = prepared.Options.NextTurnOnly
	}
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
		if e = s.lockPostgres(ctx, q, sid); e != nil {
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
func (s Store) lockPostgres(ctx context.Context, q queryer, sid string) error {
	if !s.Postgres {
		return nil
	}
	if _, err := q.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", sid); err != nil {
		return err
	}
	var header string
	err := q.QueryRowContext(ctx, "SELECT session_id FROM session_message_queues WHERE session_id=$1 FOR UPDATE", sid).Scan(&header)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	return err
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

func nullableMetaString(raw string) *string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

// Enqueue is the internal text adapter used by channel and legacy protocol
// callers. All new SDK inputs use EnqueueInput and the same transaction below.
func (s Store) Enqueue(ctx context.Context, sid, content string, request *string, options json.RawMessage) (Snapshot, error) {
	return s.EnqueueWithMeta(ctx, sid, content, request, options, InputMeta{})
}

func (s Store) EnqueueWithMeta(ctx context.Context, sid, content string, request *string, options json.RawMessage, meta InputMeta) (Snapshot, error) {
	message, err := json.Marshal(content)
	if err != nil {
		return Snapshot{}, err
	}
	return s.enqueueInput(ctx, sid, content, request, message, options, nil, "", meta)
}

// EnqueueInput freezes the complete input and its captured application snapshot
// in the same transaction as its durable receipt. Derived snapshots are first
// acceptance wins; only explicit content/options define the idempotent intent.
func (s Store) EnqueueInput(ctx context.Context, sid, request string, message, options, appContext json.RawMessage, resolution string) (Snapshot, error) {
	return s.EnqueueInputWithMeta(ctx, sid, request, message, options, appContext, resolution, InputMeta{})
}

func (s Store) EnqueueInputWithMeta(ctx context.Context, sid, request string, message, options, appContext json.RawMessage, resolution string, meta InputMeta) (Snapshot, error) {
	content, err := DisplayMessage(message)
	if err != nil {
		return Snapshot{}, err
	}
	if request == "" {
		return Snapshot{}, errors.New("input requires client_request_id")
	}
	if len(options) == 0 {
		options = json.RawMessage(`{}`)
	}
	return s.enqueueInput(ctx, sid, content, &request, message, options, appContext, resolution, meta)
}

func sameInputIntent(a, b []byte) bool {
	var left, right map[string]json.RawMessage
	if json.Unmarshal(a, &left) != nil || json.Unmarshal(b, &right) != nil {
		return false
	}
	delete(left, "app_context")
	delete(right, "app_context")
	delete(left, "replay_resolution")
	delete(right, "replay_resolution")
	x, _ := json.Marshal(left)
	y, _ := json.Marshal(right)
	return sameJSON(x, y)
}

func (s Store) enqueueInput(ctx context.Context, sid, content string, request *string, message, options, appContext json.RawMessage, resolution string, meta InputMeta) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		return s.insertInput(ctx, q, sid, at, content, request, message, options, appContext, resolution, meta)
	})
}

// EnqueueInputTx writes an input alongside the caller's durable event cursor.
func (s Store) EnqueueInputTx(ctx context.Context, tx *sql.Tx, sid, request, content string, options json.RawMessage, meta InputMeta) error {
	if err := s.lockPostgres(ctx, tx, sid); err != nil {
		return err
	}
	message, err := json.Marshal(content)
	if err != nil {
		return err
	}
	return s.insertInput(ctx, tx, sid, now(), content, &request, message, options, nil, "", meta)
}

func (s Store) insertInput(ctx context.Context, q queryer, sid, at, content string, request *string, message, options, appContext json.RawMessage, resolution string, meta InputMeta) error {
	var deleting bool
	if err := q.QueryRowContext(ctx, s.query("SELECT EXISTS (SELECT 1 FROM session_message_queues WHERE session_id=? AND paused AND pause_reason=?)"), sid, DeletingChild).Scan(&deleting); err != nil {
		return err
	}
	if deleting {
		return ErrSessionDeleting
	}
	if options != nil && (request == nil || *request == "") {
		return errors.New("input requires client_request_id")
	}
	if options != nil && !json.Valid(options) {
		return errors.New("invalid input options")
	}
	opts := options
	if opts == nil {
		opts = json.RawMessage(`null`)
	}
	value := map[string]any{"message": message, "options": opts}
	if resolution != "" {
		value["replay_resolution"] = resolution
	}
	if len(appContext) > 0 {
		value["app_context"] = appContext
	}
	payload, e := json.Marshal(value)
	if e != nil {
		return e
	}
	inputKind := nullableMetaString(meta.InputKind)
	receivedAt := nullableMetaString(meta.ReceivedAt)
	timeZone := nullableMetaString(meta.TimeZone)

	if request != nil && *request != "" {
		var existing string
		e := q.QueryRowContext(ctx, s.query("SELECT id FROM queued_chat_messages WHERE session_id=? AND client_request_id=?"), sid, *request).Scan(&existing)
		if e == nil {
			var previous string
			e = q.QueryRowContext(ctx, s.query("SELECT payload FROM prepared_chat_requests WHERE session_id=? AND client_request_id=?"), sid, *request).Scan(&previous)
			if e != nil && !errors.Is(e, sql.ErrNoRows) {
				return e
			}
			if (e == nil || options != nil) && (e != nil || !sameInputIntent([]byte(previous), payload)) {
				return s.conflict(ctx, q, sid, "同一请求 ID 不能变更发送内容或参数")
			}
			if options != nil && s.OnPrepared != nil {
				return s.OnPrepared(ctx, q, sid, *request, existing)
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
	_, e = q.ExecContext(ctx, s.query("INSERT INTO queued_chat_messages(id,session_id,client_request_id,position,content,version,status,input_kind,received_at,time_zone,created_at,updated_at) SELECT ?,?,?,COALESCE(MAX(position),-1)+1,?,1,'pending',?,?,?,?,? FROM queued_chat_messages WHERE session_id=? AND status IN ('pending','delivering')"), item, sid, request, content, inputKind, receivedAt, timeZone, at, at, sid)
	if e != nil {
		return e
	}
	if options != nil {
		if _, e = q.ExecContext(ctx, s.query("INSERT INTO prepared_chat_requests(session_id,client_request_id,item_id,payload) VALUES(?,?,?,?)"), sid, *request, item, string(payload)); e != nil {
			return e
		}
		if s.OnPrepared != nil {
			if e = s.OnPrepared(ctx, q, sid, *request, item); e != nil {
				return e
			}
		}
	}
	return s.bump(ctx, q, sid, at)
}

func (s Store) Prepared(ctx context.Context, sid, request string) (Receipt, error) {
	v := Receipt{Status: "not_found", RequestID: request}
	var payload string
	e := s.DB.QueryRowContext(ctx, s.query("SELECT p.item_id,p.payload,q.status,COALESCE(q.target_run_id,q.execution_id) FROM prepared_chat_requests p LEFT JOIN queued_chat_messages q ON q.id=p.item_id AND q.session_id=p.session_id WHERE p.session_id=? AND p.client_request_id=?"), sid, request).Scan(&v.ItemID, &payload, &v.QueueStatus, &v.ExecutionID)
	if errors.Is(e, sql.ErrNoRows) {
		return v, nil
	}
	if e != nil {
		return v, e
	}
	var raw struct {
		Message          json.RawMessage `json:"message"`
		Options          json.RawMessage `json:"options"`
		AppContext       json.RawMessage `json:"app_context"`
		ReplayResolution string          `json:"replay_resolution"`
	}
	if e = json.Unmarshal([]byte(payload), &raw); e != nil {
		return v, e
	}
	v.Status = "accepted"
	v.Options, v.Message, v.AppContext, v.ReplayResolution = raw.Options, raw.Message, raw.AppContext, raw.ReplayResolution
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
func (s Store) Update(ctx context.Context, sid, item, content string, version int64) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		_, e := s.pending(ctx, q, sid, item, &version, "修改")
		if e != nil {
			return e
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
		if v.PauseReason != nil && *v.PauseReason == DeletingChild {
			return ErrSessionDeleting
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
	return s.ClaimItem(ctx, sid, "")
}

// ClaimItem uses the same queue lock for a currently eligible input, such as an
// explicit native answer while ordinary inputs wait for the current execution.
func (s Store) ClaimItem(ctx context.Context, sid, selected string) (*Item, error) {
	return s.ClaimBatch(ctx, sid, selected, nil)
}

// ClaimBatch binds explicitly compatible inputs to one execution using the
// existing claimed/delivering states. Every follower retains its own request.
func (s Store) ClaimBatch(ctx context.Context, sid, selected string, followers []string) (*Item, error) {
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
		i, e := scanItem(q.QueryRowContext(ctx, s.query("SELECT "+columns+" FROM queued_chat_messages WHERE session_id=? AND status='pending' AND (?='' OR id=?) AND NOT EXISTS (SELECT 1 FROM queued_chat_messages claimed WHERE claimed.session_id=? AND claimed.status='claimed') ORDER BY position,created_at,id LIMIT 1"), sid, selected, selected, sid))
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
		for _, follower := range followers {
			if follower == i.ID {
				continue
			}
			if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='delivering',target_run_id=?,error=NULL,version=version+1,updated_at=? WHERE id=? AND session_id=? AND status='pending'"), execution, at, follower, sid); e != nil {
				return e
			}
		}
		item = &i
		return s.bump(ctx, q, sid, at)
	})
	return item, e
}
func (s Store) Deliver(ctx context.Context, sid, item string, version int64, run *string) (Snapshot, error) {
	return s.mutate(ctx, sid, func(q queryer, at string) error {
		_, e := s.pending(ctx, q, sid, item, &version, "立即补充")
		if e != nil {
			return e
		}
		if _, e = q.ExecContext(ctx, s.query("UPDATE queued_chat_messages SET status='delivering',target_run_id=?,error=NULL,version=version+1,updated_at=? WHERE id=? AND session_id=?"), run, at, item, sid); e != nil {
			return e
		}
		return s.bump(ctx, q, sid, at)
	})
}

// RecoverAttempt fences late compensation by the complete immutable attempt.
func (s Store) RecoverAttempt(ctx context.Context, i Item, message string, rejected bool) (Snapshot, bool, error) {
	status := i.Status
	if rejected {
		status = Pending
	}
	return s.updateAttempt(ctx, i, status, &message)
}

// CancelAttempt discards an in-flight attempt without making it eligible for another claim.
func (s Store) CancelAttempt(ctx context.Context, i Item) error {
	_, _, err := s.updateAttempt(ctx, i, Cancelled, nil)
	return err
}

func (s Store) updateAttempt(ctx context.Context, i Item, status string, message *string) (Snapshot, bool, error) {
	if i.Status != Claimed && i.Status != Delivering {
		return Snapshot{}, false, errors.New("only an in-flight queue attempt can be recovered")
	}
	var execution, run *string
	if status == i.Status {
		execution, run = i.ExecutionID, i.RunID
	}
	changed := false
	v, e := s.mutate(ctx, i.SessionID, func(q queryer, at string) error {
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

// RecoverableSessions intentionally has no service URL: persisted work belongs
// to sessions, never to the process or port that originally received it.
func (s Store) RecoverableSessions(ctx context.Context) ([]string, error) {
	rows, e := s.DB.QueryContext(ctx, `SELECT DISTINCT q.session_id
        FROM queued_chat_messages q
        WHERE q.status IN ('pending','delivering','claimed')
          AND (q.status <> 'pending' OR NOT EXISTS (
              SELECT 1 FROM session_message_queues state
              WHERE state.session_id = q.session_id AND state.paused
          ))
        ORDER BY q.session_id`)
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
func (s Store) RequestActive(ctx context.Context, sid, request string) (bool, error) {
	var item string
	err := s.DB.QueryRowContext(ctx, s.query("SELECT id FROM queued_chat_messages WHERE session_id=? AND client_request_id=? AND status IN ('pending','claimed') LIMIT 1"), sid, request).Scan(&item)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// CancelUnstartedTx settles a pending item or a claim that the caller proved
// never started. The same immutable attempt guard is used for normal recovery.
func (s Store) CancelUnstartedTx(ctx context.Context, tx *sql.Tx, item Item, reason string) (bool, error) {
	if item.Status != Pending && item.Status != Claimed {
		return false, errors.New("only an unstarted input may be cancelled")
	}
	if err := s.lockPostgres(ctx, tx, item.SessionID); err != nil {
		return false, err
	}
	at := now()
	result, err := tx.ExecContext(ctx, s.query(`UPDATE queued_chat_messages
		SET status='cancelled',execution_id=NULL,target_run_id=NULL,error=?,version=version+1,updated_at=?
		WHERE session_id=? AND id=? AND status=? AND version=? AND COALESCE(execution_id,'')=COALESCE(?,'')`),
		reason, at, item.SessionID, item.ID, item.Status, item.Version, item.ExecutionID)
	if err != nil {
		return false, err
	}
	changed, err := result.RowsAffected()
	if err != nil || changed == 0 {
		return false, err
	}
	return true, s.bump(ctx, tx, item.SessionID, at)
}
