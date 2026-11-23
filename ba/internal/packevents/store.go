// Package packevents owns durable event decisions and pack-to-session routes.
// Execution and queue ownership remain in the existing chatqueue/runner path.
package packevents

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packfn"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/google/uuid"
)

const DefaultDailyWakeups = 50
const DefaultConsecutiveTurns = 6

var ErrUnavailable = packstate.ErrUnavailable

type Event struct {
	ID        string          `json:"id"`
	User      string          `json:"-"`
	Pack      string          `json:"pack"`
	Version   string          `json:"version"`
	Key       string          `json:"dedupe_key"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
	Status    string          `json:"status"`
	Reason    string          `json:"reason"`
	Planned   bool            `json:"-"`
	CreatedAt string          `json:"created_at"`
}

type Source struct {
	Pack    string `json:"pack"`
	Version string `json:"version"`
	Title   string `json:"title"`
	EventID string `json:"event_id"`
	Tag     string `json:"tag"`
}

type Delivery struct {
	Session string `json:"session_id"`
	Request string `json:"client_request_id"`
	Message string `json:"message"`
	Status  string `json:"status"`
	Source  Source `json:"source"`
}

type Store struct{ packstate.Store }

func stableID(prefix string, values ...string) string {
	raw, _ := json.Marshal(values)
	sum := sha256.Sum256(raw)
	return prefix + hex.EncodeToString(sum[:])[:24]
}

func (s Store) enabled(ctx context.Context, q packstate.SQL, user, name string) (pack.Package, error) {
	return s.Store.Package(ctx, q, user, name)
}

// InsertInternal participates in the caller's data transaction, so a committed
// record change can never lose its change event. Identity comes from the caller's
// already-checked package, not from event payload fields.
func (s Store) InsertInternal(ctx context.Context, q packstate.SQL, user, name, version, key, kind string, payload json.RawMessage) error {
	_, err := q.ExecContext(ctx, s.Bind(`INSERT INTO pack_event(id,user_id,pack,version,dedupe_key,type,payload,status,reason,planned,created_at) VALUES(?,?,?,?,?,?,?,'pending','',?,?) ON CONFLICT(user_id,pack,dedupe_key) DO NOTHING`), uuid.NewString(), user, name, version, key, kind, string(payload), false, time.Now().UTC().Format(time.RFC3339Nano))
	return err
}

// Admit commits the external event before any function or delivery is attempted.
// The database uniqueness constraint, rather than an in-memory cache, dedupes it.
func (s Store) Admit(ctx context.Context, user, name, key, kind string, payload json.RawMessage) (Event, error) {
	var event Event
	if err := validateEvent(key, kind, payload); err != nil {
		return event, err
	}
	err := s.Write(ctx, user, name, func(q packstate.SQL) error {
		var err error
		event, err = s.admit(ctx, q, user, name, key, kind, payload)
		return err
	})
	return event, err
}

const eventColumns = `id,user_id,pack,version,dedupe_key,type,payload,status,reason,planned,created_at`

func scanEvent(row interface{ Scan(...any) error }) (Event, error) {
	var e Event
	var raw string
	err := row.Scan(&e.ID, &e.User, &e.Pack, &e.Version, &e.Key, &e.Type, &raw, &e.Status, &e.Reason, &e.Planned, &e.CreatedAt)
	e.Payload = json.RawMessage(raw)
	return e, err
}
func (s Store) Get(ctx context.Context, user, name, id string) (Event, error) {
	return scanEvent(s.DB.QueryRowContext(ctx, s.Bind(`SELECT `+eventColumns+` FROM pack_event WHERE user_id=? AND pack=? AND id=?`), user, name, id))
}

// PendingCursor rotates each class by stable ID. Unplanned events lead the
// batch; reserve one retry slot when both classes fill it so neither can starve.
// The cursor is local to a scanner: a restart can safely repeat durable work.
type PendingCursor struct{ Unplanned, Planned string }

func (s Store) Pending(ctx context.Context, cursor *PendingCursor) ([]Event, error) {
	read := func(planned bool, after string, limit int) ([]Event, error) {
		out := []Event{}
		page := func(condition string, args ...any) error {
			args = append([]any{planned}, args...)
			args = append(args, limit-len(out))
			rows, err := s.DB.QueryContext(ctx, s.Bind(`SELECT `+eventColumns+` FROM pack_event WHERE status='pending' AND planned=? `+condition+` ORDER BY id LIMIT ?`), args...)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				e, err := scanEvent(rows)
				if err != nil {
					return err
				}
				out = append(out, e)
			}
			return rows.Err()
		}
		if after == "" {
			if err := page(""); err != nil {
				return nil, err
			}
		} else {
			if err := page(`AND id>?`, after); err != nil {
				return nil, err
			}
			if len(out) < limit {
				if err := page(`AND id<=?`, after); err != nil {
					return nil, err
				}
			}
		}
		return out, nil
	}
	unplanned, err := read(false, cursor.Unplanned, 100)
	if err != nil {
		return nil, err
	}
	planned, err := read(true, cursor.Planned, max(1, 100-len(unplanned)))
	if err != nil {
		return nil, err
	}
	if len(unplanned)+len(planned) > 100 {
		unplanned = unplanned[:100-len(planned)]
	}
	if len(unplanned) > 0 {
		cursor.Unplanned = unplanned[len(unplanned)-1].ID
	}
	if len(planned) > 0 {
		cursor.Planned = planned[len(planned)-1].ID
	}
	return append(unplanned, planned...), nil
}

func (s Store) finish(ctx context.Context, q packstate.SQL, e Event, status, reason string) error {
	_, err := q.ExecContext(ctx, s.Bind(`UPDATE pack_event SET status=?,reason=?,planned=? WHERE id=?`), status, reason, true, e.ID)
	return err
}

// runFunction is replaced in tests to simulate an engine that is not ready.
var runFunction = packfn.Run

type Decision struct {
	Match   *bool          `json:"match"`
	Tag     string         `json:"tag"`
	Vars    map[string]any `json:"vars"`
	Message string         `json:"message"`
}
type deliverRule struct {
	Missing string `json:"missing"`
	Title   string `json:"session_title"`
	Busy    string `json:"busy"`
}

// Plan atomically saves the function decisions, route reservations and limits.
// External session creation and idempotent queue admission happen after commit.
func (s Store) Plan(ctx context.Context, event Event, history func(context.Context, string) (sessions.History, error)) error {
	return s.Write(ctx, event.User, event.Pack, func(q packstate.SQL) error {
		e, err := scanEvent(q.QueryRowContext(ctx, s.Bind(`SELECT `+eventColumns+` FROM pack_event WHERE id=?`), event.ID))
		if err != nil || e.Status != "pending" || e.Planned {
			return err
		}
		p, err := s.enabled(ctx, q, e.User, e.Pack)
		if errors.Is(err, ErrUnavailable) {
			reason := "风格已停用"
			if errors.Is(err, packstate.ErrStyleInactive) {
				reason = "风格未启用"
			}
			return s.finish(ctx, q, e, "skipped", reason)
		}
		if err != nil {
			return err
		}
		if p.Manifest.Version != e.Version {
			return s.finish(ctx, q, e, "skipped", "风格版本已变更")
		}
		limits := pack.Limits{DailyWakeups: DefaultDailyWakeups, ConsecutiveEventTurns: DefaultConsecutiveTurns}
		if p.Manifest.Limits != nil {
			limits = *p.Manifest.Limits
		}
		if limits.DailyWakeups <= 0 || limits.ConsecutiveEventTurns <= 0 {
			return s.finish(ctx, q, e, "skipped", "风格的自动处理次数已设为零")
		}
		input, _ := json.Marshal(map[string]any{"event": map[string]any{"type": e.Type, "payload": e.Payload}})
		deliveries := 0
		reason := "没有匹配的触发条件"
		seenTags := map[string]bool{}
		type matched struct {
			rule     deliverRule
			decision Decision
		}
		matches := []matched{}
		for _, trigger := range p.Manifest.Triggers {
			if trigger.On != "event:"+e.Type && trigger.On != e.Type {
				continue
			}
			var rule deliverRule
			if json.Unmarshal(trigger.Deliver, &rule) != nil || rule.Busy != "queue" || (rule.Missing != "create" && rule.Missing != "drop") {
				return s.finish(ctx, q, e, "failed", "触发器的投递设置无效")
			}
			raw, runErr := runFunction(ctx, p.Files[trigger.Function], input, packfn.Limits{})
			if errors.Is(runErr, packfn.ErrNotReady) {
				// Roll back and keep the event pending; the next scan retries it.
				return runErr
			}
			if runErr != nil {
				return s.finish(ctx, q, e, "failed", "触发条件执行失败: "+runErr.Error())
			}
			var decision Decision
			if json.Unmarshal(raw, &decision) != nil || decision.Match == nil {
				return s.finish(ctx, q, e, "failed", "触发条件返回格式无效")
			}
			if !*decision.Match {
				continue
			}
			if strings.TrimSpace(decision.Tag) == "" || len(decision.Tag) > 256 {
				return s.finish(ctx, q, e, "failed", "触发条件没有返回有效标签")
			}
			if seenTags[decision.Tag] {
				continue
			}
			seenTags[decision.Tag] = true
			matches = append(matches, matched{rule, decision})
		}
		// Validate every matching function before reserving routes or charging
		// limits, so a later invalid trigger cannot leave a partial decision.
		for _, match := range matches {
			rule, decision := match.rule, match.decision
			ids, err := s.routes(ctx, q, e.User, e.Pack, decision.Tag)
			if err != nil {
				return err
			}
			if len(ids) == 0 && rule.Missing != "create" {
				reason = "没有标签对应的对话"
				continue
			}
			count, marks, err := s.consecutive(ctx, q, e, decision.Tag, ids, history)
			if err != nil {
				return err
			}
			day := time.Now().UTC().Format("2006-01-02")
			var used int
			err = q.QueryRowContext(ctx, s.Bind(`SELECT wakeups FROM pack_daily_limit WHERE user_id=? AND pack=? AND day=?`), e.User, e.Pack, day).Scan(&used)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			needed := max(len(ids), 1)
			if used+needed > limits.DailyWakeups {
				reason = "已达到每日自动处理上限"
				continue
			}
			if count >= limits.ConsecutiveEventTurns {
				reason = "连续触发次数已达上限，等待用户发言"
				continue
			}
			if len(ids) == 0 {
				// Keep the existing session ID alphabet used by Socket owner checks.
				sid := stableID("pk-", e.User, e.Pack, decision.Tag)
				title := rule.Title
				for key, value := range decision.Vars {
					title = strings.ReplaceAll(title, "{"+key+"}", fmt.Sprint(value))
				}
				if strings.TrimSpace(title) == "" {
					title = decision.Tag
				}
				_, err = q.ExecContext(ctx, s.Bind(`INSERT INTO pack_route(user_id,pack,tag,session_id,title,ready) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,pack,tag,session_id) DO NOTHING`), e.User, e.Pack, decision.Tag, sid, title, false)
				if err != nil {
					return err
				}
				ids = []string{sid}
			}
			message := decision.Message
			if strings.TrimSpace(message) == "" {
				message = string(e.Payload)
			}
			added := 0
			for _, sid := range ids {
				source, _ := json.Marshal(Source{Pack: e.Pack, Version: e.Version, Title: p.Manifest.Title, EventID: e.ID, Tag: decision.Tag})
				result, err := q.ExecContext(ctx, s.Bind(`INSERT INTO pack_delivery(event_id,session_id,request_id,message,status,source) VALUES(?,?,?,?,'pending',?) ON CONFLICT(event_id,session_id) DO NOTHING`), e.ID, sid, stableID("pe_", e.ID, sid), message, string(source))
				if err != nil {
					return err
				}
				n, _ := result.RowsAffected()
				added += int(n)
			}
			if added == 0 {
				continue
			}
			deliveries += added
			_, err = q.ExecContext(ctx, s.Bind(`INSERT INTO pack_daily_limit(user_id,pack,day,wakeups) VALUES(?,?,?,?) ON CONFLICT(user_id,pack,day) DO UPDATE SET wakeups=pack_daily_limit.wakeups+excluded.wakeups`), e.User, e.Pack, day, added)
			if err != nil {
				return err
			}
			marksJSON, _ := json.Marshal(marks)
			_, err = q.ExecContext(ctx, s.Bind(`INSERT INTO pack_tag_limit(user_id,pack,tag,turns,user_marks) VALUES(?,?,?,?,?) ON CONFLICT(user_id,pack,tag) DO UPDATE SET turns=excluded.turns,user_marks=excluded.user_marks`), e.User, e.Pack, decision.Tag, count+1, string(marksJSON))
			if err != nil {
				return err
			}
		}
		if deliveries == 0 {
			return s.finish(ctx, q, e, "skipped", reason)
		}
		return s.finish(ctx, q, e, "pending", "")
	})
}

func (s Store) routes(ctx context.Context, q packstate.SQL, user, name, tag string) ([]string, error) {
	// A user can delete a conversation while retaining the pack. A dead ready
	// route must not strand future events in a queue for a missing session.
	_, err := q.ExecContext(ctx, s.Bind(`DELETE FROM pack_route WHERE user_id=? AND pack=? AND tag=? AND ready=? AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id=pack_route.session_id AND sessions.user_id=pack_route.user_id)`), user, name, tag, true)
	if err != nil {
		return nil, err
	}
	rows, err := q.QueryContext(ctx, s.Bind(`SELECT session_id FROM pack_route WHERE user_id=? AND pack=? AND tag=? ORDER BY session_id`), user, name, tag)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var sid string
		if err = rows.Scan(&sid); err != nil {
			return nil, err
		}
		out = append(out, sid)
	}
	return out, rows.Err()
}
func (s Store) consecutive(ctx context.Context, q packstate.SQL, e Event, tag string, ids []string, history func(context.Context, string) (sessions.History, error)) (int, map[string]string, error) {
	var count int
	var raw string
	marks := map[string]string{}
	err := q.QueryRowContext(ctx, s.Bind(`SELECT turns,user_marks FROM pack_tag_limit WHERE user_id=? AND pack=? AND tag=?`), e.User, e.Pack, tag).Scan(&count, &raw)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, nil, err
	}
	if raw != "" {
		if err = json.Unmarshal([]byte(raw), &marks); err != nil {
			return 0, nil, err
		}
	}
	if history == nil {
		return count, marks, nil
	}
	for _, sid := range ids {
		// Uncreated reserved routes have no history yet.
		var ready bool
		if err = q.QueryRowContext(ctx, s.Bind(`SELECT ready FROM pack_route WHERE user_id=? AND pack=? AND tag=? AND session_id=?`), e.User, e.Pack, tag, sid).Scan(&ready); err != nil {
			return 0, nil, err
		}
		if !ready {
			continue
		}
		h, err := history(ctx, sid)
		if err != nil {
			return 0, nil, err
		}
		type inputOrigin struct {
			Reason  string `json:"start_reason"`
			Request string `json:"client_request_id"`
		}
		reasons := map[string]inputOrigin{}
		for _, entry := range h.Entries {
			if entry.Kind != "run_start" {
				continue
			}
			var id string
			var spec inputOrigin
			_ = json.Unmarshal(entry.Extra["run_id"], &id)
			_ = json.Unmarshal(entry.Extra["run_spec"], &spec)
			reasons[id] = spec
		}
		last := ""
		for _, entry := range h.Entries {
			if entry.Kind != "message" || entry.LoopName != "root" {
				continue
			}
			var m map[string]any
			if json.Unmarshal(entry.Message, &m) != nil {
				continue
			}
			var runID string
			_ = json.Unmarshal(entry.Extra["input_run_id"], &runID)
			var request string
			_ = json.Unmarshal(entry.Extra["client_request_id"], &request)
			if origin := reasons[runID]; origin.Reason != "" && origin.Reason != "user" && origin.Request != "" && origin.Request == request {
				continue
			}
			if m["role"] == "user" && m["_pack_event"] == nil && (m["_start_reason"] == nil || m["_start_reason"] == "user") {
				last = entry.ID
			}
		}
		if last != "" && last != marks[sid] {
			count = 0
			marks[sid] = last
		}
	}
	return count, marks, nil
}

func (s Store) Deliveries(ctx context.Context, e Event) ([]Delivery, error) {
	rows, err := s.DB.QueryContext(ctx, s.Bind(`SELECT session_id,request_id,message,status,source FROM pack_delivery WHERE event_id=? ORDER BY session_id`), e.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Delivery{}
	for rows.Next() {
		var d Delivery
		var raw string
		if err = rows.Scan(&d.Session, &d.Request, &d.Message, &d.Status, &raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &d.Source); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// SessionByTag only exposes ready routes owned by the current user and pack.
func (s Store) SessionByTag(ctx context.Context, user, name, tag string) (string, error) {
	if _, err := s.enabled(ctx, s.DB, user, name); err != nil {
		return "", err
	}
	var sid string
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT r.session_id FROM pack_route r JOIN sessions s ON s.id=r.session_id AND s.user_id=r.user_id WHERE r.user_id=? AND r.pack=? AND r.tag=? AND r.ready=? ORDER BY r.session_id LIMIT 1`), user, name, tag, true).Scan(&sid)
	return sid, err
}

