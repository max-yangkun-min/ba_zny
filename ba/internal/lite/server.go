// Package lite is the server side of the lite chat runtime.
//
// The runtime runs the same execution loop as the sandbox one, against an
// environment that has files but no shell. What differs is where the run spec
// comes from: instead of “prepare_run“'s assembly chain, a lite run is built
// from one session read plus two narrow server calls.
package lite

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// Server implements the loop's server contract for lite sessions.
//
// It answers from the session reader and two narrow HTTP endpoints. It never
// calls prepare_run, because that path resolves a sandbox, syncs a plugin
// registry and assembles a prompt in one long call, and a lite session needs
// none of it.
type Server struct {
	Reader *sessions.Reader
	// BaseURL and Key address the Python service for the two narrow calls.
	BaseURL string
	// GatewayURL addresses the Go internal gateway (e.g. http://127.0.0.1:18021)
	// for Go-side root memory recall when configured.
	GatewayURL string
	Key        []byte
	// HTTP is shared so connections are reused across runs.
	HTTP *http.Client
	// Profiles caches model profiles. A profile depends only on the user and
	// the requested model, so the cache is keyed by both and bounded by a short
	// TTL: credentials rotate, and a stale profile would fail in a way that
	// looks like a model error.
	Profiles *ProfileCache

	mu sync.Mutex
}

// NewServer builds a lite server.
func NewServer(reader *sessions.Reader, baseURL string, key []byte) (*Server, error) {
	if reader == nil {
		return nil, errors.New("lite server requires a session reader")
	}
	if strings.TrimSpace(baseURL) == "" {
		return nil, errors.New("lite server requires a Python service URL")
	}
	return &Server{
		Reader:   reader,
		BaseURL:  strings.TrimRight(baseURL, "/"),
		Key:      key,
		HTTP:     &http.Client{Timeout: 120 * time.Second},
		Profiles: NewProfileCache(5 * time.Minute),
	}, nil
}

// SnapshotSkillFiles is part of the loop's server contract. A lite session has
// no skill snapshot to publish, so there is nothing to do and nothing to fail.
func (s *Server) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	return nil
}

// ValidateSession confirms the session exists and belongs to the user.
func (s *Server) ValidateSession(ctx context.Context, lookup serverapi.Lookup) error {
	_, err := s.session(ctx, lookup)
	return err
}

func (s *Server) session(ctx context.Context, lookup serverapi.Lookup) (sessions.Session, error) {
	session, err := s.Reader.Get(ctx, lookup.SessionID)
	if err != nil {
		return sessions.Session{}, err
	}
	if session == nil {
		return sessions.Session{}, errors.New("session not found")
	}
	if session.UserID == nil || *session.UserID != lookup.UserID {
		// Same answer for "absent" and "someone else's", so a caller cannot use
		// the difference to enumerate session ids.
		return sessions.Session{}, errors.New("session not found")
	}
	return *session, nil
}

// PrepareRun builds the spec for one lite run.
//
// It is the whole point of this package: one session read, one cached profile
// lookup and one context call, instead of the sandbox path's preparation.
func (s *Server) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	session, err := s.session(ctx, lookup)
	if err != nil {
		return serverapi.PreparedRun{}, err
	}
	payload, err := s.context(ctx, lookup)
	if err != nil {
		return serverapi.PreparedRun{}, err
	}
	profile, err := s.profile(ctx, lookup, session)
	if err != nil {
		return serverapi.PreparedRun{}, err
	}

	model := profile.Model
	if session.Model != nil && *session.Model != "" {
		model = *session.Model
	}
	if len(lookup.Input) > 0 {
		var input struct {
			ModelOverride string `json:"model_override"`
		}
		if json.Unmarshal(lookup.Input, &input) == nil && strings.TrimSpace(input.ModelOverride) != "" {
			model = strings.TrimSpace(input.ModelOverride)
		}
	}
	spec := serverapi.RunSpec{
		SessionID:    session.ID,
		UserID:       lookup.UserID,
		SystemPrompt: payload.SystemPrompt,
		Mode:         "executing",
		// The file service binding replaces the sandbox binding. Setting only
		// this one is what makes the run choose the lite environment, and it is
		// why a lite session can never start a container by accident.
		FileServiceSpec: &serverapi.FileServiceSpec{UserID: lookup.UserID, Root: "/"},
		Model:           model,
		Tools:           payload.Tools,
		ToolNames:       payload.ToolNames,
		DisableTools:    payload.DisableTools,
		MaxTurns:        defaultMaxTurns,
		WorkspaceRoot:   "/",
		CWD:             "/",
	}
	if len(payload.Provider) > 0 {
		if err := json.Unmarshal(payload.Provider, &spec.Provider); err != nil {
			return serverapi.PreparedRun{}, fmt.Errorf("decode lite provider: %w", err)
		}
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		return serverapi.PreparedRun{}, fmt.Errorf("encode lite run spec: %w", err)
	}
	spec.Raw = raw
	return serverapi.PreparedRun{
		Spec:       spec,
		Credential: serverapi.Credential{LLMAPIKey: profile.APIKey, LLMAPIBase: profile.BaseURL},
		Env:        map[string]string{},
		Atoms:      payload.Atoms,
	}, nil
}

// GetCredential returns the model credential for a run.
func (s *Server) GetCredential(ctx context.Context, lookup serverapi.Lookup) (serverapi.Credential, error) {
	session, err := s.session(ctx, lookup)
	if err != nil {
		return serverapi.Credential{}, err
	}
	profile, err := s.profile(ctx, lookup, session)
	if err != nil {
		return serverapi.Credential{}, err
	}
	return serverapi.Credential{LLMAPIKey: profile.APIKey}, nil
}

