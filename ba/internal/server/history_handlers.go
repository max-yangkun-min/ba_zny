package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

const (
	DefaultTurnPageSize = 40
	MaxTurnPageSize     = 100
)

var (
	ErrHistorySessionID        = errors.New("invalid session id")
	ErrHistoryCursor           = errors.New("history cursor is no longer valid")
	ErrHistoryEntryNotFound    = errors.New("history entry not found")
	ErrHistoryEntryNotInBranch = errors.New("history entry is not on the current branch")
)

type legacyHistoryError struct {
	sessionID string
}

func (e *legacyHistoryError) Error() string {
	return "session uses a legacy layout and cannot be opened"
}

func (e *legacyHistoryError) Unwrap() error {
	return sessions.ErrLegacySessionLayout
}

// HistorySnapshot is the immutable input captured for one request. Entries
// retain their original order; branch and annotation information is derived
// from the JSONL records by FileHistoryLoader.
type HistorySnapshot struct {
	Entries     []sessions.Entry
	Annotations []sessions.Entry
	// Subagents contains directly-owned child logs loaded by sessions.ReadHistory.
	// They are available to projection/command consumers through AllEntries but
	// are not part of the raw /messages response, which mirrors JsonlHistoryStore.
	Subagents    map[string][]sessions.Entry
	ActiveBranch string
	Branches     []string
	display      *sessions.DisplayHistory
}

func cloneHistorySnapshot(snapshot HistorySnapshot) HistorySnapshot {
	return HistorySnapshot{
		Entries:      append([]sessions.Entry(nil), snapshot.Entries...),
		Annotations:  append([]sessions.Entry(nil), snapshot.Annotations...),
		Subagents:    cloneSubagents(snapshot.Subagents),
		ActiveBranch: snapshot.ActiveBranch,
		Branches:     append([]string(nil), snapshot.Branches...),
	}
}

func (s HistorySnapshot) EntriesWithAnnotations() []sessions.Entry {
	entries := s.allNodeEntries()
	entries = append(entries, s.Annotations...)
	return entries
}

func (s HistorySnapshot) allNodeEntries() []sessions.Entry {
	keys := make([]string, 0, len(s.Subagents))
	for key := range s.Subagents {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	children := make(map[string][]sessions.Entry)
	var extras []sessions.Entry
	rootIDs := make(map[string]bool, len(s.Entries))
	for _, entry := range s.Entries {
		if entry.ID != "" {
			rootIDs[entry.ID] = true
		}
	}
	for _, key := range keys {
		for _, entry := range s.Subagents[key] {
			if entry.ID != "" && rootIDs[entry.ID] {
				continue
			}
			if entry.ParentID == "" {
				extras = append(extras, entry)
				continue
			}
			children[entry.ParentID] = append(children[entry.ParentID], entry)
		}
	}
	entries := make([]sessions.Entry, 0, len(s.Entries)+subagentEntryCount(s.Subagents))
	seen := make(map[string]bool, len(rootIDs))
	var appendEntry func(sessions.Entry)
	appendEntry = func(entry sessions.Entry) {
		if entry.ID != "" {
			if seen[entry.ID] {
				return
			}
			seen[entry.ID] = true
		}
		entries = append(entries, entry)
		for _, child := range children[entry.ID] {
			appendEntry(child)
		}
	}
	for _, entry := range s.Entries {
		appendEntry(entry)
	}
	for _, entry := range extras {
		appendEntry(entry)
	}
	return entries
}

func subagentEntryCount(groups map[string][]sessions.Entry) int {
	total := 0
	for _, entries := range groups {
		total += len(entries)
	}
	return total
}

func cloneSubagents(groups map[string][]sessions.Entry) map[string][]sessions.Entry {
	if len(groups) == 0 {
		return nil
	}
	result := make(map[string][]sessions.Entry, len(groups))
	for key, entries := range groups {
		result[key] = append([]sessions.Entry(nil), entries...)
	}
	return result
}

func entriesToMaps(entries []sessions.Entry) ([]map[string]any, error) {
	result := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		value, err := entryMap(entry)
		if err != nil {
			return nil, err
		}
		result = append(result, value)
	}
	return result, nil
}

// HistoryLoader is intentionally small so fixture tests do not need a live
// database or a session manager. A production loader should capture one
// snapshot per request, not cache it across requests.
type HistoryLoader interface {
	Load(context.Context, string) (HistorySnapshot, error)
}

// RootHistoryLoader is implemented by file-backed loaders that can avoid
// opening directly-owned child logs.  The raw messages/history endpoints only
// expose root entries, so an unrelated corrupt child file must not turn those
// reads into a 500.  Projection consumers continue to use HistoryLoader.Load
// so child continuation data remains available to turns.
type RootHistoryLoader interface {
	LoadRoot(context.Context, string) (HistorySnapshot, error)
}

type workspaceVersionLoader interface {
	WorkspaceVersion(context.Context, string) error
}

type runResultLoader interface {
	RunResult(context.Context, string, string) (*sessions.Entry, error)
}

type toolBridgeHistoryLoader interface {
	ReadRootToolBridgeEntries(context.Context, string) ([]sessions.Entry, bool, error)
}

type messageHistoryLoader interface {
	ReadMessages(context.Context, string, sessions.MessageHistoryQuery, bool, func(sessions.Entry, bool) ([]byte, error)) ([][]byte, error)
}

// FileHistoryLoader reads the modern workspace layout:
// <workspace>/<session-id>/.blade/history/session.jsonl.
type FileHistoryLoader struct {
	Workspace           string
	Projection          *sessions.HistoryProjection
	RuntimeRoot         string
	VersionPathResolver func(context.Context, string) (string, error)
	// SessionIndex is optional for fixture callers.  Production supplies the
	// shared sessions reader so an indexed row whose on-disk directory vanished
	// can retain the legacy 410 response instead of being reported as 404.
	SessionIndex sessionOwnerReader
}

const currentWorkspaceVersion = 1

func NewFileHistoryLoader(workspace string) FileHistoryLoader {
	return FileHistoryLoader{Workspace: workspace}
}

// WithRuntimeRoot supplies the user-home root used by sessions whose runtime
// metadata is stored outside the session workspace tree.
func (l FileHistoryLoader) WithRuntimeRoot(runtimeRoot string) FileHistoryLoader {
	l.RuntimeRoot = runtimeRoot
	return l
}

// WithVersionPathResolver resolves the authoritative version file per session
// (for example by looking up the indexed owner and its user-home runtime root).
func (l FileHistoryLoader) WithVersionPathResolver(resolver func(context.Context, string) (string, error)) FileHistoryLoader {
	l.VersionPathResolver = resolver
	return l
}

func (l FileHistoryLoader) WithSessionIndex(index sessionOwnerReader) FileHistoryLoader {
	l.SessionIndex = index
	return l
}

func (l FileHistoryLoader) Load(ctx context.Context, sessionID string) (HistorySnapshot, error) {
	return l.load(ctx, sessionID, true)
}

func (l FileHistoryLoader) LoadRoot(ctx context.Context, sessionID string) (HistorySnapshot, error) {
	return l.load(ctx, sessionID, false)
}

func (l FileHistoryLoader) LoadDisplayHistory(ctx context.Context, id string) (HistorySnapshot, error) {
	if _, err := historyRoot(l.Workspace, id); err != nil {
		return HistorySnapshot{}, err
	}
	history, err := sessions.ReadRootDisplayHistoryAt(ctx, l.Workspace, id)
	if err != nil {
		return HistorySnapshot{}, l.mapReadError(ctx, id, err)
	}
	return snapshotFromEntries(history.Entries), nil
}

func (l FileHistoryLoader) load(ctx context.Context, sessionID string, includeSubagents bool, indexOnly ...bool) (HistorySnapshot, error) {
	_, err := historyRoot(l.Workspace, sessionID)
	if err != nil {
		return HistorySnapshot{}, err
	}
	var history sessions.History
	if includeSubagents {
		if len(indexOnly) > 0 && indexOnly[0] {
			history, err = sessions.ReadTurnIndexHistoryAt(l.Workspace, sessionID)
		} else {
			history, err = sessions.ReadHistoryAt(l.Workspace, sessionID)
		}
	} else {
		history, err = sessions.ReadRootHistoryAt(l.Workspace, sessionID)
	}
	if err != nil {
		return HistorySnapshot{}, l.mapReadError(ctx, sessionID, err)
	}
	snapshot := snapshotFromEntries(history.Entries)
	snapshot.Subagents = cloneSubagents(history.Subagents)
	return snapshot, nil
}

func (l FileHistoryLoader) RunResult(ctx context.Context, sessionID, runID string) (*sessions.Entry, error) {
	if _, err := historyRoot(l.Workspace, sessionID); err != nil {
		return nil, err
	}
	entry, err := l.Projection.ReadRunResult(ctx, l.Workspace, sessionID, runID)
	if err != nil {
		return nil, l.mapReadError(ctx, sessionID, err)
	}
	return entry, nil
}

