package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
)

// Limits and the name pattern are copied from routes/user_env.py. A name that
// is not a valid shell identifier would be dropped or rejected when the child
// process environment is built, so it is refused at the boundary instead.
var envNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

const (
	maxEnvEntries  = 100
	maxEnvNameLen  = 128
	maxEnvValueLen = 8192
	maxEnvBody     = 4 << 20
)

var errEnvBodyShape = errors.New("env 必须是字符串到字符串的对象")

type UserEnvHandlers struct {
	store *userprefs.Store
	auth  *auth.Client
}

func NewUserEnvHandlers(store *userprefs.Store, authClient *auth.Client) *UserEnvHandlers {
	return &UserEnvHandlers{store: store, auth: authClient}
}

type envBucketResponse struct {
	Bucket string            `json:"bucket"`
	Env    map[string]string `json:"env"`
}

// ListHandler serves GET /api/user/env-buckets.
func (h *UserEnvHandlers) ListHandler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r.Method)
			return
		}
		buckets, err := h.store.EnvBuckets(r.Context(), userID)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "user environment storage is unavailable")
			return
		}
		payload := make([]envBucketResponse, 0, len(buckets))
		for _, bucket := range buckets {
			payload = append(payload, envBucketResponse{Bucket: bucket.Name, Env: bucket.Env})
		}
		writeUserJSON(w, http.StatusOK, payload)
	}))
}

// BucketHandler serves GET, PUT and DELETE on
// /api/user/env-buckets/{bucket...}. The wildcard matches Starlette's path
// converter, so a bucket name may legitimately contain a slash.
func (h *UserEnvHandlers) BucketHandler() http.Handler {
	return auth.RequireAuthenticated(h.auth, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, ok := auth.UserIDFromContext(r.Context())
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, http.StatusText(http.StatusUnauthorized))
			return
		}
		bucket := r.PathValue("bucket")
		switch r.Method {
		case http.MethodGet:
			env, err := h.store.EnvBucket(r.Context(), userID, bucket)
			if err != nil {
				writeJSONError(w, http.StatusServiceUnavailable, "user environment storage is unavailable")
				return
			}
			writeUserJSON(w, http.StatusOK, envBucketResponse{Bucket: bucket, Env: env})
		case http.MethodPut:
			h.setBucket(w, r, userID, bucket)
		case http.MethodDelete:
			if err := h.store.DeleteEnvBucket(r.Context(), userID, bucket); err != nil {
				writeJSONError(w, http.StatusServiceUnavailable, "user environment storage is unavailable")
				return
			}
			writeUserJSON(w, http.StatusOK, map[string]string{"bucket": bucket, "status": "deleted"})
		default:
			methodNotAllowed(w, r.Method)
		}
	}))
}

