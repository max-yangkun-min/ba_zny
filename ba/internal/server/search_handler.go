package server

// SearchHandler exposes the read-side search contract without registering it
// in the process router. Route ownership is the responsibility of #2221.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type SearchHandler struct {
	reader     *sessions.Reader
	authClient *auth.Client
	workspace  string
}

func NewSearchHandler(database *sql.DB, authClient *auth.Client, workspace string, driver ...sessions.Driver) *SearchHandler {
	dbDriver := sessions.SQLite
	if len(driver) > 0 {
		dbDriver = driver[0]
	} else if database != nil {
		// database/sql does not expose the registered driver name, but the
		// concrete driver type is stable for the drivers supported by ba. This
		// keeps the convenience constructor safe for PostgreSQL callers.
		t := reflect.TypeOf(database.Driver())
		pkg := ""
		if t != nil {
			pkg = t.PkgPath()
			if t.Kind() == reflect.Ptr {
				pkg = t.Elem().PkgPath()
			}
		}
		if strings.Contains(strings.ToLower(pkg), "pgx") {
			dbDriver = sessions.PostgreSQL
		}
	}
	return &SearchHandler{reader: sessions.NewReader(database, dbDriver), authClient: authClient, workspace: strings.TrimSpace(workspace)}
}

func NewSearchHandlerWithReader(reader *sessions.Reader, authClient *auth.Client, workspace string) *SearchHandler {
	return &SearchHandler{reader: reader, authClient: authClient, workspace: strings.TrimSpace(workspace)}
}