func (l FileHistoryLoader) ReadRootToolBridgeEntries(ctx context.Context, sessionID string) ([]sessions.Entry, bool, error) {
	if _, err := historyRoot(l.Workspace, sessionID); err != nil {
		return nil, false, err
	}
	entries, fallback, err := l.Projection.ReadRootToolBridgeEntries(ctx, l.Workspace, sessionID)
	if err != nil {
		return nil, false, l.mapReadError(ctx, sessionID, err)
	}
	return entries, fallback, nil
}

func (l FileHistoryLoader) ReadMessages(ctx context.Context, sessionID string, query sessions.MessageHistoryQuery, owner bool, encode func(sessions.Entry, bool) ([]byte, error)) ([][]byte, error) {
	response, err := l.Projection.ReadMessages(ctx, l.Workspace, sessionID, query, owner, encode)
	if err != nil && ctx.Err() == nil {
		err = l.mapReadError(ctx, sessionID, err)
	}
	return response, err
}

func (l FileHistoryLoader) ReadHistoryPage(ctx context.Context, id string, offset, limit int, encode func(sessions.Entry, json.Number) ([]byte, error)) ([][]byte, int, error) {
	nodes, total, err := l.Projection.ReadHistoryPage(ctx, l.Workspace, id, offset, limit, encode)
	if err != nil && ctx.Err() == nil {
		err = l.mapReadError(ctx, id, err)
	}
	return nodes, total, err
}

func (l FileHistoryLoader) mapReadError(ctx context.Context, sessionID string, err error) error {
	if errors.Is(err, os.ErrNotExist) && l.SessionIndex != nil {
		indexed, indexErr := l.SessionIndex.Get(ctx, sessionID)
		if indexErr != nil {
			return fmt.Errorf("check indexed session: %w", indexErr)
		}
		if indexed != nil {
			return &legacyHistoryError{sessionID: sessionID}
		}
	}
	if errors.Is(err, sessions.ErrPathOutsideRoot) {
		return ErrHistorySessionID
	}
	if errors.Is(err, sessions.ErrLegacySessionLayout) {
		return &legacyHistoryError{sessionID: sessionID}
	}
	return err
}

func (l FileHistoryLoader) WorkspaceVersion(ctx context.Context, sessionID string) error {
	root, err := historyRoot(l.Workspace, sessionID)
	if err != nil {
		return err
	}
	if err := l.requireModernLayout(ctx, root, sessionID); err != nil {
		return err
	}
	paths := []string{
		filepath.Join(filepath.Dir(root), "version"),
		filepath.Join(filepath.Dir(filepath.Dir(root)), ".runtime", "version"),
	}
	if l.VersionPathResolver != nil {
		resolved, err := l.VersionPathResolver(ctx, sessionID)
		if err != nil {
			return err
		}
		if resolved != "" {
			paths = []string{resolved}
		}
	}
	if l.RuntimeRoot != "" {
		paths = append(paths, filepath.Join(l.RuntimeRoot, ".blade", "runtime", sessionID, "version"))
	} else {
		paths = append(paths, filepath.Join(l.Workspace, ".blade", "runtime", sessionID, "version"))
	}
	for _, versionPath := range paths {
		data, readErr := os.ReadFile(versionPath)
		if errors.Is(readErr, os.ErrNotExist) {
			continue
		}
		if readErr != nil {
			return readErr
		}
		version, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))
		if parseErr == nil && version > currentWorkspaceVersion {
			return fmt.Errorf("%w: version=%d (supported %d)", sessions.ErrWorkspaceVersionTooNew, version, currentWorkspaceVersion)
		}
	}
	return nil
}

func (l FileHistoryLoader) requireModernLayout(ctx context.Context, historyPath, sessionID string) error {
	sessionRoot := filepath.Dir(filepath.Dir(historyPath))
	info, err := os.Lstat(sessionRoot)
	if errors.Is(err, os.ErrNotExist) {
		if l.SessionIndex != nil {
			indexed, indexErr := l.SessionIndex.Get(ctx, sessionID)
			if indexErr != nil {
				return fmt.Errorf("check indexed session: %w", indexErr)
			}
			if indexed != nil {
				return &legacyHistoryError{sessionID: sessionID}
			}
		}
		return os.ErrNotExist
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return sessions.ErrSymlink
	}
	if !info.IsDir() {
		return &legacyHistoryError{sessionID: sessionID}
	}
	for _, name := range []string{"workspace", ".blade"} {
		component, componentErr := os.Lstat(filepath.Join(sessionRoot, name))
		if errors.Is(componentErr, os.ErrNotExist) {
			return &legacyHistoryError{sessionID: sessionID}
		}
		if componentErr != nil {
			return componentErr
		}
		if component.Mode()&os.ModeSymlink != 0 {
			return sessions.ErrSymlink
		}
		if !component.IsDir() {
			return &legacyHistoryError{sessionID: sessionID}
		}
	}
	return nil
}

// HistoryProjector is the only projection dependency of the handlers. The
// eventual Go ProjectionBuilder can be adapted with ProjectorFunc without
// changing the HTTP contract.
type HistoryProjector interface {
	ProjectHistory(context.Context, []map[string]any, []map[string]any, string, bool) ([]projections.TurnProjection, error)
}

// SnapshotHistoryProjector is an optional fast path for projectors that can
// consume the immutable file snapshot directly. A plain HistoryProjector is
// intentionally kept as the compatibility contract for fixture/custom
// projectors; the snapshot form is needed by the production BuilderProjector
// because flattening to a pre-filtered slice loses rootless subagent entries.
type SnapshotHistoryProjector interface {
	ProjectHistorySnapshot(context.Context, HistorySnapshot, bool) ([]projections.TurnProjection, error)
}

// ProjectorFunc adapts an ordinary function to HistoryProjector.
// HistoryBuilder is the narrow portion of the projection builder needed by
// this package.  A builder is stateful (sequence counters, synthetic IDs and
// live reducer maps), so it must never be shared by concurrent history
// requests.
type HistoryBuilder interface {
	ProjectHistory(projections.HistoryInput) ([]projections.TurnProjection, error)
}

// BuilderProjector creates one fresh HistoryBuilder for every request.  The
// factory is kept as a closure rather than storing a concrete builder so a
// caller cannot accidentally reuse mutable reducer state across sessions.
type BuilderProjector struct {
	newBuilder          func() HistoryBuilder
	supportsDisplayRefs bool
}

// NewBuilderProjectorFactory only accepts factories for mutable builder pointers.
func NewBuilderProjectorFactory[T any, Builder interface {
	*T
	HistoryBuilder
}](factory func() Builder) (BuilderProjector, error) {
	if factory == nil {
		return BuilderProjector{}, errors.New("projection builder factory is required")
	}
	var builderType Builder
	_, supportsDisplayRefs := any(builderType).(*projections.ProjectionBuilder)
	return BuilderProjector{
		supportsDisplayRefs: supportsDisplayRefs,
		newBuilder: func() HistoryBuilder {
			builder := factory()
			if builder == nil {
				return nil
			}
			return builder
		},
	}, nil
}

func (p BuilderProjector) ProjectHistory(_ context.Context, entries, annotations []map[string]any, _ string, _ bool) ([]projections.TurnProjection, error) {
	if p.newBuilder == nil {
		return nil, errors.New("projection builder factory is required")
	}
	builder := p.newBuilder()
	if builder == nil {
		return nil, errors.New("projection builder factory returned nil")
	}
	return builder.ProjectHistory(projections.HistoryInput{
		Entries: cloneEntryMaps(entries), Annotations: cloneEntryMaps(annotations), BranchSelected: true,
	})
}

// ProjectHistorySnapshot preserves the distinction between a selected root
// branch and the complete append-only history. The ordinary ProjectHistory
// adapter receives one already-visible slice for backwards compatibility;
// using it for file-backed sessions would drop a rootless child log before the
// builder can associate it with its fork marker (or reject it after rewind).
func (p BuilderProjector) ProjectHistorySnapshot(_ context.Context, snapshot HistorySnapshot, includeContext bool) ([]projections.TurnProjection, error) {
	if p.newBuilder == nil {
		return nil, errors.New("projection builder factory is required")
	}
	builder := p.newBuilder()
	if builder == nil {
		return nil, errors.New("projection builder factory returned nil")
	}
	store, err := snapshotHistoryInput(snapshot, includeContext)
	if err != nil {
		return nil, err
	}
	return builder.ProjectHistory(store)
}

