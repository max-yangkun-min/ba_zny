package runner

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

const (
	// defaultPendingRuns is the queue the sandbox runner consumes. A lite
	// runner uses its own stream so the two processes never see each other's
	// work: their dependencies differ completely, and a task taken by the
	// wrong process fails only after it has been claimed.
	defaultPendingRuns = "runs:pending"
	runnerGroup        = "runners"
	maxPendingRuns     = 10000
	maxSessionCommands = 1000
	maxSessionEvents   = 2000
	leaseTTL           = 30 * time.Second
)

var ErrQueueFull = errors.New("runner queue is full")
var ErrLeaseHeld = errors.New("session lease belongs to another runner")
var ErrUserLimit = errors.New("user has reached the concurrent session limit")

type Redis struct {
	Client       redis.UniversalClient
	TouchSession func(context.Context, string) error
	// PendingRuns is the run stream this queue reads. Empty means the sandbox
	// stream, so an unconfigured runner keeps its existing behaviour.
	PendingRuns string
}

// pendingRuns resolves the stream name for this queue.
func (r Redis) pendingRuns() string {
	if r.PendingRuns != "" {
		return r.PendingRuns
	}
	return defaultPendingRuns
}

// NewRedisClient applies the bounded connection behavior required by the
// runner's log-first, best-effort event publication.
func NewRedisClient(options redis.Options) Redis {
	options.ContextTimeoutEnabled = true
	options.DialerRetries = 1
	options.DialerRetryTimeout = 50 * time.Millisecond
	return Redis{Client: redis.NewClient(&options)}
}

type RunRequest struct {
	// ModelRecoveryFrom is set by chat:model, never by user input.
	ModelRecoveryFrom string `json:"model_recovery_from,omitempty"`
	// Internal policy marker; persisted with the existing recovery request.
	EconomicalCompaction bool `json:"economical_compaction,omitempty"`
	// OriginSocketID is minted by the gateway, never taken from chat payloads.
	OriginSocketID          string  `json:"origin_socket_id,omitempty"`
	ExpectedAdmissionLogSeq *uint64 `json:"expected_admission_log_seq,omitempty"`
	SessionID               string  `json:"session_id"`
	RunID                   string  `json:"run_id"`
	UserID                  string  `json:"user_id"`
	Kind                    string  `json:"kind"`
	NotificationID          string  `json:"notification_id,omitempty"`
	// Input carries only serializable, credential-free ChatRequest fields.
	// The server verifies session ownership before resolving the rest.
	Input *ChatInput `json:"input,omitempty"`
	// HandoffLogSeq is the log_seq of the step_end a resume continues from.
	HandoffLogSeq uint64 `json:"handoff_log_seq,omitempty"`
	// RuntimeEnv is the authenticated runtime_env + registry_token envelope, never plaintext.
	RuntimeEnv string `json:"runtime_env,omitempty"`
}

// EconomicalCompactionRequest uses the ordinary maintenance queue and admission
// boundary. The source identity makes notification retries idempotent.
func EconomicalCompactionRequest(sid, user, source string, sequence uint64) RunRequest {
	digest := sha256.Sum256([]byte(sid + "\x00" + source))
	return RunRequest{SessionID: sid, UserID: user, RunID: "run_economical_" + hex.EncodeToString(digest[:12]), Kind: "start", EconomicalCompaction: true, ExpectedAdmissionLogSeq: &sequence,
		Input: &ChatInput{StartReason: "manual-compaction"}}
}

type ChatInput struct {
	ApprovePlan              *plan.Approval `json:"approve_plan,omitempty"`
	supplied                 map[string]json.RawMessage
	Message                  json.RawMessage `json:"message,omitempty"`
	DisplayMessage           json.RawMessage `json:"display_message,omitempty"`
	ClientRequestID          string          `json:"client_request_id,omitempty"`
	CommandID                string          `json:"command_id,omitempty"`
	InputKind                string          `json:"input_kind,omitempty"`
	ReceivedAt               string          `json:"received_at,omitempty"`
	TimeZone                 string          `json:"time_zone,omitempty"`
	ModelOverride            string          `json:"model_override,omitempty"`
	ModeOverride             string          `json:"mode_override,omitempty"`
	WhatIf                   json.RawMessage `json:"whatif,omitempty"`
	ThinkingOverride         *bool           `json:"thinking_override,omitempty"`
	ReasoningLevelOverride   string          `json:"reasoning_level_override,omitempty"`
	BranchTip                string          `json:"branch_tip,omitempty"`
	Headless                 *bool           `json:"headless,omitempty"`
	OutputSchema             json.RawMessage `json:"output_schema,omitempty"`
	CompactionRatio          *float64        `json:"compaction_ratio,omitempty"`
	StartReason              string          `json:"start_reason,omitempty"`
	RecordWorkspaceSnapshots bool            `json:"record_workspace_snapshots,omitempty"`
	AppRuntimeNote           string          `json:"app_runtime_note,omitempty"`
	ContextSources           json.RawMessage `json:"context_sources,omitempty"`
	ContextAttachments       json.RawMessage `json:"context_attachments,omitempty"`
	Refs                     json.RawMessage `json:"refs,omitempty"`
	PluginContext            json.RawMessage `json:"plugin_context,omitempty"`
	TopicAssetRefs           json.RawMessage `json:"topic_asset_refs,omitempty"`
	TopicAssetNote           json.RawMessage `json:"topic_asset_note,omitempty"`
	RoomNote                 string          `json:"room_note,omitempty"`
	PackEvent                json.RawMessage `json:"pack_event,omitempty"`

	InputSource *sessions.InputSource `json:"input_source,omitempty"`
}

