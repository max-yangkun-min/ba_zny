package server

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

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

// The Python SessionManager uses this exact replacement rule for its local
// user-home fallback. Keep it here instead of using filepath.Base: an OAuth
// subject is data, not a path component, and replacing separators preserves
// the one-to-one-ish layout without allowing traversal.
var localUserHomeSafeRE = regexp.MustCompile(`[^A-Za-z0-9_.-]+`)

const defaultUserFilesRoot = "/opt/box/files/users"

// sessionOwnerReader is deliberately narrower than sessions.Reader. It keeps
// the resolver independently testable while the production reader remains the
// single source of indexed session ownership.
type sessionOwnerReader interface {
	Get(context.Context, string) (*sessions.Session, error)
}

type sessionVersionResolverOptions struct {
	// UserFilesRoot is the host path corresponding to Blade OS's
	// /opt/box/files/users directory. Production uses defaultUserFilesRoot;
	// tests can point it at a temporary directory.
	UserFilesRoot  string
	OSBaseURL      string
	OSServiceToken string
	HTTPClient     *http.Client
}

// sessionVersionPathResolver maps an indexed session owner to the runtime
// metadata location used by SessionManager.workspace_version_file(). Positive
// Blade OS mappings are cached for the process lifetime, matching the Python
// SessionManager's successful user-home registration cache.
type sessionVersionPathResolver struct {
	reader         sessionOwnerReader
	workspace      string
	userFilesRoot  string
	osBaseURL      *url.URL
	osServiceToken string
	httpClient     *http.Client

	mu          sync.Mutex
	resolvedIDs map[string]string
}

func (r *sessionVersionPathResolver) usesBladeOS() bool {
	return r != nil && r.osBaseURL != nil
}

func newSessionVersionPathResolver(reader sessionOwnerReader, workspace string) (*sessionVersionPathResolver, error) {
	return newSessionVersionPathResolverWithOptions(reader, workspace, sessionVersionResolverOptions{
		UserFilesRoot:  defaultUserFilesRoot,
		OSBaseURL:      strings.TrimSpace(os.Getenv("BLADE_SERVICE_OS_URL")),
		OSServiceToken: strings.TrimSpace(os.Getenv("BLADE_OS_SERVICE_TOKEN")),
	})
}

func newSessionVersionPathResolverWithOptions(
	reader sessionOwnerReader,
	workspace string,
	options sessionVersionResolverOptions,
) (*sessionVersionPathResolver, error) {
	if reader == nil {
		return nil, errors.New("session owner reader is unavailable")
	}
	if strings.TrimSpace(workspace) == "" {
		return nil, errors.New("history workspace is empty")
	}
	root := strings.TrimSpace(options.UserFilesRoot)
	if root == "" {
		root = defaultUserFilesRoot
	}

	var baseURL *url.URL
	if raw := strings.TrimSpace(options.OSBaseURL); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return nil, fmt.Errorf("invalid Blade OS service URL")
		}
		if u.Scheme != "http" && u.Scheme != "https" {
			return nil, fmt.Errorf("Blade OS service URL must use HTTP(S)")
		}
		if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return nil, fmt.Errorf("Blade OS service URL must not contain credentials, query, or fragment")
		}
		u.Path = strings.TrimRight(u.Path, "/")
		baseURL = u
	}
	httpClient := options.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Second}
	}
	return &sessionVersionPathResolver{
		reader:         reader,
		workspace:      filepath.Clean(workspace),
		userFilesRoot:  filepath.Clean(root),
		osBaseURL:      baseURL,
		osServiceToken: strings.TrimSpace(options.OSServiceToken),
		httpClient:     httpClient,
		resolvedIDs:    make(map[string]string),
	}, nil
}