func snapshotHistoryInput(snapshot HistorySnapshot, includeContext bool) (projections.HistoryInput, error) {
	if display := snapshot.display; display != nil {
		entries := make([]sessions.Entry, 0, len(display.Entries))
		for _, entry := range display.Entries {
			entries = append(entries, displayHistoryEntry(entry))
		}
		entryMaps, err := entriesToMaps(entries)
		if err != nil {
			return projections.HistoryInput{}, err
		}
		annotations, err := entriesToMaps(display.Annotations)
		if err != nil {
			return projections.HistoryInput{}, err
		}
		redactEntryMaps(entryMaps, includeContext)
		redactEntryMaps(annotations, includeContext)
		controls := make([]map[string]any, 0, len(display.RunControls))
		for _, control := range display.RunControls {
			record, err := entryMap(displayHistoryEntry(control))
			if err != nil {
				return projections.HistoryInput{}, err
			}
			controls = append(controls, record)
		}
		return projections.HistoryInput{Entries: entryMaps, RunControls: controls, Annotations: annotations, BranchSelected: true, SequenceOffset: display.SequenceOffset}, nil
	}
	snapshot = cloneHistorySnapshot(snapshot)
	for i, entry := range snapshot.Entries {
		snapshot.Entries[i] = displayHistoryEntry(entry)
	}
	for key, entries := range snapshot.Subagents {
		for i, entry := range entries {
			snapshot.Subagents[key][i] = displayHistoryEntry(entry)
		}
	}
	// Decode a root node once for both the selected branch and the complete
	// history. Copy the selected branch before handing both views to the reducer.
	type decodedEntry struct {
		entry sessions.Entry
		value map[string]any
	}
	decoded := make(map[string]decodedEntry, len(snapshot.Entries))
	decode := func(entries []sessions.Entry) ([]map[string]any, error) {
		values := make([]map[string]any, 0, len(entries))
		for _, entry := range entries {
			cached, ok := decoded[entry.ID]
			if !ok || entry.ID == "" || !reflect.DeepEqual(cached.entry, entry) {
				value, err := entryMap(entry)
				if err != nil {
					return nil, err
				}
				redactContext(value, includeContext)
				cached = decodedEntry{entry: entry, value: value}
				if entry.ID != "" {
					decoded[entry.ID] = cached
				}
			}
			values = append(values, cached.value)
		}
		return values, nil
	}
	if _, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch); err != nil {
		return projections.HistoryInput{}, err
	}
	history := sessions.HistoryFromEntries(snapshot.Entries)
	history.ActiveBranch = snapshot.ActiveBranch
	primary, err := decode(sessions.AnswerBranchEntries(history))
	if err != nil {
		return projections.HistoryInput{}, err
	}
	all, err := decode(snapshot.allNodeEntries())
	if err != nil {
		return projections.HistoryInput{}, err
	}
	annotations, err := entriesToMaps(snapshot.Annotations)
	if err != nil {
		return projections.HistoryInput{}, err
	}
	// Ordinary reloads retain legacy unlinked children. A persisted branch
	// boundary restricts child continuations to the selected root branch.
	branchSelected := false
	for _, entry := range snapshot.Entries {
		if entry.Kind == "rewind_marker" || (entry.ActivateBranch != nil && !*entry.ActivateBranch) {
			branchSelected = true
			break
		}
	}
	return projections.HistoryInput{
		Entries: cloneEntryMaps(primary), AllEntries: all, Annotations: annotations, BranchSelected: branchSelected,
		ActiveQuestions: sessions.ActiveQuestions(history),
	}, nil
}

func redactEntryMaps(entries []map[string]any, includeContext bool) {
	for _, entry := range entries {
		redactContext(entry, includeContext)
	}
}

func cloneEntryMaps(entries []map[string]any) []map[string]any {
	result := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		result = append(result, cloneAnyMap(entry))
	}
	return result
}

func cloneAnyMap(value map[string]any) map[string]any {
	if value == nil {
		return nil
	}
	result := make(map[string]any, len(value))
	for key, item := range value {
		result[key] = cloneAny(item)
	}
	return result
}

func cloneAny(value any) any {
	switch item := value.(type) {
	case map[string]any:
		return cloneAnyMap(item)
	case []any:
		result := make([]any, len(item))
		for i, child := range item {
			result[i] = cloneAny(child)
		}
		return result
	default:
		return value
	}
}

// ModeResolver computes the mode from the same branch snapshot used for the
// page. It is separate from projection so a partial page can never influence
// current_mode.
type ModeResolver interface {
	ResolveMode(context.Context, []sessions.Entry, string) (string, error)
}

// HistoryHandler implements the three read endpoints from #2214. It does not
// perform ACL itself; production callers wrap each method with
// auth.RequireReadableSession. The authenticated owner is read from context
// solely to redact private Context content for shared viewers.
type projectedTurnPage func(HistorySnapshot, []projections.TurnProjection) (SessionTurnsPage, error)

type HistoryHandler struct {
	sharedTurns func(context.Context, string, bool, *string, int, projectedTurnPage) (SessionTurnsPage, error)
	loader      HistoryLoader
	projector   HistoryProjector
	mode        ModeResolver
	// Auth and Database are optional so the pure handlers remain easy to test.
	// Production route wiring should set both and use the Handler accessors
	// below; those accessors apply the same RequireReadableSession middleware
	// as the Python route.
	Auth     *auth.Client
	Database *sql.DB
}

func NewHistoryHandler(loader HistoryLoader, projector HistoryProjector) (*HistoryHandler, error) {
	if loader == nil {
		return nil, errors.New("history loader is required")
	}
	if projector == nil {
		projector, _ = NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
			return projections.NewBuilder(projections.BuilderOptions{})
		})
	}
	return &HistoryHandler{
		loader:    loader,
		projector: projector,
		mode:      BasicModeResolver{},
	}, nil
}

func (h *HistoryHandler) WithModeResolver(mode ModeResolver) *HistoryHandler {
	if mode != nil {
		h.mode = mode
	}
	return h
}

func (h *HistoryHandler) WithReadableSessionAuth(client *auth.Client, database *sql.DB) *HistoryHandler {
	h.Auth = client
	h.Database = database
	return h
}

// MessagesHandler, HistoryHandler, TurnsHandler and TurnCommandsHandler are
// the route-facing forms.  The method forms (Messages, History, Turns and
// TurnCommands) intentionally remain unwrapped for fixture tests and for
// callers that already applied authentication at a higher router layer.
func (h *HistoryHandler) MessagesHandler() http.Handler {
	return h.readable(http.HandlerFunc(h.Messages))
}

func (h *HistoryHandler) HistoryHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("request_id") && h != nil && h.Auth != nil && h.Database != nil {
			auth.RequireOwnedSession(h.Auth, h.Database, http.HandlerFunc(h.RequestEvidence)).ServeHTTP(w, r)
			return
		}
		h.readable(http.HandlerFunc(h.History)).ServeHTTP(w, r)
	})
}

func (h *HistoryHandler) TurnsHandler() http.Handler {
	return h.readable(http.HandlerFunc(h.Turns))
}

func (h *HistoryHandler) TurnCommandsHandler() http.Handler {
	return h.readable(http.HandlerFunc(h.TurnCommands))
}

func (h *HistoryHandler) readable(next http.Handler) http.Handler {
	if h == nil || h.Auth == nil || h.Database == nil || next == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			writeHistoryJSON(w, http.StatusInternalServerError, map[string]string{
				"detail": "history authorization is unavailable",
			})
		})
	}
	return auth.RequireReadableSession(h.Auth, h.Database, next)
}

// RunResultHandler exposes durable outcomes only to the session owner.
func (h *HistoryHandler) RunResultHandler() http.Handler {
	return auth.RequireOwnedSession(h.Auth, h.Database, http.HandlerFunc(h.RunResult))
}

// RunResult is independent of the active branch and of any newer execution.
func (h *HistoryHandler) RunResult(w http.ResponseWriter, r *http.Request) {
	runID := r.PathValue("run_id")
	if fast, ok := h.loader.(runResultLoader); ok {
		sessionID := sessionIDFromRequest(r)
		if sessionID == "" {
			writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "invalid session id"})
			return
		}
		entry, err := fast.RunResult(r.Context(), sessionID, runID)
		if err != nil {
			historyError(w, err)
			return
		}
		if runID == "" {
			writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "invalid run id"})
			return
		}
		if entry == nil {
			writeHistoryJSON(w, http.StatusOK, nil)
			return
		}
		result, err := projectRunResult(*entry)
		if err != nil {
			historyError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
		return
	}
	snapshot, ok := h.load(w, r)
	if !ok {
		return
	}
	if runID == "" {
		writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "invalid run id"})
		return
	}
	for i := len(snapshot.Entries) - 1; i >= 0; i-- {
		entry := snapshot.Entries[i]
		if entry.Kind != "run_end" {
			continue
		}
		var id string
		if err := json.Unmarshal(entry.Extra["run_id"], &id); err != nil || id != runID {
			continue
		}
		result, err := projectRunResult(entry)
		if err != nil {
			historyError(w, err)
			return
		}
		writeHistoryJSON(w, http.StatusOK, result)
		return
	}
	writeHistoryJSON(w, http.StatusOK, nil)
}

func projectRunResult(entry sessions.Entry) (map[string]any, error) {
	value, err := entryMap(entry)
	if err != nil {
		return nil, err
	}
	// Do not expose frozen inputs, workspace paths or internal control fields.
	result := map[string]any{}
	for _, key := range []string{"kind", "run_id", "status", "output", "error", "structured_result", "pre_llm_rejected"} {
		if field, exists := value[key]; exists {
			result[key] = field
		}
	}
	return result, nil
}

