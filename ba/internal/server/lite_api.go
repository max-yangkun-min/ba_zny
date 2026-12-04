package server

// Lite chat: create a session and queue its first run, entirely in Go.
//
// Why this does not call Python
// -----------------------------
// The Python creation path resolves a Solution, initialises sandbox assets,
// claims a port block, starts a workspace file watcher and syncs a plugin
// registry. A lite session has no container, so none of that applies; routing it
// through Python made creation slower than the sandbox path it was supposed to
// improve on, and it also left the queue choice on the wrong side of the
// boundary — the run reached the sandbox runner before anything asked which
// runtime the session belonged to.
//
// What this handler writes is exactly what the existing readers expect, because
// it writes it the same way the replay path already does
// (internal/server/session_replay.go): a session directory, a `session_header`
// history entry through the shared writer, and one row in `sessions`. History
// writes after creation still go through the runner's locked writer, so there is
// one implementation of taking the history lock.

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// liteRuntimeKind is the value stored in sessions.runtime_kind for this runtime.
// It is also how the runner chooses the environment and the tool set, so it must
// match the Python and migration constants.
const liteRuntimeKind = "lite"

// liteSolutionID is the Solution a lite session reports on the home page. A lite
// session has no Solution of its own; this is the same one the sandbox path uses
// for a plain conversation.
const liteSolutionID = "general_chat"

// liteDisabledTools are removed for every lite session.
//
// Blocking them at the session rather than at the registry keeps the registry
// shared: a session-scoped list is what the runner already reads, and a tool the
// model never sees costs nothing, while a tool it can see and cannot use costs a
// round trip each time it tries.
// Both spellings are listed because the two filters read different names.
// The tool registry keys a tool by "provider:name" (bash:Bash), while the prompt
// builder and the session record use the bare name. Listing only the bare name
// leaves the tool registered and the model tries it, reporting "not registered".
//
// ReadSkill stays available: reading a skill is a local file read from the
// built-in directory or the session's own skill directory, with no container
// involved. What a lite session cannot do is fetch a skill from the Hub, which is
// a registry download rather than a file read.
var liteDisabledTools = []string{
	"Bash", "bash:Bash",
	"BgBash", "bash:BgBash",
	"code:run",
	"fork:Agent",
}

type liteCreateRequest struct {
	Message         string `json:"message"`
	Intent          string `json:"intent"`
	Model           string `json:"model"`
	ClientRequestID string `json:"client_request_id"`
	// DeferRun creates the session without queueing its first message.
	//
	// An attachment has to be stored under the session id, so the session must
	// exist before the run can mention it. Queueing on create would start a run
	// that cannot yet see the file, and the first question would be answered
	// about a workspace the user did not send.
	DeferRun bool `json:"defer_run"`
}

type liteMessageRequest struct {
	Message         string `json:"message"`
	Model           string `json:"model"`
	ClientRequestID string `json:"client_request_id"`
}

type liteSessionResponse struct {
	SessionID string `json:"session_id"`
	RunID     string `json:"run_id"`
	Status    string `json:"status"`
}

// liteHandler serves /api/lite/sessions.
type liteHandler struct {
	database  *sql.DB
	postgres  bool
	workspace string
	queue     runner.Redis
	auth      func(*http.Request) (string, int, string, http.Header)
	// python addresses the service for the two lite inputs the gateway cannot
	// compute: which model a user may use, and what context a run carries.
	python string
	// key authenticates those calls. It is the runner service key, the same one
	// the execution loop uses.
	key []byte
}

// newLiteHandler builds the lite router from the gateway's existing pieces.
func newLiteHandler(
	database *sql.DB, postgres bool, workspace string, queue runner.Redis,
	authenticate func(*http.Request) (string, int, string, http.Header),
	python string, key []byte,
) *liteHandler {
	return &liteHandler{
		database: database, postgres: postgres, workspace: workspace, queue: queue,
		auth: authenticate, python: strings.TrimRight(python, "/"), key: key,
	}
}