// BindRoute checks session ownership before adding a route. The ownership check is mandatory
// even for platform callers; a route can never grant access to another user.
func (s Store) BindRoute(ctx context.Context, user, name, tag, sid string) error {
	return s.Write(ctx, user, name, func(q packstate.SQL) error {
		if _, err := s.enabled(ctx, q, user, name); err != nil {
			return err
		}
		var owner string
		if err := q.QueryRowContext(ctx, s.Bind(`SELECT user_id FROM sessions WHERE id=?`), sid).Scan(&owner); err != nil {
			return err
		}
		if owner != user {
			return errors.New("对话不属于当前用户")
		}
		_, err := q.ExecContext(ctx, s.Bind(`INSERT INTO pack_route(user_id,pack,tag,session_id,title,ready) VALUES(?,?,?,?,'',?) ON CONFLICT(user_id,pack,tag,session_id) DO NOTHING`), user, name, tag, sid, true)
		return err
	})
}

// SourceForRequest derives provenance from platform-owned delivery rows, not
// client-supplied queue options. Disabled packs cannot start new queued runs.
func (s Store) SourceForRequest(ctx context.Context, user, sid, request string) (*Source, error) {
	var raw string
	var name, eventVersion, deliveryStatus, eventStatus string
	err := s.DB.QueryRowContext(ctx, s.Bind(`SELECT d.source,e.pack,e.version,d.status,e.status FROM pack_delivery d JOIN pack_event e ON e.id=d.event_id WHERE e.user_id=? AND d.session_id=? AND d.request_id=?`), user, sid, request).Scan(&raw, &name, &eventVersion, &deliveryStatus, &eventStatus)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p, err := s.enabled(ctx, s.DB, user, name)
	if err != nil {
		return nil, err
	}
	if p.Manifest.Version != eventVersion || deliveryStatus == "skipped" || eventStatus == "skipped" {
		return nil, ErrUnavailable
	}
	var source Source
	err = json.Unmarshal([]byte(raw), &source)
	return &source, err
}

