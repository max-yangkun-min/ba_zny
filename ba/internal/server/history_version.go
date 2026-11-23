package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
)

var localUserHomeSafeRE = regexp.MustCompile(`[^A-Za-z0-9_.-]+`)

var errSessionUserHomeUnavailable = errors.New("Blade OS user lookup is unavailable")

const defaultUserFilesRoot = "/opt/box/files/users"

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

type sessionVersionPathResolver struct {
	reader         sessionOwnerReader
	workspace      string
	userFilesRoot  string
	osBaseURL      *url.URL
	osServiceToken string
	httpClient     *http.Client

	mu          sync.Mutex
	resolvedIDs map[string]string
	retryAfter  map[string]time.Time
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
		httpClient = &http.Client{Timeout: 1500 * time.Millisecond}
	}
	return &sessionVersionPathResolver{
		reader:         reader,
		workspace:      filepath.Clean(workspace),
		userFilesRoot:  filepath.Clean(root),
		osBaseURL:      baseURL,
		osServiceToken: strings.TrimSpace(options.OSServiceToken),
		httpClient:     httpClient,
		resolvedIDs:    make(map[string]string),
		retryAfter:     make(map[string]time.Time),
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
		return "", nil
	}
	ownerID := strings.TrimSpace(*session.UserID)
	if ownerID == "" {
		return "", nil
	}
	return r.resolveOwnerVersion(ctx, sessionID, ownerID)
}

func (r *sessionVersionPathResolver) resolveOwnerVersion(ctx context.Context, sessionID, ownerID string) (string, error) {
	if validSessionID(sessionID) == "" {
		return "", ErrHistorySessionID
	}
	osID, err := r.ResolveUserID(ctx, ownerID)
	if err != nil {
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
	r.mu.Lock()
	osID, cached := r.resolvedIDs[ownerID]
	coolingDown := time.Now().Before(r.retryAfter[ownerID])
	r.mu.Unlock()
	if cached {
		return osID, nil
	}
	if coolingDown {
		return "", errSessionUserHomeUnavailable
	}
	osID, err := r.resolveOSUserID(ctx, ownerID)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil {
		// Another request may have resolved this owner while this one failed.
		if id, ok := r.resolvedIDs[ownerID]; ok {
			return id, nil
		}
		r.retryAfter[ownerID] = time.Now().Add(2 * time.Second)
		return "", fmt.Errorf("%w: %v", errSessionUserHomeUnavailable, err)
	}
	delete(r.retryAfter, ownerID)
	r.resolvedIDs[ownerID] = osID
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

func (r *sessionVersionPathResolver) resolveOSUserID(ctx context.Context, ownerID string) (string, error) {
	// One implementation of the Blade OS lookup lives in internal/userhome;
	// duplicating it here is how the two would start answering differently.
	resolver, err := userhome.New(r.homeOptions())
	if err != nil {
		return "", err
	}
	return resolver.UserID(ctx, ownerID)
}

func (r *sessionVersionPathResolver) homeOptions() userhome.Options {
	return userhome.Options{
		FilesRoot:      r.userFilesRoot,
		Workspace:      r.workspace,
		OSServiceToken: r.osServiceToken,
		HTTPClient:     r.httpClient,
		OSBaseURL: func() string {
			if r.osBaseURL != nil {
				return r.osBaseURL.String()
			}
			return ""
		}(),
	}
}