func (h *liteHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeProblem(w, http.StatusMethodNotAllowed, http.StatusText(http.StatusMethodNotAllowed))
		return
	}
	user, status, detail, _ := h.auth(r)
	if status != 0 {
		writeProblem(w, status, detail)
		return
	}
	trimmed := strings.TrimPrefix(r.URL.Path, "/api/lite/sessions")
	switch {
	case trimmed == "" || trimmed == "/":
		h.create(w, r, user)
	case strings.HasSuffix(trimmed, "/upload") || strings.Contains(trimmed, "/upload/"):
		h.upload(w, r, user, trimmed)
	case strings.HasSuffix(trimmed, "/messages"):
		sessionID := strings.TrimSuffix(strings.TrimPrefix(trimmed, "/"), "/messages")
		h.message(w, r, user, strings.TrimPrefix(sessionID, "/"))
	default:
		writeProblem(w, http.StatusNotFound, http.StatusText(http.StatusNotFound))
	}
}

// create writes the session and queues its first message.
//
// Both happen in one request because a lite session with no run is not a state a
// user can act on: they would send again, and the first message would be missing
// from the timeline they are looking at.
func (h *liteHandler) create(w http.ResponseWriter, r *http.Request, user string) {
	var body liteCreateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
		writeProblem(w, http.StatusBadRequest, "invalid request body")
		return
	}
	message := strings.TrimSpace(body.Message)
	if message == "" {
		writeProblem(w, http.StatusBadRequest, "message is required")
		return
	}
	intent := strings.TrimSpace(body.Intent)
	if intent == "" {
		intent = truncateRunes(message, 80)
	}
	sessionID := newLiteSessionID()
	runID := newLiteRunID()

	ctx := r.Context()
	// Resolve the model before writing the row so the session carries the default
	// the user will actually get. Leaving it empty makes preparation fall back to
	// a configured default that can name a model the provider no longer serves.
	model := strings.TrimSpace(body.Model)
	if model == "" {
		model = h.resolveDefaultModel(ctx, user)
	}
	if err := h.writeSession(ctx, sessionID, intent, user, message, runID, body.ClientRequestID, model); err != nil {
		// A partial write is worse than none: a row with no history header reads
		// as a corrupt session to every consumer. Remove what was created.
		h.cleanup(sessionID)
		writeProblem(w, http.StatusInternalServerError, "create lite session failed")
		return
	}
	// The run ID is minted before the history entry so the message and the run it
	// belongs to are written together. A deferred create hands it back empty
	// because no run exists yet; the caller queues one later and gets that ID.
	status, responseRunID := "queued", runID
	if body.DeferRun {
		status, responseRunID = "created", ""
	} else if err := h.enqueue(ctx, sessionID, user, message, body.Model, body.ClientRequestID, runID); err != nil {
		// Only roll back when no Redis client is configured (definite pre-delivery
		// failure). If Redis was contacted, XADD may have succeeded before a
		// timeout or lost reply, so deleting the session would orphan the run.
		if h.queue.Client == nil {
			h.cleanup(sessionID)
		}
		writeProblem(w, http.StatusServiceUnavailable, "conversation could not be queued")
		return
	}
	writeJSON(w, http.StatusOK, liteSessionResponse{SessionID: sessionID, RunID: responseRunID, Status: status})
}