// CommitWorkspaceChange is part of the loop's server contract. A lite session
// has one root and no workspace switching, so there is no change to commit.
func (s *Server) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	return nil
}

const defaultMaxTurns = 100

// contextPayload is the narrow context response.
//
// It carries the tool schemas and the provider snapshot as well as the prompt,
// because all three are decided together in one place on the server. Splitting
// them would let a lite run send tools the prompt does not describe, or use a
// dialect the tool schema was not built for.
type contextPayload struct {
	Atoms             []serverapi.Atom             `json:"atoms"`
	MemoryRecallInput *serverapi.MemoryRecallInput `json:"memory_recall_input"`
	SystemPrompt      string                       `json:"system_prompt"`
	Tools             []json.RawMessage            `json:"tools"`
	ToolNames         map[string]string            `json:"tool_names"`
	Provider          json.RawMessage              `json:"provider"`
	DisableTools      []string                     `json:"disable_tools"`
}

func (s *Server) context(ctx context.Context, lookup serverapi.Lookup) (contextPayload, error) {
	body := map[string]any{"session_id": lookup.SessionID, "user_id": lookup.UserID}
	if strings.TrimSpace(s.GatewayURL) != "" {
		body["root_memory_in_go"] = true
	}
	if lookup.EnvironmentKeys != nil {
		body["environment_keys"] = *lookup.EnvironmentKeys
	}
	var payload contextPayload
	if err := s.post(ctx, "/internal/lite/context", body, &payload); err != nil {
		return contextPayload{}, err
	}
	if payload.MemoryRecallInput != nil && strings.TrimSpace(s.GatewayURL) != "" {
		if client, err := serverapi.New(s.GatewayURL, s.Key); err == nil {
			for i, atom := range payload.Atoms {
				if atom.Name == "memory" {
					payload.Atoms[i] = client.RecallMemory(ctx, lookup.UserID, *payload.MemoryRecallInput, atom)
					break
				}
			}
		}
	}
	if payload.SystemPrompt == "" {
		// An empty prompt means the server answered with something the runner
		// cannot use. Failing here beats starting a run that silently sends no
		// instructions to the model.
		return contextPayload{}, errors.New("lite context returned no system prompt")
	}
	return payload, nil
}

// profilePayload is the narrow profile response.
type profilePayload struct {
	// The field names mirror LLMProfile on the server: backend rather than
	// provider, api_base rather than base_url. A name the profile does not carry
	// would decode as empty and leave the run without a usable endpoint.
	Backend  string `json:"backend"`
	ConfigID string `json:"config_id"`
	Model    string `json:"model"`
	BaseURL  string `json:"base_url"`
	APIKey   string `json:"api_key"`
}

func (s *Server) profile(ctx context.Context, lookup serverapi.Lookup, session sessions.Session) (profilePayload, error) {
	model := ""
	if session.Model != nil {
		model = *session.Model
	}
	key := ProfileKey{UserID: lookup.UserID, Model: model}
	if cached, ok := s.Profiles.Get(key); ok {
		return cached, nil
	}
	body := map[string]any{"user_id": lookup.UserID}
	if model != "" {
		body["model"] = model
	}
	var payload profilePayload
	if err := s.post(ctx, "/internal/lite/profile", body, &payload); err != nil {
		return profilePayload{}, err
	}
	s.Profiles.Put(key, payload)
	return payload, nil
}

func (s *Server) post(ctx context.Context, path string, body any, out any) error {
	encoded, err := json.Marshal(body)
	if err != nil {
		return fmt.Errorf("encode %s request: %w", path, err)
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(encoded))
	if err != nil {
		return fmt.Errorf("build %s request: %w", path, err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", serviceauth.Bearer(s.Key))
	response, err := s.HTTP.Do(request)
	if err != nil {
		return fmt.Errorf("%s unavailable: %w", path, err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message, _ := io.ReadAll(io.LimitReader(response.Body, 4<<10))
		return fmt.Errorf("%s returned HTTP %d: %s", path, response.StatusCode, strings.TrimSpace(string(message)))
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 8<<20)).Decode(out); err != nil {
		return fmt.Errorf("%s returned an invalid response: %w", path, err)
	}
	return nil
}

// ProfileKey identifies one cached profile.
type ProfileKey struct {
	UserID string
	Model  string
}

type profileEntry struct {
	value   profilePayload
	expires time.Time
}

// ProfileCache holds resolved profiles.
//
// The cache saves one server call per message, which matters because it sits on
// the hot path of every turn. It is deliberately small and time-bound rather
// than unbounded: a profile carries a credential, and keeping one longer than a
// credential rotation window would turn a working deployment into intermittent
// authentication failures.
type ProfileCache struct {
	ttl     time.Duration
	mu      sync.Mutex
	entries map[ProfileKey]profileEntry
	now     func() time.Time
}

// NewProfileCache builds a cache with the given entry lifetime.
func NewProfileCache(ttl time.Duration) *ProfileCache {
	return &ProfileCache{ttl: ttl, entries: map[ProfileKey]profileEntry{}, now: time.Now}
}

func (c *ProfileCache) Get(key ProfileKey) (profilePayload, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok || c.now().After(entry.expires) {
		if ok {
			delete(c.entries, key)
		}
		return profilePayload{}, false
	}
	return entry.value, true
}

func (c *ProfileCache) Put(key ProfileKey, value profilePayload) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) > 50000 {
		// The cache is a saving, not a store. Dropping it wholesale under a
		// surge costs extra server calls but never a failed request, which is
		// preferable to growing without bound in a small process.
		c.entries = map[ProfileKey]profileEntry{}
	}
	c.entries[key] = profileEntry{value: value, expires: c.now().Add(c.ttl)}
}
