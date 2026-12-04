package filestore

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Handler serves the file protocol.
//
// The service does one thing: given a user identity already established by the
// caller's credential, read and write that user's files. It performs no session
// or ownership check, because it has no access to the session store; it trusts
// the user id in the request and depends on the network boundary plus the
// service token for isolation. That makes the boundary the only guard, which is
// why the paths must never escape the resolved root.
type Handler struct {
	// Root resolves a user id to an absolute root directory.
	Root func(userID string) (string, error)
	// Token is required as "Authorization: Bearer <token>" when non-empty.
	Token string
	// ReadLimit bounds one read. Zero means no service-side bound.
	ReadLimit int64
	// Timeout bounds one operation. Zero means the server's own timeouts apply.
	Timeout time.Duration
}

// ServeHTTP routes one file operation.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !h.authorized(r) {
		writeError(w, &Error{Code: CodeForbidden, Message: "missing or invalid service token"}, http.StatusUnauthorized)
		return
	}
	ctx := r.Context()
	if h.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, h.Timeout)
		defer cancel()
	}
	userID := strings.TrimSpace(r.Header.Get("X-Blade-User"))
	if userID == "" {
		writeError(w, ErrInvalid, http.StatusBadRequest)
		return
	}
	root, err := h.Root(userID)
	if err != nil {
		writeError(w, Classify(err), statusFor(err))
		return
	}
	store, err := NewStore(root)
	if err != nil {
		writeError(w, err, http.StatusBadRequest)
		return
	}
	store.ReadLimit = h.ReadLimit

	logical := r.URL.Query().Get("path")
	switch r.Method {
	case http.MethodGet:
		h.serveGet(ctx, w, store, logical, r)
	case http.MethodPut:
		h.servePut(ctx, w, store, logical, r)
	case http.MethodDelete:
		h.serveDelete(ctx, w, store, logical)
	case http.MethodPost:
		h.servePost(ctx, w, store, logical)
	case http.MethodHead:
		info, err := store.Stat(ctx, logical)
		if err != nil {
			writeError(w, err, statusFor(err))
			return
		}
		if !info.Exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		writeJSON(w, http.StatusOK, info)
	default:
		writeError(w, Errorf(CodeInvalid, "method not allowed"), http.StatusMethodNotAllowed)
	}
}

// serveGet reads a file, unless "list" selects a directory listing.
func (h *Handler) serveGet(ctx context.Context, w http.ResponseWriter, store *Store, logical string, r *http.Request) {
	if r.URL.Query().Has("list") {
		entries, err := store.List(ctx, logical)
		if err != nil {
			writeError(w, err, statusFor(err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"entries": entries})
		return
	}
	limit := h.ReadLimit
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			limit = parsed
		}
	}
	data, err := store.Read(ctx, logical, limit)
	if err != nil {
		writeError(w, err, statusFor(err))
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	_, _ = w.Write(data)
}

func (h *Handler) servePut(ctx context.Context, w http.ResponseWriter, store *Store, logical string, r *http.Request) {
	// An expected version turns the write into a compare-and-set: the write is
	// refused when someone else changed the file since the caller read it. The
	// lite runtime shares the user root with the sandbox runtime, so a blind
	// overwrite would silently discard the other side's work.
	expected := strings.TrimSpace(r.Header.Get("X-Blade-Expected-Version"))
	body, err := io.ReadAll(io.LimitReader(r.Body, maxWriteBytes+1))
	if err != nil {
		writeError(w, Classify(err), http.StatusBadRequest)
		return
	}
	if int64(len(body)) > maxWriteBytes {
		writeError(w, Errorf(CodeTooLarge, "write exceeds %d bytes", maxWriteBytes), http.StatusRequestEntityTooLarge)
		return
	}
	// The compare-and-set belongs to the store: an in-process caller reaches the
	// same store without going through this handler, and a check here only would
	// leave that path unprotected.
	info, err := store.Write(ctx, logical, body, expected)
	if err != nil {
		writeError(w, err, statusFor(err))
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (h *Handler) serveDelete(ctx context.Context, w http.ResponseWriter, store *Store, logical string) {
	if err := store.Remove(ctx, logical); err != nil {
		writeError(w, err, statusFor(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": true})
}

func (h *Handler) servePost(ctx context.Context, w http.ResponseWriter, store *Store, logical string) {
	info, err := store.Stat(ctx, logical)
	if err != nil {
		writeError(w, err, statusFor(err))
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (h *Handler) authorized(r *http.Request) bool {
	if h.Token == "" {
		return true
	}
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		return false
	}
	return subtleEqual(strings.TrimPrefix(header, "Bearer "), h.Token)
}

// maxWriteBytes bounds one write. It matches the largest attachment the chat
// input accepts, so a legitimate upload never hits it.
const maxWriteBytes = 64 << 20

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, err error, status int) {
	code := CodeOf(err)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"code": code, "error": err.Error()})
}

// statusFor keeps the HTTP status consistent with the wire code. The client
// reads the code, but a proxy or dashboard that only sees the status must not
// read an outage as a missing file.
func statusFor(err error) int {
	switch CodeOf(err) {
	case CodeNotFound:
		return http.StatusNotFound
	case CodeForbidden:
		return http.StatusForbidden
	case CodeInvalid:
		return http.StatusBadRequest
	case CodeTooLarge:
		return http.StatusRequestEntityTooLarge
	case CodeConflict:
		return http.StatusConflict
	default:
		return http.StatusServiceUnavailable
	}
}

func subtleEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}