// message queues another run on an existing lite session.
func (h *liteHandler) message(w http.ResponseWriter, r *http.Request, user, sessionID string) {
	if sessionID == "" {
		writeProblem(w, http.StatusNotFound, http.StatusText(http.StatusNotFound))
		return
	}
	var body liteMessageRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
		writeProblem(w, http.StatusBadRequest, "invalid request body")
		return
	}
	message := strings.TrimSpace(body.Message)
	if message == "" {
		writeProblem(w, http.StatusBadRequest, "message is required")
		return
	}
	kind, owner, err := h.sessionKind(r.Context(), sessionID)
	if err != nil || owner != user {
		// One answer for "absent" and "someone else's", so the difference cannot
		// be used to enumerate session ids.
		writeProblem(w, http.StatusNotFound, "session not found")
		return
	}
	if kind != liteRuntimeKind {
		// A sandbox session queued here would be handed to a runner that cannot
		// start its container, and the message would be lost rather than
		// reported. Refusing keeps the two paths from taking each other's work.
		writeProblem(w, http.StatusConflict, "session does not belong to the lite runtime")
		return
	}
	runID := newLiteRunID()
	if err := h.appendMessage(r.Context(), sessionID, message, runID, body.ClientRequestID); err != nil {
		writeProblem(w, http.StatusInternalServerError, "message could not be recorded")
		return
	}
	if err := h.enqueue(r.Context(), sessionID, user, message, body.Model, body.ClientRequestID, runID); err != nil {
		writeProblem(w, http.StatusServiceUnavailable, "conversation could not be queued")
		return
	}
	writeJSON(w, http.StatusOK, liteSessionResponse{SessionID: sessionID, RunID: runID, Status: "queued"})
}

// upload stores attachments for a lite session.
//
// A lite session has no sandbox, so the sandbox upload path cannot be reused:
// that handler talks to BSS. Files land under the session's own workspace,
// which is the same directory the lite environment reads from, so a path
// returned here can be put into the next run's refs unchanged.
//
// The route mirrors the sandbox one (`/upload/{dir}`) so the shared web client
// needs no change: it builds that URL from the session id it just created.
func (h *liteHandler) upload(w http.ResponseWriter, r *http.Request, user, trimmed string) {
	if r.Method != http.MethodPost {
		writeProblem(w, http.StatusMethodNotAllowed, http.StatusText(http.StatusMethodNotAllowed))
		return
	}
	rest := strings.TrimPrefix(trimmed, "/")
	sessionID, _, _ := strings.Cut(rest, "/upload")
	if sessionID == "" {
		writeProblem(w, http.StatusNotFound, http.StatusText(http.StatusNotFound))
		return
	}
	kind, owner, err := h.sessionKind(r.Context(), sessionID)
	if err != nil || owner != user {
		writeProblem(w, http.StatusNotFound, "session not found")
		return
	}
	if kind != liteRuntimeKind {
		writeProblem(w, http.StatusConflict, "session does not belong to the lite runtime")
		return
	}

	dir, err := liteUploadDir(rest, sessionID)
	if err != nil {
		writeProblem(w, http.StatusBadRequest, "invalid upload path")
		return
	}
	target := filepath.Join(h.workspace, sessionID, "workspace", dir)
	if err := os.MkdirAll(target, 0o700); err != nil {
		writeProblem(w, http.StatusInternalServerError, "could not prepare upload directory")
		return
	}

	// A streamed multipart parse avoids buffering whole files in memory. The
	// body size stays bounded by the server's own limits.
	reader, err := r.MultipartReader()
	if err != nil {
		writeProblem(w, http.StatusBadRequest, "expected multipart form data")
		return
	}
	written := make([]string, 0, 4)
	const (
		maxLiteUploadFiles      = 20
		maxLiteUploadFileBytes  = 50 << 20  // 50 MiB per file
		maxLiteUploadTotalBytes = 100 << 20 // 100 MiB per request
	)
	var totalBytes int64
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			writeProblem(w, http.StatusBadRequest, "invalid multipart body")
			return
		}
		if part.FormName() != "files" || part.FileName() == "" {
			_ = part.Close()
			continue
		}
		if len(written) >= maxLiteUploadFiles {
			_ = part.Close()
			writeProblem(w, http.StatusRequestEntityTooLarge, "too many files in upload")
			return
		}
		name := filepath.Base(part.FileName())
		relative, pathErr := filepath.Rel(filepath.Join(h.workspace, sessionID, "workspace"), filepath.Join(target, name))
		if pathErr != nil || strings.HasPrefix(relative, "..") {
			_ = part.Close()
			writeProblem(w, http.StatusBadRequest, "invalid file name")
			return
		}
		remaining := maxLiteUploadTotalBytes - totalBytes
		limit := min(int64(maxLiteUploadFileBytes), remaining)
		n, err := writeLiteUpload(filepath.Join(target, name), part, limit)
		_ = part.Close()
		if errors.Is(err, errLiteUploadTooLarge) {
			writeProblem(w, http.StatusRequestEntityTooLarge, "upload exceeds size limit")
			return
		}
		if err != nil {
			writeProblem(w, http.StatusInternalServerError, "could not store file")
			return
		}
		totalBytes += n
		written = append(written, filepath.ToSlash(relative))
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"uploaded": written,
		"failed":   []string{},
		"results":  liteUploadResults(written),
	})
}

