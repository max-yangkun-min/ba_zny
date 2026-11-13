package actiongate

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"
)

const ApprovalSchema = `
CREATE TABLE action_owner_locks(owner_id TEXT PRIMARY KEY);
CREATE TABLE connector_approvals(owner_id TEXT NOT NULL,id TEXT PRIMARY KEY,call_key TEXT NOT NULL,session_id TEXT NOT NULL,request_id TEXT NOT NULL,execution_id TEXT NOT NULL,adapter TEXT NOT NULL,payload TEXT NOT NULL,digest TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,created_at BIGINT NOT NULL,expires_at BIGINT NOT NULL,updated_at BIGINT NOT NULL,decision_request_id TEXT NOT NULL DEFAULT '',actor_id TEXT NOT NULL DEFAULT '',dispatch_id TEXT NOT NULL DEFAULT '',remote_started INTEGER NOT NULL DEFAULT 0,result TEXT NOT NULL DEFAULT '',error TEXT NOT NULL DEFAULT '',UNIQUE(owner_id,call_key));
CREATE INDEX connector_approvals_pending ON connector_approvals(owner_id,state,created_at);
CREATE INDEX connector_approvals_session ON connector_approvals(owner_id,session_id,created_at);
CREATE INDEX connector_approvals_dispatch ON connector_approvals(state,adapter,updated_at);
CREATE TABLE action_approval_events(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,approval_id TEXT NOT NULL,revision INTEGER NOT NULL,kind TEXT NOT NULL,delivered INTEGER NOT NULL DEFAULT 0,created_at BIGINT NOT NULL,UNIQUE(approval_id,revision));`
const Schema = OriginSchema + ApprovalSchema
const PendingLifetime = 72 * time.Hour

type Preview struct {
	Title    string         `json:"title"`
	Account  string         `json:"account"`
	To       []string       `json:"to,omitempty"`
	ToLabels []string       `json:"to_labels,omitempty"`
	CC       []string       `json:"cc,omitempty"`
	BCC      []string       `json:"bcc,omitempty"`
	Subject  string         `json:"subject,omitempty"`
	Body     string         `json:"body,omitempty"`
	Details  map[string]any `json:"details,omitempty"`
}
type FileSnapshot struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	Digest string `json:"digest"`
	Bytes  int64  `json:"bytes"`
}
type Call struct {
	Owner           string         `json:"owner"`
	Session         string         `json:"session"`
	Request         string         `json:"request"`
	Execution       string         `json:"execution"`
	ToolCall        string         `json:"tool_call"`
	InnerCall       string         `json:"inner_call,omitempty"`
	Adapter         string         `json:"adapter"`
	Source          string         `json:"source"`
	Tool            string         `json:"tool"`
	Arguments       map[string]any `json:"arguments"`
	Frozen          map[string]any `json:"frozen,omitempty"`
	ConnectionStamp string         `json:"connection_stamp"`
	Preview         Preview        `json:"preview"`
	Origin          Source         `json:"origin"`
	Files           []FileSnapshot `json:"files,omitempty"`
}
type Approval struct {
	ID            string          `json:"id"`
	Owner         string          `json:"owner"`
	Digest        string          `json:"digest"`
	Revision      int             `json:"revision"`
	State         string          `json:"state"`
	CreatedAt     int64           `json:"created_at"`
	ExpiresAt     int64           `json:"expires_at"`
	UpdatedAt     int64           `json:"updated_at"`
	Actor         string          `json:"actor"`
	DispatchID    string          `json:"dispatch_id"`
	RemoteStarted bool            `json:"remote_started"`
	Call          Call            `json:"call"`
	Result        json.RawMessage `json:"result,omitempty"`
	Error         string          `json:"error,omitempty"`
}

func Digest(value any) string {
	raw, _ := json.Marshal(value)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
func nonce() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// Public exposes the exact preview and digest, but attachment bytes remain in
// encrypted host storage. Polling/cards/tool metadata need no executable payload.
func (a Approval) Public() Approval {
	a.Call.Frozen = nil
	return a
}

func (s *Store) cipher() (cipher.AEAD, error) {
	if len(s.CipherKey) != 32 {
		return nil, errors.New("approval encryption unavailable")
	}
	key, err := hkdf.Key(sha256.New, s.CipherKey, nil, "blade-agent/action-approval/v1", 32)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
func (s *Store) seal(id, digest string, value []byte) (string, error) {
	aead, err := s.cipher()
	if err != nil {
		return "", err
	}
	n := make([]byte, aead.NonceSize())
	if _, err = rand.Read(n); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(n, n, value, []byte(id+":"+digest))), nil
}
func (s *Store) open(id, digest, value string) ([]byte, error) {
	aead, err := s.cipher()
	if err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(raw) < aead.NonceSize()+aead.Overhead() {
		return nil, errors.New("invalid approval payload")
	}
	return aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], []byte(id+":"+digest))
}
func (s *Store) Get(ctx context.Context, owner, id string) (Approval, error) {
	var a Approval
	var payload, result string
	var started int
	err := s.query().QueryRowContext(ctx, "SELECT id,owner_id,digest,revision,state,created_at,expires_at,updated_at,actor_id,dispatch_id,remote_started,payload,result,error FROM connector_approvals WHERE owner_id="+s.b(1)+" AND id="+s.b(2), owner, id).Scan(&a.ID, &a.Owner, &a.Digest, &a.Revision, &a.State, &a.CreatedAt, &a.ExpiresAt, &a.UpdatedAt, &a.Actor, &a.DispatchID, &started, &payload, &result, &a.Error)
	if err != nil {
		return a, err
	}
	raw, err := s.open(a.ID, a.Digest, payload)
	if err != nil {
		return a, err
	}
	if err = json.Unmarshal(raw, &a.Call); err != nil {
		return a, err
	}
	a.RemoteStarted = started != 0
	if result != "" {
		a.Result, err = s.open(a.ID, a.Digest+":result", result)
	}
	return a, err
}
func (s *Store) event(ctx context.Context, a Approval, kind string) error {
	_, err := s.query().ExecContext(ctx, "INSERT INTO action_approval_events(id,owner_id,approval_id,revision,kind,created_at) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+","+s.b(4)+","+s.b(5)+","+s.b(6)+") ON CONFLICT(approval_id,revision) DO NOTHING", a.ID+":"+stringRevision(a.Revision), a.Owner, a.ID, a.Revision, kind, a.UpdatedAt)
	return err
}
func stringRevision(n int) string { raw, _ := json.Marshal(n); return string(raw) }
func invocationKey(call Call) string {
	return Digest([]string{call.Owner, call.Session, call.Request, call.Execution, call.ToolCall, call.InnerCall})
}