// Messages serves GET /api/sessions/{session_id}/messages.
func (h *HistoryHandler) Messages(w http.ResponseWriter, r *http.Request) {
	inputRunID, hasInputRunID := queryValue(r, "input_run_id")
	if hasInputRunID && !textWithin(inputRunID, 1, 128) {
		writeHistoryInvalidQueryError(w, "input_run_id must contain 1 to 128 characters")
		return
	}
	toolCallID, hasToolCallID := queryValue(r, "tool_call_id")
	if hasToolCallID && !textWithin(toolCallID, 1, 128) {
		writeHistoryInvalidQueryError(w, "tool_call_id must contain 1 to 128 characters")
		return
	}
	scope, hasScope := queryValue(r, "scope")
	if hasScope && (scope != "inputs" || hasInputRunID || hasToolCallID) {
		writeHistoryInvalidQueryError(w, "scope must be inputs and cannot be combined with input_run_id or tool_call_id")
		return
	}
	ctx := r.Context()
	if ctx.Err() != nil {
		return
	}
	sessionID := sessionIDFromRequest(r)
	if checker, ok := h.loader.(workspaceVersionLoader); ok {
		if err := checker.WorkspaceVersion(r.Context(), sessionID); err != nil {
			historyError(w, err)
			return
		}
	}
	includeContext := ownerMayReadContext(r)
	encode := func(entry sessions.Entry, recovery bool) ([]byte, error) {
		if recovery {
			entry = displayHistoryEntry(entry)
		}
		return encodeHistoryMessage(entry, includeContext)
	}
	if loader, ok := h.loader.(messageHistoryLoader); ok {
		if sessionID == "" {
			writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "invalid session id"})
			return
		}
		response, err := loader.ReadMessages(ctx, sessionID, sessions.MessageHistoryQuery{
			RunID: inputRunID, ToolCallID: toolCallID, Inputs: hasScope,
		}, includeContext, encode)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			historyError(w, err)
			return
		}
		writeMessageResponse(ctx, w, response)
		return
	}
	snapshot, ok := h.load(w, r)
	if !ok {
		return
	}
	entries, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
	if err != nil {
		historyError(w, err)
		return
	}
	annotations := snapshot.Annotations
	if hasInputRunID || hasToolCallID {
		entries, annotations = filterMessageEntries(entries, annotations, inputRunID, hasInputRunID, toolCallID, hasToolCallID)
	}
	// A continuation has no new user input. Expose only its safe, gateway-owned
	// predecessor on an exact execution lookup; frozen run specs stay private.
	if hasInputRunID && !hasToolCallID {
		for _, entry := range snapshot.Entries {
			if entry.Kind == "run_start" && rawExtraString(entry, "run_id") == inputRunID && rawExtraString(entry, "model_recovery_from") != "" {
				entries = append(entries, displayHistoryEntry(entry))
			}
		}
	}
	if hasScope {
		entries = slices.DeleteFunc(entries, func(entry sessions.Entry) bool {
			var message struct {
				Role string `json:"role"`
			}
			return entry.Kind != "ask_user_answer" && (entry.Kind != "message" || json.Unmarshal(entry.Message, &message) != nil || message.Role != "user")
		})
		annotations = nil
		for _, entry := range snapshot.Entries {
			if entry.Kind == "run_start" && rawExtraString(entry, "model_recovery_from") != "" {
				entries = append(entries, displayHistoryEntry(entry))
			}
		}
	}
	payload := make([][]byte, 0, len(entries)+len(annotations))
	for _, group := range [][]sessions.Entry{entries, annotations} {
		for _, entry := range group {
			if ctx.Err() != nil {
				return
			}
			data, err := encode(entry, false)
			if err != nil {
				historyError(w, err)
				return
			}
			payload = append(payload, data)
		}
	}
	writeMessageResponse(ctx, w, payload)
}

func encodeHistoryMessage(entry sessions.Entry, includeContext bool) ([]byte, error) {
	// Guest responses also redact plan updates and plan tool arguments.
	if entry.Kind == "context" || !includeContext && (entry.Kind == "plan_update" || entry.Kind == "message" && messageMayContainPlanCall(entry.Message)) {
		value, err := entryMap(entry)
		if err != nil {
			return nil, err
		}
		redactContext(value, includeContext)
		return json.Marshal(value)
	}
	data, err := entry.MarshalJSON()
	if err == nil && !utf8.Valid(data) {
		err = errors.New("history entry is not valid UTF-8")
	}
	return data, err
}

func messageMayContainPlanCall(message json.RawMessage) bool {
	var fields map[string]json.RawMessage
	// The literal check avoids scanning large inline tool output again. Escaped
	// field names still need the same JSON inspection as ordinary names.
	if !bytes.Contains(message, []byte(`"tool_calls"`)) && !bytes.ContainsRune(message, '\\') {
		return false
	}
	if json.Unmarshal(message, &fields) != nil {
		return true
	}
	return len(fields["tool_calls"]) > 0
}

func writeMessageResponse(ctx context.Context, w http.ResponseWriter, entries [][]byte) {
	if ctx.Err() != nil {
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if _, err := io.WriteString(w, "["); err != nil {
		return
	}
	for i, entry := range entries {
		if ctx.Err() != nil {
			return
		}
		if i > 0 {
			if _, err := io.WriteString(w, ","); err != nil {
				return
			}
		}
		for len(entry) > 0 {
			if ctx.Err() != nil {
				return
			}
			n := min(len(entry), 64<<10)
			if _, err := w.Write(entry[:n]); err != nil {
				return
			}
			entry = entry[n:]
		}
	}
	if ctx.Err() == nil {
		_, _ = io.WriteString(w, "]\n")
	}
}

func filterMessageEntries(entries, annotations []sessions.Entry, inputRunID string, hasInputRunID bool, toolCallID string, hasToolCallID bool) ([]sessions.Entry, []sessions.Entry) {
	if hasInputRunID {
		filteredEntries := make([]sessions.Entry, 0)
		for _, entry := range entries {
			if rawExtraString(entry, "input_run_id") == inputRunID || rawExtraString(entry, "run_id") == inputRunID {
				filteredEntries = append(filteredEntries, entry)
			}
		}
		filteredAnnotations := make([]sessions.Entry, 0)
		for _, entry := range annotations {
			if rawExtraString(entry, "run_id") == inputRunID || rawExtraString(entry, "input_run_id") == inputRunID {
				filteredAnnotations = append(filteredAnnotations, entry)
			}
		}
		entries = filteredEntries
		annotations = filteredAnnotations
	}
	if hasToolCallID {
		matchedRuns := make(map[string]bool)
		for _, entry := range entries {
			if messageReferencesToolCall(entry.Message, toolCallID) {
				if run := rawExtraString(entry, "input_run_id"); run != "" {
					matchedRuns[run] = true
				}
			}
		}
		filteredEntries := make([]sessions.Entry, 0)
		for _, entry := range entries {
			if messageReferencesToolCall(entry.Message, toolCallID) || entryDataReferencesToolCall(entry, toolCallID, matchedRuns) {
				filteredEntries = append(filteredEntries, entry)
			}
		}
		filteredAnnotations := make([]sessions.Entry, 0)
		for _, entry := range annotations {
			if entryDataReferencesToolCall(entry, toolCallID, matchedRuns) {
				filteredAnnotations = append(filteredAnnotations, entry)
			}
		}
		entries = filteredEntries
		annotations = filteredAnnotations
	}
	return entries, annotations
}

func rawExtraString(entry sessions.Entry, key string) string {
	raw, ok := entry.Extra[key]
	if !ok || len(raw) == 0 {
		return ""
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return ""
	}
	return value
}

func messageReferencesToolCall(raw json.RawMessage, toolCallID string) bool {
	if len(raw) == 0 {
		return false
	}
	var msg struct {
		ToolCallID string `json:"tool_call_id"`
		ToolCalls  []struct {
			ID string `json:"id"`
		} `json:"tool_calls"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	if msg.ToolCallID == toolCallID {
		return true
	}
	for _, call := range msg.ToolCalls {
		if call.ID == toolCallID {
			return true
		}
	}
	return false
}

func entryDataReferencesToolCall(entry sessions.Entry, toolCallID string, matchedRuns map[string]bool) bool {
	if entry.Kind == "ask_user_answer" {
		if run := rawExtraString(entry, "run_id"); run != "" && matchedRuns[run] {
			return true
		}
	}
	raw, ok := entry.Extra["data"]
	if !ok || len(raw) == 0 {
		return false
	}
	var data struct {
		ToolCallID string `json:"tool_call_id"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		return false
	}
	return data.ToolCallID == toolCallID
}

// HistoricalCommand mirrors Python's HistoricalCommand model.  No fields use
// omitempty: Pydantic emits null defaults and clients rely on the stable shape.
type HistoricalCommand struct {
	DeliveryID string  `json:"delivery_id"`
	ToolCallID *string `json:"tool_call_id"`
	Action     string  `json:"action"`
	Payload    any     `json:"payload"`
}

// TurnCommands serves GET /api/sessions/{session_id}/turn-commands.
func (h *HistoryHandler) TurnCommands(w http.ResponseWriter, r *http.Request) {
	id := sessionIDFromRequest(r)
	if id == "" {
		historyError(w, ErrHistorySessionID)
		return
	}
	var entries []sessions.Entry
	fallback := true
	if loader, ok := h.loader.(toolBridgeHistoryLoader); ok {
		var err error
		entries, fallback, err = loader.ReadRootToolBridgeEntries(r.Context(), id)
		if r.Context().Err() != nil {
			return
		}
		if errors.Is(err, sessions.ErrLegacySessionLayout) {
			writeHistoryJSON(w, http.StatusOK, []HistoricalCommand{})
			return
		}
		if err != nil {
			historyError(w, err)
			return
		}
	}
	if fallback {
		snapshot, ok := h.loadAllowLegacyWithChildren(w, r)
		if !ok {
			return
		}
		branch, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
		if err != nil {
			historyError(w, err)
			return
		}
		entries = visibleEntries(snapshot.allNodeEntries(), branch)
	}
	commands := make([]HistoricalCommand, 0)
	for _, entry := range entries {
		if entry.Kind != "tool_bridge" {
			continue
		}
		value, mapErr := entryMap(entry)
		if mapErr != nil {
			historyError(w, mapErr)
			return
		}
		data, _ := value["data"].(map[string]any)
		bridge, _ := data["bridge"].(map[string]any)
		action, _ := bridge["action"].(string)
		if action == "" {
			continue
		}
		var toolCallID *string
		if raw, isString := data["tool_call_id"].(string); isString {
			toolCallID = &raw
		}
		commands = append(commands, HistoricalCommand{
			DeliveryID: entry.ID,
			ToolCallID: toolCallID,
			Action:     action,
			Payload:    bridge["payload"],
		})
	}
	writeHistoryJSON(w, http.StatusOK, commands)
}

// RequestEvidence reads all retained branches without materializing tool results.
func (h *HistoryHandler) RequestEvidence(w http.ResponseWriter, r *http.Request) {
	requestID := r.URL.Query().Get("request_id")
	if !textWithin(requestID, 1, 128) {
		writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "request_id must contain 1 to 128 characters"})
		return
	}
	loader, ok := h.loader.(interface {
		RequestEvidence(context.Context, string, string) (sessions.RequestEvidence, error)
	})
	if !ok {
		historyError(w, errors.New("request evidence is unavailable"))
		return
	}
	ctx := r.Context()
	evidence, err := loader.RequestEvidence(ctx, sessionIDFromRequest(r), requestID)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		historyError(w, err)
		return
	}
	writeHistoryJSON(w, http.StatusOK, evidence)
}