// liteUploadDir turns the trailing `{dir}` of the upload route into a relative
// directory, rejecting anything that could leave the session workspace.
//
// The escape check runs on the raw segments before cleaning: `..` has to be
// rejected as a segment, because `filepath.Clean` resolves it away and a cleaned
// path can no longer be judged. `/../etc` cleans to `/etc`, which looks like an
// ordinary path and would place the file outside the session workspace.
func liteUploadDir(rest, sessionID string) (string, error) {
	tail := strings.TrimPrefix(rest, sessionID)
	tail = strings.TrimPrefix(tail, "/upload")
	tail = strings.TrimPrefix(tail, "/")
	unescaped, err := url.PathUnescape(tail)
	if err != nil {
		return "", err
	}
	if unescaped == "" {
		return ".", nil
	}
	segments := make([]string, 0, 4)
	for _, segment := range strings.Split(unescaped, "/") {
		switch segment {
		case "", ".":
			continue
		case "..":
			return "", errors.New("path escapes workspace")
		}
		segments = append(segments, segment)
	}
	if len(segments) == 0 {
		return ".", nil
	}
	return strings.Join(segments, "/"), nil
}

var errLiteUploadTooLarge = errors.New("lite upload exceeds size limit")

func writeLiteUpload(target string, reader io.Reader, maxBytes int64) (int64, error) {
	file, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(file, io.LimitReader(reader, maxBytes+1))
	if err != nil {
		_ = file.Close()
		_ = os.Remove(target)
		return 0, err
	}
	if n > maxBytes {
		_ = file.Close()
		_ = os.Remove(target)
		return 0, errLiteUploadTooLarge
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(target)
		return 0, err
	}
	return n, nil
}

func liteUploadResults(paths []string) []map[string]any {
	results := make([]map[string]any, 0, len(paths))
	for index, path := range paths {
		results = append(results, map[string]any{"index": index, "path": path})
	}
	return results
}

