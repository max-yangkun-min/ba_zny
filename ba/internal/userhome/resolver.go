// Package userhome resolves a user's persistent file directory.
//
// A logged-in user is identified here by their OAuth/Casdoor subject. Their
// files live under a different name: the numeric id Blade OS assigns. That
// mapping is the only reason this package exists — every route that touches a
// user's files needs it, and resolving it in more than one place would let the
// answers drift.
//
// Two deployments:
//
//   - Blade OS configured: the id comes from POST /api/v1/internal/resolve-user
//     and the files live in the shared mount (production).
//   - Blade OS absent: the subject is used directly under the local workspace
//     (development and tests). Nothing is invented; the name is sanitised the
//     same way the historical local layout did.
//
// A resolved id is cached for the life of the process. A failed lookup is never
// cached: the historical Python behaviour cached failures for a period, which
// turned one Blade OS timeout into minutes of "user files are not ready" for a
// user whose directory existed all along.
package userhome

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

// DefaultFilesRoot is where Blade OS mounts every user's files in production.
const DefaultFilesRoot = "/opt/box/files/users"

// DefaultTimeout bounds one Blade OS lookup. It matches the Python client.
const DefaultTimeout = 5 * time.Second

var unsafeNameRE = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// Resolver maps an authenticated subject to that user's home directory.
//
// Construct one per process and share it. The cache it keeps is per resolved
// subject and immutable once set, so sharing is safe.
type Resolver struct {
	// FilesRoot is the Blade OS files mount. Only used when OSBaseURL is set.
	FilesRoot string
	// Workspace is the local root used when no Blade OS is configured.
	Workspace string
	// OSBaseURL is BLADE_SERVICE_OS_URL. Empty means local development.
	OSBaseURL *url.URL
	// OSServiceToken is BLADE_OS_SERVICE_TOKEN.
	OSServiceToken   string
	HTTPClient       *http.Client
	retryNotFound    bool
	requireDirectory bool

	mu    sync.Mutex
	osIDs map[string]string
}

// Options configure a Resolver. Empty values fall back to the defaults the
// deployment reads from the environment.
type Options struct {
	FilesRoot        string
	Workspace        string
	OSBaseURL        string
	OSServiceToken   string
	HTTPClient       *http.Client
	RetryNotFound    bool
	RequireDirectory bool
}

// New builds a Resolver, validating the Blade OS URL the same way the history
// path resolver does: no credentials, query or fragment in it, HTTP(S) only.
func New(options Options) (*Resolver, error) {
	root := strings.TrimSpace(options.FilesRoot)
	if root == "" {
		root = DefaultFilesRoot
	}
	var baseURL *url.URL
	if raw := strings.TrimSpace(options.OSBaseURL); raw != "" {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme == "" || parsed.Host == "" {
			return nil, errors.New("invalid Blade OS service URL")
		}
		if parsed.Scheme != "http" && parsed.Scheme != "https" {
			return nil, errors.New("Blade OS service URL must use HTTP(S)")
		}
		if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return nil, errors.New("Blade OS service URL must not contain credentials, query, or fragment")
		}
		parsed.Path = strings.TrimRight(parsed.Path, "/")
		baseURL = parsed
	}
	client := options.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: DefaultTimeout}
	}
	return &Resolver{
		FilesRoot:        filepath.Clean(root),
		Workspace:        strings.TrimSpace(options.Workspace),
		OSBaseURL:        baseURL,
		OSServiceToken:   strings.TrimSpace(options.OSServiceToken),
		HTTPClient:       client,
		retryNotFound:    options.RetryNotFound,
		requireDirectory: options.RequireDirectory,
		osIDs:            make(map[string]string),
	}, nil
}

// UsesBladeOS reports whether this deployment resolves through Blade OS.
func (r *Resolver) UsesBladeOS() bool {
	return r != nil && r.OSBaseURL != nil
}

// Home returns the user's home directory.
//
// The directory is not created and not checked for existence: callers differ on
// whether a missing directory is an error (a route that must read a file) or a
// signal to create it (a first session). Reporting the path is the part they
// share.
func (r *Resolver) Home(ctx context.Context, subject string) (string, error) {
	if r == nil {
		return "", errors.New("user home resolver is unavailable")
	}
	subject = strings.TrimSpace(subject)
	if subject == "" {
		return "", errors.New("user subject is empty")
	}
	osID, err := r.UserID(ctx, subject)
	if err != nil {
		return "", err
	}
	// A capability subject is a delegated session, not an account: Blade OS has
	// no directory for it, and it resolves to itself. Its files stay in the local
	// workspace layout even when Blade OS is configured, matching
	// sessionVersionPathResolver.resolveOwnerVersion and the Python
	// _ensure_user_home. Placing it under FilesRoot would point every anonymous
	// session at a directory that does not exist.
	if r.UsesBladeOS() && sessioncap.SessionID(subject) == "" {
		return filepath.Join(r.FilesRoot, osID), nil
	}
	if r.Workspace == "" {
		return "", errors.New("user home resolver has no workspace for the local layout")
	}
	return filepath.Join(r.Workspace, "users", localName(osID)), nil
}