func (l FileHistoryLoader) RequestEvidence(ctx context.Context, sessionID, requestID string) (sessions.RequestEvidence, error) {
	if err := l.WorkspaceVersion(ctx, sessionID); err != nil {
		return sessions.RequestEvidence{}, err
	}
	return l.Projection.RequestEvidence(ctx, l.Workspace, sessionID, requestID)
}

// History serves GET /api/sessions/{session_id}/history.
func (h *HistoryHandler) History(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Has("offset") || r.URL.Query().Has("limit") {
		h.historyPage(w, r)
		return
	}
	var snapshot HistorySnapshot
	if loader, ok := h.loader.(interface {
		LoadDisplayHistory(context.Context, string) (HistorySnapshot, error)
	}); ok {
		ctx := r.Context()
		var err error
		snapshot, err = loader.LoadDisplayHistory(ctx, sessionIDFromRequest(r))
		if ctx.Err() != nil {
			return
		}
		if err != nil && !errors.Is(err, sessions.ErrLegacySessionLayout) {
			historyError(w, err)
			return
		}
	} else {
		var ok bool
		snapshot, ok = h.loadAllowLegacy(w, r)
		if !ok {
			return
		}
	}
	payload, err := listHistory(snapshot)
	if err != nil {
		historyError(w, err)
		return
	}
	writeHistoryJSON(w, http.StatusOK, payload)
}

// historyPage selects the active conversation nodes consumed by PA.
func (h *HistoryHandler) historyPage(w http.ResponseWriter, r *http.Request) {
	offset, limit := 0, 20
	if raw, present := queryValue(r, "offset"); present {
		var err error
		offset, err = strconv.Atoi(raw)
		if err != nil || offset < 0 {
			writeHistoryInvalidQueryError(w, "offset must be a nonnegative integer")
			return
		}
	}
	if raw, present := queryValue(r, "limit"); present {
		var err error
		limit, err = strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > 100 {
			writeHistoryInvalidQueryError(w, "limit must be between 1 and 100")
			return
		}
	}
	loader, ok := h.loader.(interface {
		ReadHistoryPage(context.Context, string, int, int, func(sessions.Entry, json.Number) ([]byte, error)) ([][]byte, int, error)
	})
	if !ok {
		historyError(w, errors.New("history pagination unavailable"))
		return
	}
	nodes, total, err := loader.ReadHistoryPage(r.Context(), sessionIDFromRequest(r), offset, limit, func(entry sessions.Entry, previous json.Number) ([]byte, error) {
		var prior *historyNumber
		if number, ok := parseHistoryNumber(previous); ok {
			prior = &number
		}
		node, err := historyNode(entry, false, &prior)
		if err != nil {
			return nil, err
		}
		return json.Marshal(node)
	})
	if r.Context().Err() != nil {
		return
	}
	if err != nil && !errors.Is(err, sessions.ErrLegacySessionLayout) {
		historyError(w, err)
		return
	}
	raw := make([]json.RawMessage, 0, len(nodes))
	for _, node := range nodes {
		raw = append(raw, json.RawMessage(node))
	}
	writeHistoryJSON(w, http.StatusOK, map[string]any{"nodes": raw, "total": total})
}