func (r *sessionVersionPathResolver) Resolve(ctx context.Context, sessionID string) (string, error) {
	if r == nil || r.reader == nil {
		return "", errors.New("session version resolver is unavailable")
	}
	if validSessionID(sessionID) == "" {
		return "", ErrHistorySessionID
	}
	session, err := r.reader.Get(ctx, sessionID)
	if err != nil {
		return "", fmt.Errorf("resolve session owner: %w", err)
	}
	if session == nil || session.UserID == nil || *session.UserID == "" {
		// Ownerless sessions use FileHistoryLoader's session-local probes.
		return "", nil
	}
	ownerID := strings.TrimSpace(*session.UserID)
	if ownerID == "" {
		return "", nil
	}
	osID, err := r.ResolveUserID(ctx, ownerID)
	if err != nil {
		// Once Blade OS is configured, silently using the local UUID path
		// could miss the authoritative version file. Fail closed instead.
		return "", err
	}
	userHome := filepath.Join(r.workspace, "users", localUserHomeName(osID))
	if r.osBaseURL != nil && sessioncap.SessionID(ownerID) == "" {
		userHome = filepath.Join(r.userFilesRoot, osID)
	}
	return filepath.Join(userHome, ".blade", "runtime", sessionID, "version"), nil
}

// ResolveUserID maps the authenticated OAuth/Casdoor subject to the numeric
// user id used by Blade OS's persistent files mount.  Local development has no
// Blade OS endpoint and deliberately keeps the historical sanitized workspace
// mapping.  Production callers that resolve a /root workspace or a user home
// must use this method rather than joining the authentication id directly.
func (r *sessionVersionPathResolver) ResolveUserID(ctx context.Context, ownerID string) (string, error) {
	if r == nil {
		return "", errors.New("session user resolver is unavailable")
	}
	ownerID = strings.TrimSpace(ownerID)
	if ownerID == "" {
		return "", errors.New("session owner is empty")
	}
	if r.osBaseURL == nil || sessioncap.SessionID(ownerID) != "" {
		return ownerID, nil
	}
	if osID, ok := r.cachedOSUserID(ownerID); ok {
		return osID, nil
	}
	osID, err := r.resolveOSUserID(ctx, ownerID)
	if err != nil {
		return "", err
	}
	r.cacheOSUserID(ownerID, osID)
	return osID, nil
}

func localUserHomeName(userID string) string {
	name := localUserHomeSafeRE.ReplaceAllString(userID, "-")
	name = strings.Trim(name, "/.")
	if name == "" {
		return "anon"
	}
	return name
}

func (r *sessionVersionPathResolver) cachedOSUserID(ownerID string) (string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id, ok := r.resolvedIDs[ownerID]
	return id, ok
}

func (r *sessionVersionPathResolver) cacheOSUserID(ownerID, osID string) {
	r.mu.Lock()
	r.resolvedIDs[ownerID] = osID
	r.mu.Unlock()
}

func (r *sessionVersionPathResolver) resolveOSUserID(ctx context.Context, ownerID string) (string, error) {
	endpoint := *r.osBaseURL
	endpoint.Path = strings.TrimRight(endpoint.Path, "/") + "/api/v1/internal/resolve-user"
	query := endpoint.Query()
	query.Set("sub", ownerID)
	endpoint.RawQuery = query.Encode()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return "", errors.New("build Blade OS user lookup request")
	}
	if r.osServiceToken != "" {
		request.Header.Set("Authorization", "Bearer "+r.osServiceToken)
	}
	response, err := r.httpClient.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return "", errors.New("Blade OS user lookup is unavailable")
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return "", fmt.Errorf("Blade OS user lookup returned HTTP %d", response.StatusCode)
	}
	var payload struct {
		UserID json.RawMessage `json:"user_id"`
	}
	decoder := json.NewDecoder(io.LimitReader(response.Body, 64<<10))
	if err := decoder.Decode(&payload); err != nil {
		return "", errors.New("Blade OS user lookup returned invalid JSON")
	}
	osID, err := parseOSUserID(payload.UserID)
	if err != nil {
		return "", err
	}
	return osID, nil
}

func parseOSUserID(raw json.RawMessage) (string, error) {
	value := strings.TrimSpace(string(raw))
	if value == "" || value == "null" {
		return "", errors.New("Blade OS user lookup returned no user id")
	}
	if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
		var text string
		if err := json.Unmarshal(raw, &text); err != nil {
			return "", errors.New("Blade OS user lookup returned an invalid user id")
		}
		value = text
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return "", errors.New("Blade OS user lookup returned an invalid user id")
	}
	return strconv.FormatUint(parsed, 10), nil
}