// UserID maps a subject to the id Blade OS uses for it.
//
// Without Blade OS, and for capability subjects (which are not real users), the
// subject is already the id. That mirrors the Python resolver: a delegated
// session's owner must not be sent to Blade OS as if it were a person.
func (r *Resolver) UserID(ctx context.Context, subject string) (string, error) {
	if r == nil {
		return "", errors.New("user home resolver is unavailable")
	}
	subject = strings.TrimSpace(subject)
	if subject == "" {
		return "", errors.New("user subject is empty")
	}
	if !r.UsesBladeOS() || sessioncap.SessionID(subject) != "" {
		return subject, nil
	}
	if cached, ok := r.cached(subject); ok {
		return cached, nil
	}
	osID, err := r.lookup(ctx, subject)
	if err != nil {
		return "", err
	}
	if r.requireDirectory {
		info, err := os.Stat(filepath.Join(r.FilesRoot, osID))
		if err != nil {
			return "", err
		}
		if !info.IsDir() {
			return "", errors.New("Blade OS user home is not a directory")
		}
	}
	r.store(subject, osID)
	return osID, nil
}

type lookupStatus int

func (s lookupStatus) Error() string { return fmt.Sprintf("Blade OS user lookup returned HTTP %d", s) }

func (r *Resolver) lookup(ctx context.Context, subject string) (string, error) {
	id, err := r.lookupOnce(ctx, subject)
	if !r.retryNotFound {
		return id, err
	}
	for _, delay := range []time.Duration{200 * time.Millisecond, 500 * time.Millisecond} {
		if err != lookupStatus(http.StatusNotFound) {
			break
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", ctx.Err()
		case <-timer.C:
		}
		id, err = r.lookupOnce(ctx, subject)
	}
	return id, err
}

func (r *Resolver) lookupOnce(ctx context.Context, subject string) (string, error) {
	endpoint := *r.OSBaseURL
	endpoint.Path = strings.TrimRight(endpoint.Path, "/") + "/api/v1/internal/resolve-user"
	query := endpoint.Query()
	query.Set("sub", subject)
	endpoint.RawQuery = query.Encode()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return "", errors.New("build Blade OS user lookup request")
	}
	if r.OSServiceToken != "" {
		request.Header.Set("Authorization", "Bearer "+r.OSServiceToken)
	}
	response, err := r.HTTPClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", errors.New("Blade OS user lookup is unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return "", lookupStatus(response.StatusCode)
	}
	var payload struct {
		UserID json.RawMessage `json:"user_id"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&payload); err != nil {
		return "", errors.New("Blade OS user lookup returned invalid JSON")
	}
	return parseID(payload.UserID)
}

// parseID accepts both the string and the number form.
//
// Blade OS has answered with either depending on the deployment, so rejecting
// one of them turns a working install into "user files are not ready". Both are
// then parsed as an unsigned integer: the id must be numeric in the end, because
// it becomes the last segment of a filesystem path. An unvalidated string such as
// "../other-user" would otherwise escape FilesRoot and read another user's
// directory instead of failing.
func parseID(raw json.RawMessage) (string, error) {
	value := strings.TrimSpace(string(raw))
	if value == "" || value == "null" {
		return "", errors.New("Blade OS user lookup returned no user id")
	}
	if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			return "", errors.New("Blade OS user lookup returned an invalid user id")
		}
		value = strings.TrimSpace(text)
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return "", errors.New("Blade OS user lookup returned an invalid user id")
	}
	return strconv.FormatUint(parsed, 10), nil
}

// localName sanitises a user id into a single path segment, matching the
// historical local layout so existing development workspaces keep working.
func localName(userID string) string {
	name := unsafeNameRE.ReplaceAllString(userID, "-")
	name = strings.Trim(name, "/.")
	if name == "" {
		return "anon"
	}
	return name
}

func (r *Resolver) cached(subject string) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id, ok := r.osIDs[subject]
	return id, ok
}

func (r *Resolver) store(subject, osID string) {
	r.mu.Lock()
	r.osIDs[subject] = osID
	r.mu.Unlock()
}