// Preserve explicit empty/null overrides when the runner forwards input to
// Python. omitempty alone would turn a cleared value into an inherited value.
func (input *ChatInput) UnmarshalJSON(raw []byte) error {
	type plain ChatInput
	var value plain
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	if value.ModeOverride != "" && value.ModeOverride != "planning" && value.ModeOverride != "executing" {
		return errors.New("invalid mode_override")
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	var original, forwarded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &original); err != nil {
		return err
	}
	if err := json.Unmarshal(encoded, &forwarded); err != nil {
		return err
	}
	fields := reflect.TypeOf(value)
	for i := 0; i < fields.NumField(); i++ {
		name := strings.Split(fields.Field(i).Tag.Get("json"), ",")[0]
		supplied, exists := original[name]
		if _, present := forwarded[name]; name != "" && exists && !present {
			if value.supplied == nil {
				value.supplied = make(map[string]json.RawMessage)
			}
			value.supplied[name] = supplied
		}
	}
	*input = ChatInput(value)
	return nil
}
func (input ChatInput) MarshalJSON() ([]byte, error) {
	if input.ModeOverride != "" && input.ModeOverride != "planning" && input.ModeOverride != "executing" {
		return nil, errors.New("invalid mode_override")
	}
	type plain ChatInput
	raw, err := json.Marshal(plain(input))
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	for name, value := range input.supplied {
		if _, present := fields[name]; !present {
			fields[name] = value
		}
	}
	return json.Marshal(fields)
}

type Command struct {
	ID      string          `json:"id"`
	Kind    string          `json:"kind"`
	Payload json.RawMessage `json:"payload,omitempty"`
}
type PendingRun struct {
	ID        string
	Request   RunRequest
	Reclaimed bool
}
type PendingCommand struct {
	ID      string
	Command Command
}

var addBounded = redis.NewScript(`
if redis.call('XLEN',KEYS[1]) >= tonumber(ARGV[1]) then return redis.error_reply('runner queue full') end
return redis.call('XADD',KEYS[1],'*','payload',ARGV[2])`)

func boundedAdd(ctx context.Context, c redis.UniversalClient, key string, limit int, value any) (string, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return "", err
	}
	id, err := addBounded.Run(ctx, c, []string{key}, limit, string(data)).Text()
	if err != nil && strings.Contains(err.Error(), "runner queue full") {
		return "", ErrQueueFull
	}
	return id, err
}
func commandKey(sid string) string  { return "sess:{" + sid + "}:cmd" }
func eventKey(sid string) string    { return "sess:{" + sid + "}:evt" }
func leaseKey(sid string) string    { return "sess:{" + sid + "}:lease" }
func runnerKey(id string) string    { return "runner:{" + id + "}" }
func userLeaseKey(id string) string { return "user:{" + id + "}:leases" }

func (r Redis) Init(ctx context.Context) error {
	err := r.Client.XGroupCreateMkStream(ctx, r.pendingRuns(), runnerGroup, "0").Err()
	if err != nil && !strings.Contains(err.Error(), "BUSYGROUP") {
		return err
	}
	return nil
}
func (r Redis) SubmitRun(ctx context.Context, req RunRequest) (string, error) {
	if req.SessionID == "" || req.RunID == "" || req.UserID == "" || (req.Kind != "start" && req.Kind != "resume" && req.Kind != "recover") {
		return "", errors.New("run identifiers and start or resume kind are required")
	}
	return boundedAdd(ctx, r.Client, r.pendingRuns(), maxPendingRuns, req)
}