// Deliver reuses the existing queue's durable request identity. A crash between
// Enqueue and recording its receipt is safe: the next scan enqueues the same ID.
func (s Store) Deliver(ctx context.Context, e Event, queue chatqueue.Store, create func(context.Context, string, string, string) error, notify func(context.Context, string) error, history func(context.Context, string) (sessions.History, error)) error {
	ds, err := s.Deliveries(ctx, e)
	if err != nil {
		return err
	}
	complete := true
	consumed := 0
	for _, d := range ds {
		if d.Status == "consumed" {
			consumed++
			continue
		}
		if d.Status == "skipped" {
			continue
		}
		receipt, err := queue.Prepared(ctx, d.Session, d.Request)
		if err != nil {
			return err
		}
		_, lookupErr := s.SourceForRequest(ctx, e.User, d.Session, d.Request)
		started := receipt.QueueStatus == chatqueue.Consumed
		// History is needed only when a package change might revoke a claimed
		// input before queue settlement has caught up with its durable start.
		if !started && errors.Is(lookupErr, ErrUnavailable) && history != nil && receipt.QueueStatus == chatqueue.Claimed {
			h, readErr := history(ctx, d.Session)
			if readErr != nil {
				return readErr
			}
			started = StartedRequest(h, e.User, d.Session, d.Request)
		}
		if started {
			if _, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_delivery SET status='consumed' WHERE event_id=? AND session_id=?`), e.ID, d.Session); err != nil {
				return err
			}
			consumed++
			continue
		}
		if errors.Is(lookupErr, ErrUnavailable) {
			if receipt.QueueStatus == chatqueue.Pending {
				if _, err = queue.Cancel(ctx, d.Session, receipt.ItemID, nil); err != nil {
					return err
				}
				if notify != nil {
					if err = notify(ctx, d.Session); err != nil {
						return err
					}
				}
			}
			_, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_delivery SET status='skipped' WHERE event_id=? AND session_id=?`), e.ID, d.Session)
			if err != nil {
				return err
			}
			continue
		} else if lookupErr != nil {
			return lookupErr
		}
		var ready bool
		var title string
		err = s.DB.QueryRowContext(ctx, s.Bind(`SELECT ready,title FROM pack_route WHERE user_id=? AND pack=? AND tag=? AND session_id=?`), e.User, e.Pack, d.Source.Tag, d.Session).Scan(&ready, &title)
		if err != nil {
			return err
		}
		if !ready {
			if err = create(ctx, e.User, d.Session, title); err != nil {
				return err
			}
			_, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_route SET ready=? WHERE user_id=? AND pack=? AND tag=? AND session_id=?`), true, e.User, e.Pack, d.Source.Tag, d.Session)
			if err != nil {
				return err
			}
		}
		if receipt.Status == "not_found" {
			if _, err = queue.Enqueue(ctx, d.Session, d.Message, &d.Request, json.RawMessage(`{"queue_when_running":true,"next_turn_only":true}`)); err != nil {
				return err
			}
			receipt, err = queue.Prepared(ctx, d.Session, d.Request)
			if err != nil {
				return err
			}
		}
		status := "queued"
		if receipt.QueueStatus == chatqueue.Consumed {
			status = "consumed"
			consumed++
		} else if receipt.QueueStatus == chatqueue.Cancelled {
			status = "skipped"
		} else {
			complete = false
		}
		if d.Status != status {
			_, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_delivery SET status=? WHERE event_id=? AND session_id=?`), status, e.ID, d.Session)
			if err != nil {
				return err
			}
		}
		if notify != nil && d.Status == "pending" {
			if err = notify(ctx, d.Session); err != nil {
				return err
			}
		}
	}
	if complete {
		status, reason := "delivered", ""
		if consumed == 0 {
			status, reason = "skipped", "风格已停用或消息已取消"
			if _, lookupErr := s.enabled(ctx, s.DB, e.User, e.Pack); errors.Is(lookupErr, packstate.ErrStyleInactive) {
				reason = "风格未启用"
			}
		}
		_, err = s.DB.ExecContext(ctx, s.Bind(`UPDATE pack_event SET status=?,reason=? WHERE id=? AND status='pending'`), status, reason, e.ID)
	}
	return err
}