// writeSession creates the directory, the history header and the index row.
//
// The order matters: the history header is written before the row, so a reader
// that sees the session row can always open its history. The reverse leaves a
// window where a listed session cannot be read.
func (h *liteHandler) writeSession(
	ctx context.Context, id, intent, user, message, runID, clientRequestID, model string,
) error {
	root := filepath.Join(h.workspace, id)
	for _, dir := range []string{root, filepath.Join(root, "workspace"), filepath.Join(root, ".blade", "history")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	writer, err := sessions.OpenWriter(h.workspace, id, nil)
	if err != nil {
		return err
	}
	defer writer.Close()
	history, err := writer.History()
	if err != nil {
		return err
	}
	if len(history.Entries) == 0 {
		entry := sessions.Entry{Kind: "session_header", ID: id, Intent: intent}
		if _, err := writer.Append(ctx, entry); err != nil {
			return err
		}
	}
	// The user's first message is written before the run is queued.
	//
	// The runner resolves the message to send from history, not from the queue
	// payload, so a queued run with no matching history entry fails as
	// "invalid_request" — the session exists, the message was accepted, and
	// nothing can be sent. Writing it here also means a run whose delivery fails
	// leaves a readable transcript instead of an empty session.
	if err := appendLiteUserMessage(ctx, writer, id, message, runID, clientRequestID); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	disabled, _ := json.Marshal(liteDisabledTools)
	// Session lists and the public sharing routes read the Solution identity from
	// this column, so a session without it is invisible on the home page even
	// though every other read (which history entry, which queue) works. A lite
	// session has no Solution of its own, and general_chat is what the sandbox
	// path records for a plain conversation.
	identity, _ := json.Marshal(map[string]any{
		"solution_id": liteSolutionID,
		"source_ref":  map[string]string{"name": liteSolutionID, "source": "builtin"},
	})
	// Every column is bound positionally. Mixing literals into the value list
	// would put them at the end of the row rather than under their own column,
	// which silently wrote the status into runtime_kind.
	columns := []string{
		"id", "intent", "status", "created_at", "updated_at", "user_id",
		"workspace_path", "disable_tools_json", "runtime_kind", "is_persistent", "model",
		"solution_identity_json",
	}
	values := []any{
		id, intent, "created", now, now, user,
		containerWorkspacePath(id), string(disabled), liteRuntimeKind, true, nullable(model),
		string(identity),
	}
	binds := make([]string, len(values))
	for index := range binds {
		binds[index] = sqlBind(h.postgres, index+1)
	}
	_, err = h.database.ExecContext(ctx,
		`INSERT INTO sessions(`+strings.Join(columns, ",")+`)
		 VALUES (`+strings.Join(binds, ",")+`)`, values...)
	return err
}

// enqueue puts the run on the stream this session's runtime owns.
//
// The queue is chosen from the record rather than from a parameter: the caller
// cannot disagree with the row it just wrote, which is what went wrong when the
// decision lived on the Python side.
func (h *liteHandler) enqueue(
	ctx context.Context, sessionID, user, message, model, clientRequestID, runID string,
) error {
	input := map[string]any{
		"message":      message,
		"start_reason": "user",
	}
	// The model is a per-run override, not a session setting: a lite session can
	// change model between messages the same way a sandbox session can.
	if model = strings.TrimSpace(model); model != "" {
		input["model_override"] = model
	}
	if clientRequestID != "" {
		input["client_request_id"] = clientRequestID
	}
	payload := map[string]any{
		"session_id":  sessionID,
		"user_id":     user,
		"run_id":      runID,
		"kind":        "start",
		"runtime_env": "",
		"input":       input,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	return h.queue.AddRunTo(ctx, litePendingRuns, string(encoded))
}

func (h *liteHandler) sessionKind(ctx context.Context, id string) (string, string, error) {
	query := `SELECT runtime_kind, user_id FROM sessions WHERE id=` + sqlBind(h.postgres, 1)
	var kind, owner *string
	if err := h.database.QueryRowContext(ctx, query, id).Scan(&kind, &owner); err != nil {
		return "", "", err
	}
	if kind == nil || *kind == "" {
		kind = stringPtr(liteSandboxKind)
	}
	if owner == nil {
		return *kind, "", nil
	}
	return *kind, *owner, nil
}

// cleanup removes a partially created session so it cannot be listed.
func (h *liteHandler) cleanup(id string) {
	_ = os.RemoveAll(filepath.Join(h.workspace, id))
	query := `DELETE FROM sessions WHERE id=` + sqlBind(h.postgres, 1)
	_, _ = h.database.Exec(query, id)
}

// litePendingRuns is the stream a lite runner consumes. It is separate from the
// sandbox stream because the two processes have different dependencies: a task
// claimed by the wrong one fails only after it has been taken.
const litePendingRuns = "runs:pending:lite"

const liteSandboxKind = "sandbox"

// nullable stores an empty string as NULL, matching how the sandbox path leaves
// an unresolved model unset rather than as an empty value.
func nullable(value string) any {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	return value
}

func newLiteSessionID() string {
	// Same shape the Python generator uses (YYYY-MMDD-HHMM-<hex>), so no reader
	// needs a lite-specific rule for parsing an id.
	return time.Now().UTC().Format("2006-0102-1504") + "-" + randomHex(8)
}

func newLiteRunID() string { return "ex_" + randomHex(6) }

func randomHex(size int) string {
	buffer := make([]byte, size)
	if _, err := rand.Read(buffer); err != nil {
		panic(err)
	}
	return hex.EncodeToString(buffer)
}

func stringPtr(value string) *string { return &value }

// appendLiteUserMessage records the user's message in the history.
//
// The shape matches what the sandbox path writes, because the runner and every
// reader derive the conversation from history: a differently shaped entry would
// list as a message that cannot be sent.
func appendLiteUserMessage(
	ctx context.Context, writer *sessions.Writer, sessionID, message, runID, clientRequestID string,
) error {
	content, err := json.Marshal(map[string]any{
		"role":                "user",
		"content":             message,
		"_display_content":    message,
		"refs":                []any{},
		"context_attachments": []any{},
		"topic_asset_refs":    []any{},
	})
	if err != nil {
		return err
	}
	entry := sessions.Entry{
		Kind: "message", ID: "msg:" + randomHex(16), LoopName: "root", Message: content,
	}
	if runID != "" || clientRequestID != "" {
		extra := map[string]json.RawMessage{}
		if runID != "" {
			extra["input_run_id"] = mustJSON(runID)
		}
		if clientRequestID != "" {
			extra["client_request_id"] = mustJSON(clientRequestID)
		}
		entry.Extra = extra
	}
	_, err = writer.Append(ctx, entry)
	return err
}

// appendMessage adds one more user message to an existing session.
func (h *liteHandler) appendMessage(
	ctx context.Context, sessionID, message, runID, clientRequestID string,
) error {
	writer, err := sessions.OpenWriter(h.workspace, sessionID, nil)
	if err != nil {
		return err
	}
	defer writer.Close()
	return appendLiteUserMessage(ctx, writer, sessionID, message, runID, clientRequestID)
}

// resolveDefaultModel asks the service which model this user gets by default.
//
// The session record has to carry it. The sandbox path writes the resolved
// default at creation, and the runner's preparation reads it back from there; a
// lite session created without one falls through to a configured default that
// may name a model the current provider no longer serves, and every run fails as
// invalid_request before reaching the model.
//
// A lookup failure is not fatal: the session is still created and the message
// still queued, and the runner retries preparation. Losing the conversation
// because a catalog probe timed out would be worse than starting without a
// pinned model.
func (h *liteHandler) resolveDefaultModel(ctx context.Context, userID string) string {
	if h.python == "" || len(h.key) == 0 {
		return ""
	}
	body, err := json.Marshal(map[string]any{"user_id": userID})
	if err != nil {
		return ""
	}
	request, err := http.NewRequestWithContext(
		ctx, http.MethodPost, h.python+"/internal/lite/profile", bytes.NewReader(body),
	)
	if err != nil {
		return ""
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", serviceauth.Bearer(h.key))
	response, err := (&http.Client{Timeout: 60 * time.Second}).Do(request)
	if err != nil {
		return ""
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return ""
	}
	var payload struct {
		Backend  string `json:"backend"`
		ConfigID string `json:"config_id"`
		Model    string `json:"model"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&payload) != nil {
		return ""
	}
	// config_id is the fully qualified model the session stores; it already
	// carries the provider prefix when the deployment uses one.
	if payload.ConfigID != "" {
		return payload.ConfigID
	}
	if payload.Backend == "" || payload.Model == "" {
		return payload.Model
	}
	return payload.Backend + "::" + payload.Model
}