// AddRunTo appends an already encoded run to a named stream.
//
// The gateway uses it for the lite queue: that path builds its payload where the
// session row is written, and re-decoding it into RunRequest only to encode it
// again would add a place for the two shapes to drift.
func (r Redis) AddRunTo(ctx context.Context, stream, payload string) error {
	if r.Client == nil {
		// A deployment without a queue must fail the request. Letting the client
		// nil-panic would turn a missing configuration into a 500 with a stack
		// trace instead of an unavailable answer.
		return errors.New("run queue is not configured")
	}
	if strings.TrimSpace(stream) == "" || strings.TrimSpace(payload) == "" {
		return errors.New("stream and payload are required")
	}
	// The payload is appended as-is. boundedAdd marshals its value, so passing the
	// encoded string would store a JSON string literal instead of the object, and
	// every consumer would fail to decode it.
	_, err := addBounded.Run(ctx, r.Client, []string{stream}, maxPendingRuns, payload).Text()
	if err != nil && strings.Contains(err.Error(), "runner queue full") {
		return ErrQueueFull
	}
	return err
}
func decodeRuns(streams []redis.XStream, reclaimed bool) ([]PendingRun, error) {
	out := []PendingRun{}
	for _, stream := range streams {
		for _, msg := range stream.Messages {
			raw, ok := msg.Values["payload"].(string)
			if !ok {
				return nil, fmt.Errorf("run %s has no payload", msg.ID)
			}
			var req RunRequest
			if err := json.Unmarshal([]byte(raw), &req); err != nil {
				return nil, err
			}
			out = append(out, PendingRun{ID: msg.ID, Request: req, Reclaimed: reclaimed})
		}
	}
	return out, nil
}
func (r Redis) ClaimNew(ctx context.Context, runnerID string, count int) ([]PendingRun, error) {
	streams, err := r.Client.XReadGroup(ctx, &redis.XReadGroupArgs{Group: runnerGroup, Consumer: runnerID, Streams: []string{r.pendingRuns(), ">"}, Count: int64(count), Block: time.Second}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return decodeRuns(streams, false)
}

// ClaimStale takes over runs only from claimants that left the runner registry.
// Idle time alone is not proof of failure: a live runner may be waiting for the
// old owner's file lock during a planned handoff.
func (r Redis) ClaimStale(ctx context.Context, runnerID string, minIdle time.Duration, count int) ([]PendingRun, error) {
	var ids []string
	for start := "-"; len(ids) < count; {
		pending, err := r.Client.XPendingExt(ctx, &redis.XPendingExtArgs{Stream: r.pendingRuns(), Group: runnerGroup, Idle: minIdle, Start: start, End: "+", Count: int64(count)}).Result()
		if err != nil {
			return nil, err
		}
		for _, p := range pending {
			if p.Consumer == runnerID || len(ids) == count {
				continue
			}
			alive, err := r.RunnerAlive(ctx, p.Consumer)
			if err != nil {
				return nil, err
			}
			if !alive {
				ids = append(ids, p.ID)
			}
		}
		if len(pending) < count {
			break
		}
		start = nextStreamID(pending[len(pending)-1].ID)
	}
	if len(ids) == 0 {
		return nil, nil
	}
	msgs, err := r.Client.XClaim(ctx, &redis.XClaimArgs{Stream: r.pendingRuns(), Group: runnerGroup, Consumer: runnerID, MinIdle: minIdle, Messages: ids}).Result()
	if err != nil {
		return nil, err
	}
	return decodeRuns([]redis.XStream{{Messages: msgs}}, true)
}

const pendingForConsumer = `
local pending=redis.call('XPENDING',KEYS[1],ARGV[1],ARGV[2],ARGV[2],1)
if #pending==0 or pending[1][2]~=ARGV[3] then return 0 end
`

var returnRunIfPending = redis.NewScript(pendingForConsumer + `
redis.call('XADD',KEYS[1],'*','payload',ARGV[4])
redis.call('XACK',KEYS[1],ARGV[1],ARGV[2])
redis.call('XDEL',KEYS[1],ARGV[2])
return 1`)

var ackPendingForConsumer = redis.NewScript(pendingForConsumer + `
redis.call('XACK',KEYS[1],ARGV[1],ARGV[2])
redis.call('XDEL',KEYS[1],ARGV[2])
return 1`)

func (r Redis) ReturnRun(ctx context.Context, claim PendingRun, runnerID string) error {
	data, err := json.Marshal(claim.Request)
	if err != nil {
		return err
	}
	return returnRunIfPending.Run(ctx, r.Client, []string{r.pendingRuns()}, runnerGroup, claim.ID, runnerID, string(data)).Err()
}

var ackRun = redis.NewScript(`
local n=redis.call('XACK',KEYS[1],ARGV[1],ARGV[2])
if n>0 then redis.call('XDEL',KEYS[1],ARGV[2]) end
return n`)

func (r Redis) AckRun(ctx context.Context, id string) error {
	return ackRun.Run(ctx, r.Client, []string{r.pendingRuns()}, runnerGroup, id).Err()
}
func (r Redis) SendCommand(ctx context.Context, sid string, cmd Command) (string, error) {
	if cmd.ID == "" || cmd.Kind == "" {
		return "", errors.New("command id and kind are required")
	}
	return boundedAdd(ctx, r.Client, commandKey(sid), maxSessionCommands, cmd)
}
func (r Redis) readCommands(ctx context.Context, sid string) ([]PendingCommand, error) {
	return r.ReadCommandsAfter(ctx, sid, "0")
}

func (r Redis) ReadCommandsAfter(ctx context.Context, sid, after string) ([]PendingCommand, error) {
	streams, err := r.Client.XRead(ctx, &redis.XReadArgs{Streams: []string{commandKey(sid), after}, Count: 100, Block: -1}).Result()
	if errors.Is(err, redis.Nil) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := []PendingCommand{}
	for _, stream := range streams {
		for _, msg := range stream.Messages {
			raw, ok := msg.Values["payload"].(string)
			if !ok {
				return nil, fmt.Errorf("command %s has no payload", msg.ID)
			}
			var cmd Command
			if err = json.Unmarshal([]byte(raw), &cmd); err != nil {
				return nil, err
			}
			out = append(out, PendingCommand{msg.ID, cmd})
		}
	}
	return out, nil
}

// AckCommand is called only after the command was applied or logged. Replayed
// command IDs are checked against the durable log by the run owner.
func (r Redis) AckCommand(ctx context.Context, sid, id string) error {
	return r.Client.XDel(ctx, commandKey(sid), id).Err()
}

type Event struct {
	SessionID  string          `json:"session_id"`
	ProducedAt string          `json:"produced_at,omitempty"`
	LogSeq     uint64          `json:"log_seq,omitempty"`
	Kind       string          `json:"kind"`
	StepLogSeq uint64          `json:"step_log_seq,omitempty"`
	DeltaSeq   uint64          `json:"delta_seq,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
}

func (r Redis) Publish(ctx context.Context, e Event) error {
	if e.ProducedAt == "" {
		e.ProducedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	started := time.Now()
	status := "error"
	defer func() { observability.RedisPublish(status, time.Since(started)) }()
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err = r.Client.XAdd(ctx, &redis.XAddArgs{Stream: eventKey(e.SessionID), MaxLen: maxSessionEvents, Approx: true, Values: map[string]any{"payload": string(data)}}).Err(); err != nil {
		return err
	}
	if err := r.Client.Publish(ctx, "runner:events", e.SessionID).Err(); err != nil {
		return err
	}
	status = "ok"
	return nil
}

// PublishDelta uses a separate cursor beneath the owning step. It does not
// use log_seq and can be discarded when the stream is trimmed.
func (r Redis) PublishDelta(ctx context.Context, sid, kind string, stepLogSeq, deltaSeq uint64, payload json.RawMessage) error {
	if stepLogSeq == 0 || deltaSeq == 0 {
		return errors.New("step and delta sequence are required")
	}
	return r.Publish(ctx, Event{SessionID: sid, Kind: kind, StepLogSeq: stepLogSeq, DeltaSeq: deltaSeq, Payload: payload})
}
func (r Redis) Publisher(sid string) sessions.Publisher {
	return func(ctx context.Context, e sessions.Entry) error {
		data, err := json.Marshal(e)
		if err != nil {
			return err
		}
		publishCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		defer cancel()
		return r.Publish(publishCtx, Event{SessionID: sid, LogSeq: e.LogSeq, Kind: e.Kind, Payload: data})
	}
}

func (r Redis) BatchPublisher(sid string) sessions.BatchPublisher {
	return func(ctx context.Context, entries []sessions.Entry) error {
		started := time.Now()
		status := "error"
		defer func() { observability.RedisPublish(status, time.Since(started)) }()
		ctx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		defer cancel()
		pipe := r.Client.Pipeline()
		for _, entry := range entries {
			raw, err := json.Marshal(entry)
			if err != nil {
				return err
			}
			data, err := json.Marshal(Event{SessionID: sid, LogSeq: entry.LogSeq, Kind: entry.Kind, Payload: raw, ProducedAt: time.Now().UTC().Format(time.RFC3339Nano)})
			if err != nil {
				return err
			}
			pipe.XAdd(ctx, &redis.XAddArgs{Stream: eventKey(sid), MaxLen: maxSessionEvents, Approx: true, Values: map[string]any{"payload": string(data)}})
		}
		pipe.Publish(ctx, "runner:events", sid)
		_, err := pipe.Exec(ctx)
		if err == nil {
			status = "ok"
		}
		return err
	}
}

var acquireLease = redis.NewScript(`
local holder=redis.call('GET',KEYS[1])
if holder and holder~=ARGV[1] then return 0 end
local now=tonumber(ARGV[2]); local expiry=now+tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now)
if not holder and not redis.call('ZSCORE',KEYS[2],ARGV[5]) and redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[4]) then return -1 end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[3])
redis.call('ZADD',KEYS[2],expiry,ARGV[5])
return 1`)
var releaseLease = redis.NewScript(`
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
redis.call('DEL',KEYS[1]); redis.call('ZREM',KEYS[2],ARGV[2]); return 1`)

var ErrLeaseLost = errors.New("session lease lost")

var renewLease = redis.NewScript(`
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
redis.call('PEXPIRE',KEYS[1],ARGV[2])
redis.call('ZADD',KEYS[2],ARGV[3],ARGV[4])
return 1`)

var ackIfOwner = redis.NewScript(`
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
local n=redis.call('XACK',KEYS[2],ARGV[2],ARGV[3])
if n>0 then redis.call('XDEL',KEYS[2],ARGV[3]) end
return 1`)

type Lease struct {
	Redis     Redis
	SessionID string
	RunnerID  string
	UserID    string
	token     string
}

func (l Lease) value() string { return l.RunnerID + "|" + l.UserID + "|" + l.token }
func (l *Lease) Acquire(ctx context.Context, limit int) error {
	if limit < 1 {
		return ErrUserLimit
	}
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return err
	}
	candidate := *l
	candidate.token = hex.EncodeToString(raw[:])
	n, err := acquireLease.Run(ctx, l.Redis.Client, []string{leaseKey(l.SessionID), userLeaseKey(l.UserID)}, candidate.value(), time.Now().UnixMilli(), leaseTTL.Milliseconds(), limit, l.SessionID).Int()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrLeaseHeld
	}
	if n < 0 {
		return ErrUserLimit
	}
	l.token = candidate.token
	return nil
}
func (l Lease) renew(ctx context.Context) error {
	callCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	n, err := renewLease.Run(callCtx, l.Redis.Client, []string{leaseKey(l.SessionID), userLeaseKey(l.UserID)},
		l.value(), leaseTTL.Milliseconds(), time.Now().Add(leaseTTL).UnixMilli(), l.SessionID).Int()
	if err == nil && n == 0 {
		return ErrLeaseLost
	}
	return err
}

func (l Lease) ack(ctx context.Context, id string) error {
	if id == "" {
		return nil
	}
	n, err := ackIfOwner.Run(ctx, l.Redis.Client, []string{leaseKey(l.SessionID), l.Redis.pendingRuns()}, l.value(), runnerGroup, id).Int()
	if err == nil && n == 0 {
		return ErrLeaseLost
	}
	return err
}

func (l Lease) keep(parent context.Context, acquired time.Time) (context.Context, context.CancelCauseFunc, func()) {
	owner, cancel := context.WithCancelCause(parent)
	lifetime, stop := context.WithCancel(context.WithoutCancel(parent))
	done := make(chan struct{})
	go func() {
		defer close(done)
		expires, delay := acquired.Add(leaseTTL), leaseTTL/3
		for {
			select {
			case <-lifetime.Done():
				return
			case <-time.After(min(delay, max(0, time.Until(expires)))):
			}
			now := time.Now()
			if !now.Before(expires) {
				cancel(ErrLeaseLost)
				return
			}
			attempt, stopAttempt := context.WithDeadline(lifetime, expires)
			err := l.renew(attempt)
			stopAttempt()
			if errors.Is(err, ErrLeaseLost) {
				cancel(ErrLeaseLost)
				return
			}
			if err != nil {
				if delay != time.Second {
					slog.Warn("runner lease renewal failed", "session_id", l.SessionID)
				}
				delay = time.Second
				continue
			}
			expires, delay = now.Add(leaseTTL), leaseTTL/3
			heartbeat, stopHeartbeat := context.WithTimeout(lifetime, 250*time.Millisecond)
			_ = l.Redis.Heartbeat(heartbeat, l.RunnerID)
			stopHeartbeat()
		}
	}()
	return owner, cancel, func() { stop(); <-done; cancel(nil) }
}

func (l Lease) Release(ctx context.Context) error {
	callCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	return releaseLease.Run(callCtx, l.Redis.Client, []string{leaseKey(l.SessionID), userLeaseKey(l.UserID)}, l.value(), l.SessionID).Err()
}
func (r Redis) Heartbeat(ctx context.Context, id string) error {
	return r.Client.Set(ctx, runnerKey(id), "1", leaseTTL).Err()
}
func (r Redis) RunnerAlive(ctx context.Context, id string) (bool, error) {
	n, err := r.Client.Exists(ctx, runnerKey(id)).Result()
	return n != 0, err
}
func (r Redis) LeaseOwner(ctx context.Context, sid string) (string, error) {
	value, err := r.leaseValue(ctx, sid)
	if err != nil || value == "" {
		return value, err
	}
	return leaseOwnerPair(value), nil
}

func (r Redis) leaseValue(ctx context.Context, sid string) (string, error) {
	value, err := r.Client.Get(ctx, leaseKey(sid)).Result()
	if errors.Is(err, redis.Nil) {
		return "", nil
	}
	return value, err
}

func leaseOwnerPair(value string) string {
	runnerID, rest, ok := strings.Cut(value, "|")
	if !ok {
		return value
	}
	userID, _, hasToken := strings.Cut(rest, "|")
	if hasToken {
		return runnerID + "|" + userID
	}
	return value
}

// ActiveSessions observes the current owner and its heartbeat without renewing either.
func (r Redis) ActiveSessions(ctx context.Context, ids []string) (map[string]bool, error) {
	active := map[string]bool{}
	if len(ids) == 0 {
		return active, nil
	}
	keys := make([]string, len(ids))
	for i, id := range ids {
		keys[i] = leaseKey(id)
	}
	values, err := r.Client.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	owners := map[string][]string{}
	for i, value := range values {
		raw, ok := value.(string)
		if !ok {
			continue
		}
		owner, user, ok := strings.Cut(leaseOwnerPair(raw), "|")
		if ok && owner != "" && user != "" {
			owners[owner] = append(owners[owner], ids[i])
		}
	}
	keys = keys[:0]
	names := []string{}
	for name := range owners {
		names = append(names, name)
		keys = append(keys, runnerKey(name))
	}
	if len(keys) == 0 {
		return active, nil
	}
	beats, err := r.Client.MGet(ctx, keys...).Result()
	if err != nil {
		return nil, err
	}
	for i, beat := range beats {
		if beat != nil {
			for _, id := range owners[names[i]] {
				active[id] = true
			}
		}
	}
	return active, nil
}

// RunHandle holds the sidecar lock until Close. Redis outages do not prevent
// its writer from making progress; Renew can rebuild the lease later.
type RunHandle struct {
	// PrepareInput resolves uploaded image markers through the current execution CWD.
	PrepareInput         func(context.Context, any) (any, error)
	InputContext         func(context.Context, json.RawMessage) ([]serverapi.Atom, error)
	Recovering           bool
	ResumeFrom           *sessions.StepBoundary
	RunSpec              json.RawMessage
	writer               *sessions.Writer
	runStart             sessions.JournalCursor
	lease                Lease
	ownerCtx             context.Context
	cancelOwner          context.CancelCauseFunc
	stopLease            func()
	runID                string
	claimID              string
	economicalCompaction bool
	rewound              bool
	packEvent            json.RawMessage
	requestID            string
}

// Rewound reports whether a rewind moved the conversation during this run.
func (h *RunHandle) Rewound() bool { return h != nil && h.rewound }

func (h *RunHandle) Entries() ([]sessions.Entry, error) {
	if h == nil || h.writer == nil {
		return nil, errors.New("session is not owned")
	}
	return h.writer.Entries()
}

func (h *RunHandle) History() (sessions.History, error) {
	if h == nil || h.writer == nil {
		return sessions.History{}, errors.New("session is not owned")
	}
	return h.writer.History()
}

func (h *RunHandle) MetadataHistory() (sessions.History, error) {
	return h.writer.MetadataHistory()
}

func (h *RunHandle) MaterializeEntries(ctx context.Context, entries []sessions.Entry) error {
	return h.writer.MaterializeEntries(ctx, entries)
}

func (h *RunHandle) ReadModelWindow(ctx context.Context) ([]sessions.Entry, string, error) {
	if h == nil || h.writer == nil {
		return nil, "", errors.New("session is not owned")
	}
	return h.writer.ReadModelWindow(ctx)
}

func (h *RunHandle) prepareEntry(entry sessions.Entry) (sessions.Entry, error) {
	if (entry.Kind == "message" || entry.Kind == "tool_ui") && h.runID != "" {
		if entry.Extra == nil {
			entry.Extra = map[string]json.RawMessage{}
		}
		entry.Extra["input_run_id"], _ = json.Marshal(h.runID)
		if entry.Kind == "tool_ui" && h.requestID != "" && len(entry.Extra["input_request_id"]) == 0 {
			entry.Extra["input_request_id"], _ = json.Marshal(h.requestID)
		}
	}
	if entry.Kind == "message" && entry.LoopName == "root" && len(h.packEvent) > 0 {
		var request string
		_ = json.Unmarshal(entry.Extra["client_request_id"], &request)
		var message map[string]any
		if request == h.requestID && request != "" && json.Unmarshal(entry.Message, &message) == nil && message["role"] == "user" {
			message["_start_reason"], message["_pack_event"] = "pack-event", h.packEvent
			var err error
			entry.Message, err = json.Marshal(message)
			if err != nil {
				return sessions.Entry{}, err
			}
		}
	}
	return entry, nil
}
func (h *RunHandle) Append(ctx context.Context, entry sessions.Entry) (sessions.Entry, error) {
	entries, err := h.AppendBatch(ctx, []sessions.Entry{entry})
	if err != nil {
		return sessions.Entry{}, err
	}
	return entries[0], nil
}
func (h *RunHandle) AppendBatch(ctx context.Context, entries []sessions.Entry) ([]sessions.Entry, error) {
	if h == nil || h.writer == nil {
		return nil, errors.New("session is not owned")
	}
	if h.leaseLost() {
		return nil, ErrLeaseLost
	}
	normalized := make([]sessions.Entry, len(entries))
	for i, entry := range entries {
		var err error
		normalized[i], err = h.prepareEntry(entry)
		if err != nil {
			return nil, err
		}
	}
	return h.writer.AppendImagesBatch(ctx, normalized)
}

func (h *RunHandle) Context() context.Context { return h.ownerCtx }

func (h *RunHandle) leaseLost() bool {
	return h.ownerCtx != nil && errors.Is(context.Cause(h.ownerCtx), ErrLeaseLost)
}

func (h *RunHandle) Close(ctx context.Context) error {
	if h == nil {
		return nil
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var terminalErr error
	if h.leaseLost() {
		terminalErr = h.finishLeaseLost(cleanup, false)
	}
	var ackErr error
	if h.claimID != "" && !h.leaseLost() {
		_, ended, err := h.readRunState()
		ackErr = err
		if err == nil && ended {
			ackErr = h.lease.ack(cleanup, h.claimID)
			if errors.Is(ackErr, ErrLeaseLost) {
				ackErr = h.finishLeaseLost(cleanup, false)
			}
		}
	}
	if h.stopLease != nil {
		h.stopLease()
	}
	releaseErr := h.lease.Release(cleanup)
	return errors.Join(terminalErr, ackErr, releaseErr, h.writer.Close())
}
func HistoryRoot(workspace, sid string) (string, error) {
	if sid == "" || sid == "." || sid == ".." || filepath.Base(sid) != sid || strings.ContainsAny(sid, `/\`) {
		return "", sessions.ErrPathOutsideRoot
	}
	return filepath.Join(workspace, sid, ".blade", "history"), nil
}

// PruneDeadLease is used only while holding the session file lock. A live
// runner may be between releasing the file lock and deleting its lease.
func (r Redis) PruneDeadLease(ctx context.Context, sid string) error {
	value, err := r.leaseValue(ctx, sid)
	if err != nil || value == "" {
		return err
	}
	parts := strings.SplitN(leaseOwnerPair(value), "|", 2)
	if len(parts) != 2 {
		return fmt.Errorf("invalid session lease")
	}
	alive, err := r.RunnerAlive(ctx, parts[0])
	if err != nil {
		return err
	}
	if alive {
		return ErrLeaseHeld
	}
	return releaseLease.Run(ctx, r.Client, []string{leaseKey(sid), userLeaseKey(parts[1])}, value, sid).Err()
}

func nextStreamID(id string) string {
	ms, seq, _ := strings.Cut(id, "-")
	n, _ := strconv.ParseUint(seq, 10, 64)
	return ms + "-" + strconv.FormatUint(n+1, 10)
}

// UnregisterRunner runs only after all owners and the instance heartbeat exit.
func (r Redis) UnregisterRunner(ctx context.Context, id string) error {
	return r.Client.Del(ctx, runnerKey(id)).Err()
}

const preparationAttemptLimit = 6
const preparationAttemptTimeout = 25 * time.Second

var ErrPreparationBudget = errors.New("runner preparation budget exhausted")
var ErrPreparationHistory = errors.New("runner preparation history unreadable")

func preparationBudgetKey(runID string) string { return "runner:prep_budget:" + runID }

var reservePreparation = redis.NewScript(`
local key = KEYS[1]
local now = tonumber(ARGV[1])
local attempts = tonumber(redis.call('HGET', key, 'attempts') or '0')
local deadline = tonumber(redis.call('HGET', key, 'deadline_unix_ms') or '0')
if attempts > 0 and deadline == 0 then
  -- The previous process exited before recording the outcome. Use its
  -- latest possible failure time so a long outage cannot reset the budget.
  local started = tonumber(redis.call('HGET', key, 'attempt_started_ms'))
  deadline = math.min(now, started + tonumber(ARGV[3])) + 60000
  redis.call('HSET', key, 'deadline_unix_ms', deadline)