// StartedRequest recognizes a persisted start by its original recovery identity.
// Pack enable/version changes only revoke inputs which have not reached this boundary.
func StartedRequest(h sessions.History, user, sid, request string) bool {
	for _, entry := range h.Entries {
		if entry.Kind != "run_start" {
			continue
		}
		var run runner.RunRequest
		var id string
		if json.Unmarshal(entry.Extra["recovery_request"], &run) != nil {
			continue
		}
		_ = json.Unmarshal(entry.Extra["run_id"], &id)
		if id != "" && run.RunID == id && run.UserID == user && run.SessionID == sid && run.Input != nil && run.Input.StartReason == "pack-event" && run.Input.ClientRequestID == request {
			return true
		}
	}
	return false
}

// admit is shared by authenticated pages and hook keys under the same pack lock.
func (s Store) admit(ctx context.Context, q packstate.SQL, user, name, key, kind string, payload json.RawMessage) (Event, error) {
	p, err := s.enabled(ctx, q, user, name)
	inactive := errors.Is(err, packstate.ErrStyleInactive)
	if err != nil && !inactive {
		return Event{}, err
	}
	status, reason := "pending", ""
	if inactive {
		status, reason = "skipped", "风格未启用"
	}
	id := uuid.NewString()
	_, err = q.ExecContext(ctx, s.Bind(`INSERT INTO pack_event(id,user_id,pack,version,dedupe_key,type,payload,status,reason,planned,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,pack,dedupe_key) DO NOTHING`), id, user, name, p.Manifest.Version, key, kind, string(payload), status, reason, inactive, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return Event{}, err
	}
	event, err := scanEvent(q.QueryRowContext(ctx, s.Bind(`SELECT `+eventColumns+` FROM pack_event WHERE user_id=? AND pack=? AND dedupe_key=?`), user, name, key))
	return event, err
}

func validateEvent(key, kind string, payload json.RawMessage) error {
	if strings.TrimSpace(key) == "" || len(key) > 128 || strings.TrimSpace(kind) == "" || len(kind) > 128 || len(payload) > 256<<10 || !json.Valid(payload) {
		return errors.New("事件标识、类型或内容无效")
	}
	return nil
}