func (h *UserEnvHandlers) setBucket(w http.ResponseWriter, r *http.Request, userID, bucket string) {
	entries, err := decodeEnvBody(r.Body)
	if err != nil {
		writeJSONError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	if detail := validateEnv(entries); detail != "" {
		writeJSONError(w, http.StatusUnprocessableEntity, detail)
		return
	}
	env := make(map[string]string, len(entries))
	for _, entry := range entries {
		env[entry.Name] = entry.Value
	}
	if err := h.store.SetEnvBucket(r.Context(), userID, bucket, env); err != nil {
		writeJSONError(w, http.StatusServiceUnavailable, "user environment storage is unavailable")
		return
	}
	writeUserJSON(w, http.StatusOK, envBucketResponse{Bucket: bucket, Env: env})
}

// envEntry keeps the order the client sent. Validation reports the first
// offending variable, so decoding into a map would make the reported name
// depend on Go's randomized map iteration instead of on the request.
type envEntry struct {
	Name  string
	Value string
}

// decodeEnvBody requires {"env": {...}} with string values. Python's Pydantic
// model produces a list-shaped 422 detail for a malformed body; a string detail
// is used here because the SDK's extractErrorDetail reads either shape and this
// case only occurs when a client is written incorrectly.
func decodeEnvBody(body io.Reader) ([]envEntry, error) {
	var wrapper struct {
		Env json.RawMessage `json:"env"`
	}
	if err := json.NewDecoder(io.LimitReader(body, maxEnvBody)).Decode(&wrapper); err != nil {
		return nil, errors.New("请求体必须是 JSON 对象")
	}
	if len(wrapper.Env) == 0 {
		return nil, errEnvBodyShape
	}
	decoder := json.NewDecoder(bytes.NewReader(wrapper.Env))
	open, err := decoder.Token()
	if err != nil || open != json.Delim('{') {
		return nil, errEnvBodyShape
	}
	var entries []envEntry
	index := map[string]int{}
	for decoder.More() {
		nameToken, err := decoder.Token()
		if err != nil {
			return nil, errEnvBodyShape
		}
		name, ok := nameToken.(string)
		if !ok {
			return nil, errEnvBodyShape
		}
		var value string
		if err := decoder.Decode(&value); err != nil {
			return nil, errEnvBodyShape
		}
		// A repeated key keeps its first position and its last value, which is
		// how Python builds a dict from the same document.
		if at, seen := index[name]; seen {
			entries[at].Value = value
			continue
		}
		index[name] = len(entries)
		entries = append(entries, envEntry{Name: name, Value: value})
	}
	return entries, nil
}

// validateEnv returns the Python detail string for the first problem, or "".
// Lengths count Unicode code points because Python's len() does; counting bytes
// would reject a legitimate multi-byte value well before the documented limit.
func validateEnv(entries []envEntry) string {
	if len(entries) > maxEnvEntries {
		return fmt.Sprintf("env 条目数不能超过 %d", maxEnvEntries)
	}
	for _, entry := range entries {
		if utf8.RuneCountInString(entry.Name) > maxEnvNameLen {
			return fmt.Sprintf("环境变量名超过 %d 字符上限", maxEnvNameLen)
		}
		if !envNamePattern.MatchString(entry.Name) {
			return fmt.Sprintf(
				"非法环境变量名: %s（须以字母或下划线开头，仅含字母、数字、下划线）",
				pythonRepr(entry.Name),
			)
		}
		if utf8.RuneCountInString(entry.Value) > maxEnvValueLen {
			return fmt.Sprintf("环境变量 %s 的值超过 %d 字符上限", entry.Name, maxEnvValueLen)
		}
		if strings.ContainsRune(entry.Value, 0) {
			return fmt.Sprintf("环境变量 %s 的值不能包含 NUL 字节", entry.Name)
		}
	}
	return ""
}

// pythonRepr renders a string the way Python's repr() does, because the illegal
// name message interpolates {name!r}. Quote selection and the common escapes
// are exact. Printability uses Go's unicode.IsPrint, which can disagree with
// Python's str.isprintable() on exotic code points; every name a person
// actually types is printable ASCII, where the two agree.
func pythonRepr(value string) string {
	quote := byte('\'')
	if strings.ContainsRune(value, '\'') && !strings.ContainsRune(value, '"') {
		quote = '"'
	}
	var out strings.Builder
	out.WriteByte(quote)
	for _, r := range value {
		switch {
		case r == rune(quote) || r == '\\':
			out.WriteByte('\\')
			out.WriteRune(r)
		case r == '\n':
			out.WriteString(`\n`)
		case r == '\r':
			out.WriteString(`\r`)
		case r == '\t':
			out.WriteString(`\t`)
		case r == ' ' || unicode.IsPrint(r):
			out.WriteRune(r)
		case r < 0x100:
			fmt.Fprintf(&out, `\x%02x`, r)
		case r < 0x10000:
			fmt.Fprintf(&out, `\u%04x`, r)
		default:
			fmt.Fprintf(&out, `\U%08x`, r)
		}
	}
	out.WriteByte(quote)
	return out.String()
}