end
if attempts >= tonumber(ARGV[2]) or (deadline ~= 0 and now >= deadline) then
  return 0
end
redis.call('HINCRBY', key, 'attempts', 1)
redis.call('HSET', key, 'attempt_started_ms', now)
if deadline == 0 then return tonumber(ARGV[3]) end
return math.min(tonumber(ARGV[3]), deadline - now)
`)

// BeginPreparation checks terminal history under the same lock that guards
// admission and rejection, so stale deliveries cannot recreate their budget.
func (r Redis) BeginPreparation(ctx context.Context, workspace string, claim PendingRun) (time.Duration, bool, error) {
	return r.BeginPreparationWithLimit(ctx, workspace, claim, 0)
}

// BeginPreparationWithLimit can skip heavy preparation for an ordinary start
// that has no delivery to settle and is already known to be waiting for capacity.
func (r Redis) BeginPreparationWithLimit(ctx context.Context, workspace string, claim PendingRun, limit int) (time.Duration, bool, error) {
	startedAt := time.Now()
	defer func() { observability.Stage("begin_preparation", time.Since(startedAt)) }()

	guard, err := sessions.TryHistoryGuard(workspace, claim.Request.SessionID)
	if errors.Is(err, os.ErrNotExist) {
		return 0, true, r.ackPreparedClaim(ctx, claim)
	}
	if err != nil {
		return 0, false, err
	}
	defer func() {
		if guard != nil {
			_ = guard.Close()
		}
	}()
	controls, admissionSeq, err := sessions.ReadPreparationControls(ctx, workspace, claim.Request.SessionID)
	if err != nil {
		if ctx.Err() != nil {
			return 0, false, ctx.Err()
		}
		return 0, false, errors.Join(ErrPreparationHistory, err)
	}
	started, ended := runState(controls, claim.Request.RunID)
	if _, partial := preLLMRejectedStart(controls, claim.Request.RunID); partial && !ended {
		err := guard.Close()
		guard = nil
		if err != nil {
			return 0, false, err
		}
		return 0, true, r.FailClaim(ctx, workspace, claim, "")
	}
	kind, seq := lastControl(controls, claim.Request.RunID)
	atHandoff := claim.Request.Kind == "resume" && kind == "step_end" && seq == claim.Request.HandoffLogSeq
	if (ended && !atHandoff) || (started && claim.Request.Kind == "start" && !claim.Reclaimed) {
		return 0, true, r.ackPreparedClaim(ctx, claim)
	}
	request := claim.Request
	if limit > 0 && claim.CanProbeUserLimit() &&
		(request.ExpectedAdmissionLogSeq == nil || *request.ExpectedAdmissionLogSeq == admissionSeq) &&
		r.userLimitReached(ctx, request, limit) {
		return 0, false, ErrUserLimit
	}
	millis, err := reservePreparation.Run(ctx, r.Client, []string{preparationBudgetKey(claim.Request.RunID)},
		time.Now().UnixMilli(), preparationAttemptLimit, preparationAttemptTimeout.Milliseconds()).Int64()
	if err != nil {
		return 0, false, err
	}
	if millis == 0 {
		return 0, false, ErrPreparationBudget
	}
	return time.Duration(millis) * time.Millisecond, false, nil
}

func (claim PendingRun) CanProbeUserLimit() bool {
	request := claim.Request
	input := request.Input
	return request.Kind == "start" && !claim.Reclaimed && !request.EconomicalCompaction &&
		input != nil && input.ApprovePlan == nil && (input.StartReason == "" || input.StartReason == "user") &&
		len(input.Message) > 0 && string(input.Message) != "null" &&
		(input.InputKind == "" || input.InputKind == "user")
}

// The final acquire script owns admission. Expired scores and an existing
// member for this session cannot establish that the user is over capacity.
func (r Redis) userLimitReached(ctx context.Context, request RunRequest, limit int) bool {
	if limit < 1 {
		return false
	}
	key := userLeaseKey(request.UserID)
	now := time.Now().UnixMilli()
	pipe := r.Client.Pipeline()
	count := pipe.ZCount(ctx, key, fmt.Sprintf("(%d", now), "+inf")
	own := pipe.ZScore(ctx, key, request.SessionID)
	if _, err := pipe.Exec(ctx); err != nil && !errors.Is(err, redis.Nil) {
		return false
	}
	if count.Err() != nil || count.Val() < int64(limit) ||
		(own.Err() != nil && !errors.Is(own.Err(), redis.Nil)) || own.Val() > float64(now) {
		return false
	}
	// Let the normal writer drain any pending commands before deferring.
	pending, err := r.Client.XLen(ctx, commandKey(request.SessionID)).Result()
	return err == nil && pending == 0
}

var resolvePreparation = redis.NewScript(`
local key = KEYS[1]
if redis.call('EXISTS', key) == 0 then return 0 end
if ARGV[1] == '1' then
  redis.call('HINCRBY', key, 'attempts', -1)
  return 0