// Turns serves GET /api/sessions/{session_id}/turns?limit=&before=&from_entry_id=.
func (h *HistoryHandler) Turns(w http.ResponseWriter, r *http.Request) {
	limitRaw, limitPresent := queryValue(r, "limit")
	if limitPresent && limitRaw == "" {
		writeHistoryJSON(w, http.StatusUnprocessableEntity, map[string]any{"detail": "limit must be between 1 and 100"})
		return
	}
	limit, err := parseTurnLimit(limitRaw)
	if err != nil {
		writeHistoryJSON(w, http.StatusUnprocessableEntity, map[string]any{"detail": err.Error()})
		return
	}
	fromEntryID, hasFromEntryID := optionalFromEntryID(r)
	before, hasBefore := optionalBeforeCursor(r)
	if hasFromEntryID && hasBefore {
		writeHistoryInvalidQueryError(w, "before and from_entry_id cannot be combined")
		return
	}
	selectPage := func(snapshot HistorySnapshot, turns []projections.TurnProjection) (SessionTurnsPage, error) {
		var start, end int
		var err error
		if hasFromEntryID {
			start, err = locateEntryStart(turns, fromEntryID, snapshot)
			end = len(turns)
		} else {
			var cursor *string
			if hasBefore {
				cursor = before
			}
			start, end, err = pageBoundsWithCursor(turns, cursor, limit)
			if err == nil {
				start = includeLeadingPluginEvidence(turns, start)
			}
		}
		if err != nil {
			return SessionTurnsPage{}, err
		}
		var mode string
		var logCursor *HistoryLogCursor
		hasPrefix := false
		if display := snapshot.display; display != nil {
			mode, hasPrefix = display.CurrentMode, display.HasPrefix
			if display.ClosedLogSeq != 0 {
				logCursor = &HistoryLogCursor{AfterLogSeq: display.ClosedLogSeq}
			}
		} else {
			branch, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
			if err != nil {
				return SessionTurnsPage{}, err
			}
			mode, err = h.mode.ResolveMode(r.Context(), branch, snapshot.ActiveBranch)
			if err != nil {
				return SessionTurnsPage{}, err
			}
			logCursor = historyClosedCursor(snapshot.Entries)
		}
		if mode != "planning" && mode != "executing" {
			mode = "executing"
		}
		page := projections.PlanFormat(turns[start:end], r.URL.Query().Get("plan_format") == "graph")
		var nextBefore *string
		if (start > 0 || hasPrefix) && len(page) > 0 {
			value := page[0].TurnID
			nextBefore = &value
		}
		return SessionTurnsPage{Turns: page, NextBefore: nextBefore, CurrentMode: mode, LogCursor: logCursor}, nil
	}
	includeContext := ownerMayReadContext(r)
	if h.sharedTurns != nil {
		pageLimit := limit
		if hasFromEntryID {
			pageLimit = 0
		}
		page, err := h.sharedTurns(r.Context(), sessionIDFromRequest(r), includeContext, before, pageLimit, selectPage)
		if err != nil {
			historyError(w, err)
			return
		}
		started := time.Now()
		data, err := json.Marshal(page)
		observability.Stage("history_turns_encode", time.Since(started))
		if err != nil {
			historyError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	}
	snapshot, ok := h.loadAllowLegacyWithChildren(w, r)
	if !ok {
		return
	}
	branch, err := branchEntries(snapshot.Entries, snapshot.ActiveBranch)
	if err != nil {
		historyError(w, err)
		return
	}
	turns, err := h.projectSnapshot(r.Context(), snapshot, branch, includeContext)
	if err != nil {
		historyError(w, err)
		return
	}
	page, err := selectPage(snapshot, turns)
	if err != nil {
		historyError(w, err)
		return
	}
	writeHistoryJSON(w, http.StatusOK, page)
}

// SessionTurnsPage mirrors Python's response_model field names exactly.
type HistoryLogCursor struct {
	AfterLogSeq uint64 `json:"after_log_seq"`
	Epoch       uint64 `json:"epoch"`
}

type SessionTurnsPage struct {
	LogCursor   *HistoryLogCursor            `json:"log_cursor,omitempty"`
	Turns       []projections.TurnProjection `json:"turns"`
	NextBefore  *string                      `json:"next_before"`
	CurrentMode string                       `json:"current_mode"`
}

// A page is selected from the complete projection. Stop the subscription
// cursor below the last sealed step and terminal replay so an in-progress
// step's deltas and the latest execution result still replay.
func historyClosedCursor(entries []sessions.Entry) *HistoryLogCursor {
	sequence := sessions.ImportBoundaryLogSeq(sessions.History{Entries: entries})
	boundary := sequence
	var terminal, epoch, previous uint64
	preparations := map[string]uint64{}
	const maxSafeInteger = 1<<53 - 1
	for _, entry := range entries {
		if entry.LogSeq == 0 || entry.LogSeq <= previous {
			return nil
		}
		previous = entry.LogSeq
		if entry.LogSeq <= boundary {
			continue
		}
		switch entry.Kind {
		case "run_preparation":
			if issue := sessions.PreparationFromEntry(entry); issue != nil {
				preparations[issue.RunID] = entry.LogSeq
			}
		case "run_start", "run_end", "run_rejected":
			var runID string
			_ = json.Unmarshal(entry.Extra["run_id"], &runID)
			delete(preparations, runID)
		}
		switch entry.Kind {
		case "run_end":
			sequence = entry.LogSeq
			if sessions.BusinessRunStatus(entry) != "" {
				terminal = entry.LogSeq
			}
		case "step_end", "truncate":
			sequence = entry.LogSeq
		}
	}
	// lastRun (execution identity and structured result) is recovered by the
	// existing chat:end replay, independently of the selected message page.
	if terminal > 0 {
		sequence = min(sequence, terminal-1)
	}
	for _, preparation := range preparations {
		sequence = min(sequence, preparation-1)
	}
	for _, entry := range entries {
		if entry.LogSeq > sequence {
			break
		}
		if entry.Kind == "truncate" {
			if raw, ok := entry.Extra["epoch"]; ok && json.Unmarshal(raw, &epoch) != nil {
				return nil
			}
		}
	}
	if sequence == 0 || sequence > maxSafeInteger || epoch > maxSafeInteger {
		return nil
	}
	return &HistoryLogCursor{AfterLogSeq: sequence, Epoch: epoch}
}

func (h *HistoryHandler) load(w http.ResponseWriter, r *http.Request) (HistorySnapshot, bool) {
	return h.loadWithLegacy(w, r, false, false)
}

func (h *HistoryHandler) loadAllowLegacy(w http.ResponseWriter, r *http.Request) (HistorySnapshot, bool) {
	return h.loadWithLegacy(w, r, true, false)
}

func (h *HistoryHandler) loadAllowLegacyWithChildren(w http.ResponseWriter, r *http.Request) (HistorySnapshot, bool) {
	return h.loadWithLegacy(w, r, true, true)
}

func (h *HistoryHandler) loadWithLegacy(w http.ResponseWriter, r *http.Request, allowLegacy, includeSubagents bool) (HistorySnapshot, bool) {
	sessionID := sessionIDFromRequest(r)
	if sessionID == "" {
		writeHistoryJSON(w, http.StatusBadRequest, map[string]string{"detail": "invalid session id"})
		return HistorySnapshot{}, false
	}
	var snapshot HistorySnapshot
	var err error
	if !includeSubagents {
		if rootLoader, ok := h.loader.(RootHistoryLoader); ok {
			snapshot, err = rootLoader.LoadRoot(r.Context(), sessionID)
		} else {
			snapshot, err = h.loader.Load(r.Context(), sessionID)
		}
	} else {
		snapshot, err = h.loader.Load(r.Context(), sessionID)
	}
	if err != nil {
		if allowLegacy && errors.Is(err, sessions.ErrLegacySessionLayout) {
			return HistorySnapshot{Subagents: map[string][]sessions.Entry{}, Branches: []string{}}, true
		}
		historyError(w, err)
		return HistorySnapshot{}, false
	}
	return snapshot, true
}

func historyError(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrHistoryCursor) {
		writeHistoryJSON(w, http.StatusConflict, map[string]any{"detail": map[string]any{
			"code": "cursor_invalid", "message": "History cursor is no longer valid",
		}})
		return
	}
	if errors.Is(err, ErrHistoryEntryNotInBranch) {
		writeHistoryJSON(w, http.StatusConflict, map[string]any{"detail": map[string]any{
			"code": "entry_not_in_branch", "message": "Entry is not on the current branch",
		}})
		return
	}
	if errors.Is(err, ErrHistoryEntryNotFound) {
		writeHistoryJSON(w, http.StatusNotFound, map[string]any{"detail": map[string]any{
			"code": "entry_not_found", "message": "Entry not found in this session",
		}})
		return
	}
	status := http.StatusInternalServerError
	message := "Unable to read session history"
	switch {
	case errors.Is(err, errSessionUserHomeUnavailable):
		status, message = http.StatusServiceUnavailable, errSessionUserHomeUnavailable.Error()
	case errors.Is(err, ErrHistorySessionID):
		status, message = http.StatusBadRequest, "invalid session id"
	case errors.Is(err, os.ErrNotExist), errors.Is(err, sessions.ErrNotRegular):
		status, message = http.StatusNotFound, "Session not found"
	case errors.Is(err, sessions.ErrLegacySessionLayout):
		status, message = http.StatusGone, "session uses a legacy layout and cannot be opened"
	case errors.Is(err, sessions.ErrPathOutsideRoot), errors.Is(err, sessions.ErrSymlink):
		status, message = http.StatusBadRequest, "Invalid session history path"
	}
	var legacy *legacyHistoryError
	if errors.As(err, &legacy) {
		writeHistoryJSON(w, http.StatusGone, map[string]string{
			"detail":     message,
			"session_id": legacy.sessionID,
		})
		return
	}
	writeHistoryJSON(w, status, map[string]string{"detail": message})
}

func writeHistoryJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func sessionIDFromRequest(r *http.Request) string {
	id := r.PathValue("session_id")
	if id != "" {
		return validSessionID(id)
	}

	escapedPath := r.URL.EscapedPath()
	const prefix = "/api/sessions/"
	if strings.HasPrefix(escapedPath, prefix) {
		rest := strings.TrimPrefix(escapedPath, prefix)
		parts := strings.Split(rest, "/")
		if len(parts) != 2 || !isHistoryRouteSuffix(parts[1]) {
			return ""
		}
		escapedID := parts[0]
		if escapedID == "" {
			return ""
		}
		decoded, err := url.PathUnescape(escapedID)
		if err != nil {
			return ""
		}
		return validSessionID(decoded)
	}

	return validSessionID(r.URL.Query().Get("session_id"))
}

func isHistoryRouteSuffix(value string) bool {
	switch value {
	case "messages", "history", "turns", "turn-commands", "turn-index":
		return true
	default:
		return false
	}
}

func optionalBeforeCursor(r *http.Request) (*string, bool) {
	value, present := queryValue(r, "before")
	if !present {
		return nil, false
	}
	return &value, true
}

func optionalFromEntryID(r *http.Request) (string, bool) {
	value, present := queryValue(r, "from_entry_id")
	if !present {
		return "", false
	}
	return value, true
}

func locateEntryStart(turns []projections.TurnProjection, entryID string, snapshot HistorySnapshot) (int, error) {
	for index, turn := range turns {
		if turn.TurnID == entryID {
			return index, nil
		}
	}
	return 0, unlocatableEntryError(entryID, snapshot)
}

func unlocatableEntryError(entryID string, snapshot HistorySnapshot) error {
	for _, entry := range snapshot.allNodeEntries() {
		if entry.ID == entryID {
			return ErrHistoryEntryNotInBranch
		}
	}
	return ErrHistoryEntryNotFound
}

func writeHistoryInvalidQueryError(w http.ResponseWriter, message string) {
	writeHistoryJSON(w, http.StatusBadRequest, map[string]any{"detail": map[string]any{
		"code":    "invalid_history_query",
		"message": message,
	}})
}

func queryValue(r *http.Request, key string) (string, bool) {
	values, present := r.URL.Query()[key]
	if !present || len(values) == 0 {
		return "", present
	}
	return values[len(values)-1], true
}