func (h *SearchHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	applySearchCORS(w, r)
	if h == nil || h.reader == nil {
		writeSearchProblem(w, http.StatusInternalServerError, "session reader is not configured")
		return
	}
	if strings.TrimSuffix(r.URL.Path, "/") != "/api/search" {
		writeSearchProblem(w, http.StatusNotFound, "route not found")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeSearchProblem(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	userID, err := h.authenticate(r)
	if err != nil {
		status := http.StatusUnauthorized
		var upstream *auth.UpstreamError
		if errors.As(err, &upstream) && upstream.Status >= 400 {
			status = upstream.Status
			for key, values := range upstream.Header {
				switch http.CanonicalHeaderKey(key) {
				case "Access-Control-Allow-Origin", "Access-Control-Allow-Credentials", "Access-Control-Allow-Headers", "Access-Control-Allow-Methods":
					w.Header().Set(key, strings.Join(values, ", "))
				case "Set-Cookie", "Vary":
					for _, value := range values {
						w.Header().Add(key, value)
					}
				}
			}
		}
		detail := http.StatusText(status)
		if upstream != nil && upstream.Detail != "" {
			detail = upstream.Detail
		}
		writeSearchProblem(w, status, detail)
		return
	}
	query := r.URL.Query().Get("q")
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		parsed, parseErr := strconv.Atoi(raw)
		if parseErr != nil || parsed < 1 || parsed > sessions.MaxSearchResults {
			writeSearchProblem(w, http.StatusUnprocessableEntity, "limit must be between 1 and 100")
			return
		}
		limit = parsed
	}
	result, err := h.reader.Search(r.Context(), h.workspace, userID, query, limit)
	if err != nil {
		if errors.Is(err, sessions.ErrInvalidSearchQuery) {
			writeSearchProblem(w, http.StatusUnprocessableEntity, err.Error())
			return
		}
		writeSearchProblem(w, http.StatusInternalServerError, "search failed")
		return
	}
	items := make([]map[string]any, 0, len(result.Items))
	for _, item := range result.Items {
		runtime, runtimeErr := h.reader.GetRuntime(r.Context(), item.Session.ID)
		if runtimeErr != nil {
			writeSearchProblem(w, http.StatusInternalServerError, "search failed")
			return
		}
		entry := map[string]any{
			"type":    item.Type,
			"session": h.searchSessionPayload(r.Context(), item.Session, runtime),
			"snippet": item.Snippet,
			"matched": item.Matched,
		}
		if item.Type == "file" {
			entry["path"], entry["name"] = item.Path, item.Name
		}
		items = append(items, entry)
	}
	writeSearchJSON(w, http.StatusOK, map[string]any{"items": items, "truncated": result.Truncated, "indexing": result.Indexing})
}

func (h *SearchHandler) authenticate(r *http.Request) (string, error) {
	if id, ok := auth.UserIDFromContext(r.Context()); ok && id != "" {
		return id, nil
	}
	if h.authClient == nil {
		return "", auth.ErrUnauthorized
	}
	return h.authClient.UserID(r.Context(), r)
}

func (h *SearchHandler) searchSessionPayload(ctx context.Context, s sessions.Session, runtime *sessions.Runtime) map[string]any {
	solutionID, solutionRef := solutionIdentityPayload(s.SolutionIdentity, s.SolutionID)
	disableTools := s.DisableTools
	if disableTools == nil {
		disableTools = []string{}
	}
	payload := map[string]any{
		"id": s.ID, "intent": s.Intent, "status": s.Status,
		"created_at": formatSearchAPITime(s.CreatedAt), "updated_at": formatSearchAPITime(s.UpdatedAt),
		"plan_summary": s.PlanSummary, "user_id": s.UserID,
		"solution_id": solutionID, "solution_ref": solutionRef, "biz_role_id": s.BizRoleID,
		"workspace_id": s.WorkspaceID, "workspace_path": s.WorkspacePath,
		"template_id": s.TemplateID, "model": s.Model,
		"compaction_ratio": s.CompactionRatio, "shared": s.Shared,
		"memory_enabled": s.MemoryEnabled, "is_persistent": boolPtrValue(s.IsPersistent),
		"is_headless": s.IsHeadless, "primary_skill_id": s.PrimarySkillID,
		"replay_state":   rawJSONValue(s.ReplayState),
		"bound_skill_id": s.BoundSkillID, "is_pinned": s.IsPinned,
		"pinned_at": formatSearchAPITimePtr(s.PinnedAt), "is_example": s.IsExample,
		"disable_tools": disableTools, "ba_version": s.BAVersion,
		"sandbox_version": s.SandboxVersion, "chat_project_id": s.ChatProjectID,
		// Search is owner-scoped, matching Python's list serializer semantics.
		"viewer_role": "owner", "enable_thinking": h.readEnableThinking(s.ID),
	}
	if payload["workspace_path"] == nil && s.UserID != nil {
		payload["workspace_path"] = "/root/智能助手工作空间/" + s.ID
	}
	if runtime != nil {
		payload["runtime_type"] = runtime.RuntimeType
		payload["daemon_id"] = runtime.DaemonID
		payload["agent_runtime_id"] = runtime.AgentRuntimeID
	} else {
		payload["runtime_type"] = "sandbox"
		payload["daemon_id"] = nil
		payload["agent_runtime_id"] = nil
	}
	// Python's session serializer includes the owner's allocated sandbox port
	// block when one exists.  Keep the same host/container mapping on Go search
	// results; an unavailable optional port table should not make search fail.
	if h.reader != nil && s.UserID != nil {
		if ports, err := h.reader.UserPorts(ctx, *s.UserID); err == nil && len(ports) > 0 {
			items := make([]map[string]int, 0, len(ports))
			for _, pair := range ports {
				items = append(items, map[string]int{
					"container_port": pair[0],
					"host_port":      pair[1],
				})
			}
			payload["ports"] = items
		}
	}
	return payload
}

func rawJSONValue(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	var value any
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.UseNumber()
	if decoder.Decode(&value) != nil {
		return nil
	}
	return value
}

func formatSearchAPITime(value interface{ Format(string) string }) string {
	return value.Format("2006-01-02T15:04:05.999999999-07:00")
}

func formatSearchAPITimePtr(value *time.Time) any {
	if value == nil {
		return nil
	}
	return formatSearchAPITime(value)
}

func (h *SearchHandler) readEnableThinking(sessionID string) any {
	if h == nil || strings.TrimSpace(h.workspace) == "" || sessionID == "" {
		return nil
	}
	path := filepath.Join(h.workspace, sessionID, ".blade", "history", "session.jsonl")
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	decoder := json.NewDecoder(io.LimitReader(f, 2*1024*1024))
	for {
		var entry map[string]any
		err := decoder.Decode(&entry)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return nil
		}
		if entry["kind"] != "session_header" {
			continue
		}
		value, ok := entry["enable_thinking"].(bool)
		if !ok {
			return nil
		}
		return value
	}
}

func solutionIdentityPayload(raw json.RawMessage, legacyID *string) (any, any) {
	if len(raw) == 0 {
		return legacyID, nil
	}
	var identity struct {
		SolutionID string          `json:"solution_id"`
		SourceRef  json.RawMessage `json:"source_ref"`
	}
	if json.Unmarshal(raw, &identity) != nil || identity.SolutionID == "" {
		return legacyID, nil
	}
	var ref any
	if len(identity.SourceRef) > 0 && string(identity.SourceRef) != "null" {
		_ = json.Unmarshal(identity.SourceRef, &ref)
	}
	return identity.SolutionID, ref
}

func applySearchCORS(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Add("Vary", "Origin")
	}
}

func boolPtrValue(value *bool) bool { return value != nil && *value }

func writeSearchProblem(w http.ResponseWriter, status int, detail string) {
	writeSearchJSON(w, status, map[string]string{"detail": detail})
}
func writeSearchJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