end
redis.call('HSETNX', key, 'deadline_unix_ms', ARGV[2])
local attempts = tonumber(redis.call('HGET', key, 'attempts'))
local deadline = tonumber(redis.call('HGET', key, 'deadline_unix_ms'))
if attempts >= tonumber(ARGV[3]) or deadline <= tonumber(ARGV[4]) then return -1 end
return deadline
`)

func (r Redis) FinishPreparationAttempt(ctx context.Context, runID string, normalWait bool) (time.Time, bool, error) {
	wait := 0
	if normalWait {
		wait = 1
	}
	now := time.Now()
	deadline, err := resolvePreparation.Run(ctx, r.Client, []string{preparationBudgetKey(runID)},
		wait, now.Add(time.Minute).UnixMilli(), preparationAttemptLimit, now.UnixMilli()).Int64()
	if deadline <= 0 || err != nil {
		return time.Time{}, deadline == -1, err
	}
	return time.UnixMilli(deadline), false, nil
}

func (r Redis) clearPreparationBudget(ctx context.Context, runID string) error {
	return r.Client.Del(ctx, preparationBudgetKey(runID)).Err()
}

func (r Redis) touchBeforeAck(ctx context.Context, sessionID string) error {
	if r.TouchSession == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if err := r.TouchSession(ctx, sessionID); err != nil {
		return errors.Join(ErrAdmissionAck, err)
	}
	return nil
}

func (r Redis) ackPreparedClaim(ctx context.Context, claim PendingRun) error {
	if err := r.touchBeforeAck(ctx, claim.Request.SessionID); err != nil {
		return err
	}
	if err := r.clearPreparationBudget(ctx, claim.Request.RunID); err != nil {
		return err
	}
	return r.AckRun(ctx, claim.ID)
}