func (s *Store) propose(ctx context.Context, call Call, now time.Time) (Approval, error) {
	if call.Owner == "" || call.Session == "" || call.Source == "" || call.Tool == "" {
		return Approval{}, errors.New("approval call identity required")
	}
	raw, err := json.Marshal(call)
	if err != nil {
		return Approval{}, err
	}
	digest := ActionDigest(call)
	key := invocationKey(call)
	if call.ToolCall == "" {
		key = nonce()
	}
	// A retry cannot silently change a frozen action under the same invocation.
	id := "approval-" + key
	payload, err := s.seal(id, digest, raw)
	if err != nil {
		return Approval{}, err
	}
	stamp := now.UnixMilli()
	_, err = s.query().ExecContext(ctx, "INSERT INTO connector_approvals(owner_id,id,call_key,session_id,request_id,execution_id,adapter,payload,digest,revision,state,created_at,expires_at,updated_at) VALUES("+s.b(1)+","+s.b(2)+","+s.b(3)+","+s.b(4)+","+s.b(5)+","+s.b(6)+","+s.b(7)+","+s.b(8)+","+s.b(9)+",1,'pending',"+s.b(10)+","+s.b(11)+","+s.b(12)+") ON CONFLICT(owner_id,call_key) DO NOTHING", call.Owner, id, key, call.Session, call.Request, call.Execution, call.Adapter, payload, digest, stamp, now.Add(PendingLifetime).UnixMilli(), stamp)
	if err != nil {
		return Approval{}, err
	}
	a, err := s.Get(ctx, call.Owner, id)
	if err != nil {
		return a, err
	}
	if a.Digest != digest {
		return a, errors.New("此调用已固定为另一份待确认内容，请重新申请，不能覆盖原卡片")
	}
	if err = s.event(ctx, a, "approval_required"); err != nil {
		return a, err
	}
	return a, nil
}

// PreviewPreparer runs only when confirmation is needed, outside the owner lock.
// A previous preview is supplied for idempotent retries; the caller must reuse
// only its enrichment fields, leaving rebuilt executable content to digest checks.
type PreviewPreparer func(context.Context, *Preview) (Preview, error)

var errPreparePreview = errors.New("prepare approval preview")

// Check serializes security facts and freezing, never provider requests.
func (s *Store) Check(ctx context.Context, call Call, rule string, outbound, privateRead bool, originalPlace func(Source) bool, previewError error, prepare ...PreviewPreparer) (*Approval, error) {
	if rule == "off" {
		return nil, errors.New("用户已在连接器设置中关闭此操作")
	}
	var pending *Approval
	err := s.locked(ctx, call.Owner, func(scoped *Store) error {
		source, err := scoped.ResolveInvocation(ctx, call.Owner, call.Session, call.Request, call.Execution)
		if err != nil {
			return err
		}
		call.Origin = source
		samePlace := originalPlace != nil && originalPlace(source)
		needed := rule == "ask" || (source.External && outbound && (!source.Bound || source.Unresolved || !samePlace || source.Private))
		if needed {
			if previewError != nil {
				return previewError
			}
			if len(prepare) > 0 {
				return errPreparePreview
			}
			a, e := scoped.propose(ctx, call, time.Now().UTC())
			if e != nil {
				return e
			}
			pending = &a
			return nil
		}
		if privateRead {
			return scoped.markPrivateIDs(ctx, call.Owner, source.IDs)
		}
		return nil
	})
	if errors.Is(err, errPreparePreview) {
		var previous *Preview
		if call.ToolCall != "" {
			existing, e := s.Get(ctx, call.Owner, "approval-"+invocationKey(call))
			if e == nil {
				previous = &existing.Call.Preview
			} else if !errors.Is(e, sql.ErrNoRows) {
				return nil, e
			}
		}
		call.Preview, err = prepare[0](ctx, previous)
		if err != nil {
			return nil, err
		}
		// Security facts may change during remote I/O, especially private-read taint.
		// Recheck and freeze atomically after preparing the display snapshot.
		return s.Check(ctx, call, rule, outbound, privateRead, originalPlace, previewError)
	}
	return pending, err
}

// Provenance remains authenticated inside the payload, but later history/taint
// additions do not change an already frozen action on an idempotent retry.
func ActionDigest(call Call) string { call.Origin = Source{}; return Digest(call) }