func validSessionID(id string) string {
	if id == "" || id == "." || id == ".." || filepath.Base(id) != id || strings.ContainsAny(id, `/\\`) {
		return ""
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	return id
}

func historyRoot(workspace, sessionID string) (string, error) {
	if workspace == "" || sessionID == "" || sessionID == "." || sessionID == ".." || filepath.Base(sessionID) != sessionID || strings.ContainsAny(sessionID, `/\\`) {
		return "", ErrHistorySessionID
	}
	return filepath.Join(workspace, sessionID, ".blade", "history"), nil
}

func displayHistoryEntry(entry sessions.Entry) sessions.Entry {
	if entry.Kind != "run_start" {
		return entry
	}
	extra := make(map[string]json.RawMessage, len(entry.Extra))
	for key, value := range entry.Extra {
		if key != "run_spec" && key != "run_spec_fields" && key != "recovery_request" {
			extra[key] = value
		}
	}
	entry.Extra = extra
	return entry
}

func entryMap(entry sessions.Entry) (map[string]any, error) {
	b, err := entry.MarshalJSON()
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(b) {
		return nil, errors.New("history entry is not valid UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(b))
	decoder.UseNumber()
	var value map[string]any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return nil, errors.New("history entry contains trailing JSON")
		}
		return nil, err
	}
	stripInternalContextData(value)
	return value, nil
}

func stripInternalContextData(value map[string]any) {
	if value["kind"] != "context" {
		return
	}
	data, ok := value["data"].(map[string]any)
	if !ok {
		return
	}
	delete(data, "full_content")
	delete(data, "update_format")
	delete(data, "baseline_revision")
}

func snapshotFromEntries(entries []sessions.Entry) HistorySnapshot {
	byID := make(map[string]sessions.Entry, len(entries))
	ordered := make([]string, 0, len(entries))
	annotations := make([]sessions.Entry, 0)
	nodes := make([]sessions.Entry, 0, len(entries))
	active := ""
	for _, entry := range entries {
		kind := entry.Kind
		if isHistoryAnnotation(kind) {
			annotations = append(annotations, entry)
			continue
		}
		nodes = append(nodes, entry)
		if kind == "session_header" {
			continue
		}
		if kind == "rewind_marker" {
			if entry.TargetID != "" {
				active = entry.TargetID
			} else {
				active = ""
			}
			continue
		}
		if entry.ID == "" {
			continue
		}
		byID[entry.ID] = entry
		ordered = append(ordered, entry.ID)
		if entry.ActivateBranch == nil || *entry.ActivateBranch {
			active = entry.ID
		}
	}
	children := make(map[string]bool)
	for _, id := range ordered {
		if parent := byID[id].ParentID; parent != "" {
			children[parent] = true
		}
	}
	branches := make([]string, 0)
	for _, id := range ordered {
		if !children[id] {
			branches = append(branches, id)
		}
	}
	if active != "" {
		seen := false
		for _, id := range branches {
			if id == active {
				seen = true
				break
			}
		}
		if !seen {
			branches = append(branches, active)
		}
	}
	return HistorySnapshot{Entries: nodes, Annotations: annotations, ActiveBranch: active, Branches: branches}
}

func branchEntries(all []sessions.Entry, tip string) ([]sessions.Entry, error) {
	if tip == "" {
		return nil, nil
	}
	byID := make(map[string]sessions.Entry, len(all))
	for _, entry := range all {
		if entry.ID != "" {
			byID[entry.ID] = entry
		}
	}
	out := make([]sessions.Entry, 0)
	seen := make(map[string]bool)
	for current := tip; current != ""; {
		if seen[current] {
			return nil, errors.New("history contains a parent cycle")
		}
		seen[current] = true
		entry, ok := byID[current]
		if !ok {
			break
		}
		out = append(out, entry)
		current = entry.ParentID
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

func visibleEntries(all []sessions.Entry, primary []sessions.Entry) []sessions.Entry {
	if len(primary) == 0 {
		return primary
	}
	childLoops := make(map[string]bool)
	primaryIDs := make(map[string]bool)
	for _, entry := range primary {
		if entry.ID != "" {
			primaryIDs[entry.ID] = true
		}
		if entry.LoopName != "" && entry.LoopName != "root" {
			childLoops[entry.LoopName] = true
		}
	}
	if len(childLoops) == 0 {
		return primary
	}
	included := make(map[string]bool, len(primaryIDs))
	for id := range primaryIDs {
		included[id] = true
	}
	out := make([]sessions.Entry, 0, len(all))
	for _, entry := range all {
		isPrimary := included[entry.ID]
		loop := entry.LoopName
		isChildContinuation := childLoops[loop] && entry.ParentID != "" && included[entry.ParentID]
		if !isPrimary && !isChildContinuation {
			continue
		}
		out = append(out, entry)
		if entry.ID != "" {
			included[entry.ID] = true
		}
	}
	return out
}

func redactContext(value map[string]any, include bool) {
	if include {
		return
	}
	switch value["kind"] {
	case "context":
		delete(value, "message")
		stripInternalContextData(value)
	case "plan_update":
		data, _ := value["data"].(map[string]any)
		nodes, _ := data["nodes"].([]any)
		for _, raw := range nodes {
			if node, ok := raw.(map[string]any); ok {
				delete(node, "note")
				delete(node, "agent_ref")
			}
		}
		delete(value, "approved_request_id")
		delete(value, "input_run_id")
	case "message":
		redactPlanToolArguments(value)
	}
}

func ownerMayReadContext(r *http.Request) bool {
	user, userOK := auth.UserIDFromContext(r.Context())
	owner, ownerOK := auth.SessionOwnerFromContext(r.Context())
	return userOK && ownerOK && user != "" && owner != "" && user == owner
}

func parseTurnLimit(raw string) (int, error) {
	if raw == "" {
		return DefaultTurnPageSize, nil
	}
	limit, err := strconv.Atoi(raw)
	if err != nil || limit < 1 || limit > MaxTurnPageSize {
		return 0, errors.New("limit must be between 1 and 100")
	}
	return limit, nil
}

func pageBoundsWithCursor(turns []projections.TurnProjection, before *string, limit int) (int, int, error) {
	end := len(turns)
	if before != nil {
		if *before == "" {
			return 0, 0, ErrHistoryCursor
		}
		found := false
		for i, turn := range turns {
			if turn.TurnID == *before {
				end = i
				found = true
				break
			}
		}
		if !found {
			return 0, 0, ErrHistoryCursor
		}
	}
	start := end - limit
	if start < 0 {
		start = 0
	}
	return start, end, nil
}

func includeLeadingPluginEvidence(turns []projections.TurnProjection, start int) int {
	boundary := start
	foundEvidence := false
	for i := start; i >= 0 && i < len(turns); i-- {
		turn := turns[i]
		if i < start {
			for _, call := range turn.ToolCalls {
				if evidence, ok := call.Evidence.([]any); (call.Status == projections.ToolDone || call.Status == projections.ToolError) && ok && len(evidence) > 0 {
					foundEvidence = true
				}
			}
		}
		if turn.Role == projections.RoleUser && turn.Kind != projections.KindContext &&
			turn.Kind != projections.KindCompaction && (turn.LoopID == "" || turn.LoopID == "root") {
			var texts []string
			for _, block := range turn.Blocks {
				if block.Type == projections.ContentText {
					content, _ := json.Marshal(block.Content)
					texts = append(texts, sessions.ExchangeInputText(content))
				}
			}
			text, _ := json.Marshal(strings.Join(texts, "\n\n"))
			if !sessions.IsInternalExchangeInput(text) {
				boundary = i
				break
			}
		}
		boundary = i
	}
	if foundEvidence {
		return boundary
	}
	return start
}

// BasicModeResolver mirrors host.sessions.ModeManager for the two persisted
// mode event spellings used by current and legacy histories.
type BasicModeResolver struct{}

func (BasicModeResolver) ResolveMode(_ context.Context, entries []sessions.Entry, _ string) (string, error) {
	mode := "executing"
	for _, entry := range entries {
		if next := sessions.HistoryModeChange(entry); next != "" {
			mode = next
		}
	}
	return mode, nil
}

func listHistory(snapshot HistorySnapshot) (map[string]any, error) {
	deprecated := deprecatedIDs(snapshot.Entries)
	nodes := make([]map[string]any, 0, len(snapshot.Entries))
	var previous *historyNumber
	for _, entry := range snapshot.Entries {
		kind := entry.Kind
		if entry.ID == "" || kind == "session_header" || kind == "rewind_marker" || isHistoryAnnotation(kind) {
			continue
		}
		node, err := historyNode(entry, deprecated[entry.ID], &previous)
		if err != nil {
			return nil, err
		}
		nodes = append(nodes, node)
	}
	branches := snapshot.Branches
	if branches == nil {
		branches = []string{}
	}
	return map[string]any{"nodes": nodes, "active_branch": nullableString(snapshot.ActiveBranch), "branches": branches}, nil
}

func historyNode(entry sessions.Entry, deprecated bool, previous **historyNumber) (map[string]any, error) {
	kind := entry.Kind
	message, data, err := entry.DisplayMessageAndData()
	if err != nil {
		return nil, err
	}
	role, _ := message["role"].(string)
	usage, _ := message["_usage"].(map[string]any)
	totalNumber, hasTotal := parseHistoryNumber(usage["total_tokens"])
	if !hasTotal {
		totalNumber = historyNumber{raw: "0", rat: new(big.Rat)}
	}
	total := totalNumber.Any()
	tokenDiff := total
	if totalNumber.rat.Sign() > 0 {
		if *previous != nil && (*previous).rat.Sign() > 0 {
			tokenDiff = historyNumberDifference(totalNumber, **previous)
		}
		*previous = &totalNumber
	}
	content := any("")
	if message != nil {
		if value, ok := message["content"]; ok {
			content = value
		}
	}
	preview := ""
	if kind == "message" {
		if role == "assistant" {
			if calls, ok := message["tool_calls"].([]any); ok && len(calls) > 0 {
				names := make([]string, 0, len(calls))
				for _, raw := range calls {
					call, _ := raw.(map[string]any)
					fn, _ := call["function"].(map[string]any)
					if name, ok := fn["name"].(string); ok && name != "" {
						names = append(names, name)
					}
				}
				preview = strings.Join(names, ", ")
			}
		}
		if preview == "" {
			preview = truncateRunes(extractText(content), 120)
		}
	} else if kind == "ask_user_answer" {
		answer, _ := data["answer"].(string)
		content, preview = answer, truncateRunes(answer, 120)
		if preview == "" {
			preview = kind
		}
	} else {
		preview = kind
	}
	node := map[string]any{
		"id": entry.ID, "parent_id": nullableString(entry.ParentID), "kind": kind,
		"role": role, "timestamp": nullableString(entry.Timestamp), "preview": preview,
		"content": content, "tool_calls": nil, "usage": nil, "total_tokens": total,
		"token_diff": tokenDiff, "is_deprecated": deprecated, "loop_name": nonEmpty(entry.LoopName, "root"),
	}
	if role == "assistant" {
		node["tool_calls"] = message["tool_calls"]
	}
	if len(usage) > 0 {
		node["usage"] = usage
	}
	return node, nil
}

func isHistoryAnnotation(kind string) bool {
	return sessions.IsDetachedAnnotation(kind)
}

func deprecatedIDs(entries []sessions.Entry) map[string]bool {
	result := make(map[string]bool)
	for _, entry := range entries {
		if entry.Kind == "mark_deprecated" {
			for _, id := range entry.EntryIDs {
				result[id] = true
			}
		}
		if entry.Kind == "restore_deprecated" {
			for _, id := range entry.EntryIDs {
				delete(result, id)
			}
		}
	}
	return result
}

func nullableString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

type historyNumber struct {
	raw string
	rat *big.Rat
}

func parseHistoryNumber(value any) (historyNumber, bool) {
	var raw string
	switch number := value.(type) {
	case json.Number:
		raw = number.String()
	case int:
		raw = strconv.Itoa(number)
	case int8:
		raw = strconv.FormatInt(int64(number), 10)
	case int16:
		raw = strconv.FormatInt(int64(number), 10)
	case int32:
		raw = strconv.FormatInt(int64(number), 10)
	case int64:
		raw = strconv.FormatInt(number, 10)
	case uint:
		raw = strconv.FormatUint(uint64(number), 10)
	case uint8:
		raw = strconv.FormatUint(uint64(number), 10)
	case uint16:
		raw = strconv.FormatUint(uint64(number), 10)
	case uint32:
		raw = strconv.FormatUint(uint64(number), 10)
	case uint64:
		raw = strconv.FormatUint(number, 10)
	case float32:
		raw = strconv.FormatFloat(float64(number), 'g', -1, 32)
	case float64:
		raw = strconv.FormatFloat(number, 'g', -1, 64)
	default:
		return historyNumber{}, false
	}
	rat, ok := new(big.Rat).SetString(raw)
	if !ok {
		return historyNumber{}, false
	}
	return historyNumber{raw: raw, rat: rat}, true
}

func (n historyNumber) Any() any {
	if n.raw == "" {
		return json.Number("0")
	}
	return json.Number(n.raw)
}

func historyNumberDifference(current, previous historyNumber) any {
	difference := new(big.Rat).Sub(current.rat, previous.rat)
	if isDecimalInteger(current.raw) && isDecimalInteger(previous.raw) {
		return json.Number(difference.Num().String())
	}
	return json.Number(formatHistoryRat(difference))
}

func isDecimalInteger(raw string) bool {
	if raw == "" {
		return false
	}
	if raw[0] == '-' {
		raw = raw[1:]
	}
	if raw == "" {
		return false
	}
	for _, r := range raw {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func formatHistoryRat(value *big.Rat) string {
	if value.IsInt() {
		return value.Num().String()
	}
	numerator := new(big.Int).Set(value.Num())
	denominator := new(big.Int).Set(value.Denom())
	sign := ""
	if numerator.Sign() < 0 {
		sign = "-"
		numerator.Abs(numerator)
	}
	two, five := 0, 0
	rem := new(big.Int).Set(denominator)
	mod := new(big.Int)
	for {
		mod.Mod(rem, big.NewInt(2))
		if mod.Sign() != 0 {
			break
		}
		rem.Quo(rem, big.NewInt(2))
		two++
	}
	for {
		mod.Mod(rem, big.NewInt(5))
		if mod.Sign() != 0 {
			break
		}
		rem.Quo(rem, big.NewInt(5))
		five++
	}
	if rem.Cmp(big.NewInt(1)) != 0 {
		return strings.TrimRight(strings.TrimRight(value.FloatString(12), "0"), ".")
	}
	scale := two
	if five > scale {
		scale = five
	}
	for i := two; i < scale; i++ {
		numerator.Mul(numerator, big.NewInt(2))
	}
	for i := five; i < scale; i++ {
		numerator.Mul(numerator, big.NewInt(5))
	}
	digits := numerator.String()
	if scale == 0 {
		return sign + digits
	}
	if len(digits) <= scale {
		digits = strings.Repeat("0", scale-len(digits)+1) + digits
	}
	point := len(digits) - scale
	digits = strings.TrimRight(strings.TrimRight(digits[:point]+"."+digits[point:], "0"), ".")
	return sign + digits
}

func extractText(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	parts, ok := value.([]any)
	if !ok {
		return fmt.Sprint(value)
	}
	var builder strings.Builder
	for _, item := range parts {
		part, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if typ, _ := part["type"].(string); typ == "text" {
			if text, ok := part["text"].(string); ok {
				builder.WriteString(text)
			}
		}
	}
	return builder.String()
}

func truncateRunes(value string, max int) string {
	runes := []rune(value)
	if len(runes) <= max {
		return value
	}
	return string(runes[:max])
}

var _ *sql.DB

func nonEmpty(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func (h *HistoryHandler) projectSnapshot(ctx context.Context, snapshot HistorySnapshot, branch []sessions.Entry, includeContext bool) ([]projections.TurnProjection, error) {
	var err error
	var turns []projections.TurnProjection
	if snapshotProjector, supportsSnapshot := h.projector.(SnapshotHistoryProjector); supportsSnapshot {
		turns, err = snapshotProjector.ProjectHistorySnapshot(ctx, snapshot, includeContext)
	} else {
		visibleBranch := visibleEntries(snapshot.allNodeEntries(), branch)
		entryMaps := make([]map[string]any, 0, len(visibleBranch))
		for _, entry := range visibleBranch {
			value, mapErr := entryMap(entry)
			if mapErr != nil {
				return nil, mapErr
			}
			redactContext(value, includeContext)
			entryMaps = append(entryMaps, value)
		}
		annotationMaps := make([]map[string]any, 0, len(snapshot.Annotations))
		for _, entry := range snapshot.Annotations {
			value, mapErr := entryMap(entry)
			if mapErr != nil {
				return nil, mapErr
			}
			redactContext(value, includeContext)
			annotationMaps = append(annotationMaps, value)
		}
		turns, err = h.projector.ProjectHistory(ctx, entryMaps, annotationMaps, snapshot.ActiveBranch, includeContext)
	}
	return turns, err
}

func (l FileHistoryLoader) LoadTurnIndex(ctx context.Context, id string) (HistorySnapshot, error) {
	if _, err := historyRoot(l.Workspace, id); err != nil {
		return HistorySnapshot{}, err
	}
	display, found, _ := l.Projection.ReadTurnIndexEntries(ctx, l.Workspace, id)
	if found {
		return HistorySnapshot{ActiveBranch: display.ActiveBranch, display: &display}, nil
	}
	if err := ctx.Err(); err != nil {
		return HistorySnapshot{}, err
	}
	return l.load(ctx, id, true, true)
}

func redactPlanToolArguments(entry map[string]any) {
	message, _ := entry["message"].(map[string]any)
	calls, _ := message["tool_calls"].([]any)
	for _, raw := range calls {
		call, _ := raw.(map[string]any)
		function, _ := call["function"].(map[string]any)
		switch function["name"] {
		case "plan_set", "plan_mark", "builtin:plan_set", "builtin:plan_mark":
			function["arguments"] = "{}"
		}
	}
}
