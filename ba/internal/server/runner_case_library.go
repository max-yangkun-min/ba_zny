package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

const caseFileLimit = 30 * 1024 * 1024
const caseTotalLimit = 100 * 1024 * 1024

var errCaseFilesTooLarge = errors.New("单个成果文件不能超过 30 MiB，合计不能超过 100 MiB")

var caseSnapshotID = regexp.MustCompile("^[a-f0-9]{32}$")
var caseSkillID = regexp.MustCompile(`^[\pL\pN_.-]+/[\pL\pN_.-]+$`)

type caseSourceRequest struct {
	SessionID  string   `json:"session_id"`
	UserID     string   `json:"user_id"`
	SnapshotID string   `json:"snapshot_id"`
	Files      []string `json:"files"`
}

type caseEvent struct {
	Role    projections.TurnRole `json:"role"`
	Content string               `json:"content"`
	Step    string               `json:"step,omitempty"`
}

type caseArtifact struct {
	Name        string `json:"name"`
	Path        string `json:"path,omitempty"`
	Deliverable bool   `json:"deliverable,omitempty"`
}

func registerRunnerCaseLibrary(mux *http.ServeMux, root string, reader *sessions.Reader, history *HistoryHandler, files *WorkspaceFileHandlers, unit *unitHandler) {
	mux.HandleFunc("POST /api/internal/runner/case-source", func(w http.ResponseWriter, r *http.Request) {
		var request caseSourceRequest
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		if request.UserID == "" || len(request.Files) > 12 ||
			(request.SnapshotID != "" && !caseSnapshotID.MatchString(request.SnapshotID)) {
			writeProblem(w, http.StatusUnprocessableEntity, "案例来源参数无效")
			return
		}
		ctx := r.Context()
		session, err := reader.Get(ctx, request.SessionID)
		if err != nil {
			writeRunnerError(w, err)
			return
		}
		if session == nil || session.UserID == nil || *session.UserID != request.UserID {
			writeProblem(w, http.StatusNotFound, "对话不存在")
			return
		}
		if session.Status != "completed" {
			writeProblem(w, http.StatusUnprocessableEntity, "请选择已经完成的对话")
			return
		}
		if files.CheckWorkspaceVersion != nil {
			if err := files.CheckWorkspaceVersion(ctx, request.SessionID); err != nil {
				historyError(w, err)
				return
			}
		}

		// Use the same active-branch projection as the public turns handler.
		page, err := history.sharedTurns(ctx, request.SessionID, false, nil, 0,
			func(_ HistorySnapshot, turns []projections.TurnProjection) (SessionTurnsPage, error) {
				return SessionTurnsPage{Turns: turns}, nil
			})
		if err != nil {
			historyError(w, err)
			return
		}
		events, skills := caseProjection(page.Turns)
		var artifacts []caseArtifact
		filesUnavailable := false
		if request.SnapshotID == "" || len(request.Files) > 0 {
			artifacts, err = caseArtifacts(ctx, files, root, request)
			if err != nil {
				if request.SnapshotID != "" {
					switch {
					case errors.Is(err, errCaseFilesTooLarge):
						writeProblem(w, http.StatusRequestEntityTooLarge, err.Error())
					case errors.Is(err, fs.ErrInvalid):
						writeProblem(w, http.StatusUnprocessableEntity, "请选择可用的成果文件")
					default:
						writeWorkspaceError(w, err, false)
					}
					return
				}
				filesUnavailable = true
			}
		}
		if artifacts == nil {
			artifacts = []caseArtifact{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"events": events, "skills": skills, "files": artifacts, "files_unavailable": filesUnavailable})
	})
	mux.HandleFunc("POST /api/internal/runner/case-remove", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			ID       string  `json:"id"`
			Expected *string `json:"expected"`
			Catalog  string  `json:"catalog"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		changed, err := unit.store.RemoveHomeCase(r.Context(), request.ID, request.Expected, request.Catalog)
		if err != nil {
			writeUnitError(w, err)
			return
		}
		if changed && unit.broadcast != nil {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
			defer cancel()
			if err := unit.broadcast(ctx, "profile:changed", map[string]string{"scope": "unit"}); err != nil {
				log.Printf("case removal profile notification failed: %v", err)
			}
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
}

func caseProjection(turns []projections.TurnProjection) ([]caseEvent, []string) {
	events := []caseEvent{}
	skills := []string{}
	for _, turn := range turns {
		if turn.Kind != projections.KindMessage || turn.LoopID != "root" ||
			(turn.Role != projections.RoleUser && turn.Role != projections.RoleAssistant) {
			continue
		}
		var mentions []*regexp.Regexp
		if turn.Role == projections.RoleUser {
			for _, ref := range turn.Refs {
				id, _ := ref["id"].(string)
				if ref["provider"] != "skill" || !caseSkillID.MatchString(id) {
					continue
				}
				if !slices.Contains(skills, id) {
					skills = append(skills, id)
				}
				label, _ := ref["label"].(string)
				if label != "" {
					mentions = append(mentions, regexp.MustCompile(`(^|[\s\pZ\pP])@`+regexp.QuoteMeta(label)+`($|[\s\pZ\pP])`))
				}
			}
		}
		appendText := func(text string) {
			for i, mention := range mentions {
				if mention == nil {
					continue
				}
				if match := mention.FindStringSubmatchIndex(text); match != nil {
					text = text[:match[3]] + text[match[4]:]
					mentions[i] = nil
				}
			}
			if strings.TrimSpace(text) != "" {
				events = append(events, caseEvent{Role: turn.Role, Content: text})
			}
		}
		for _, block := range turn.Blocks {
			switch block.Type {
			case projections.ContentText:
				switch content := block.Content.(type) {
				case string:
					appendText(content)
				case []any:
					for _, part := range content {
						item, _ := part.(map[string]any)
						text, _ := item["text"].(string)
						if item["type"] == "text" {
							appendText(text)
						}
					}
				}
			case projections.ContentToolUse:
				if block.DisplayName != nil {
					events = append(events, caseEvent{Role: projections.RoleAssistant, Step: *block.DisplayName})
				}
			}
		}
		for _, tool := range turn.ToolCalls {
			if tool.ToolName != "ReadSkill" && tool.ToolName != "skill:ReadSkill" {
				continue
			}
			var args struct {
				Skill string `json:"skill"`
			}
			if json.Unmarshal([]byte(tool.Arguments), &args) == nil && caseSkillID.MatchString(args.Skill) && !slices.Contains(skills, args.Skill) {
				skills = append(skills, args.Skill)
			}
		}
	}
	return events, skills
}

func caseArtifacts(ctx context.Context, files *WorkspaceFileHandlers, root string, request caseSourceRequest) ([]caseArtifact, error) {
	var delegate DaemonFileDelegate
	if files.DaemonSession != nil {
		resolved, classified, err := files.DaemonSession(ctx, request.SessionID, request.UserID)
		if err != nil {
			return nil, err
		}
		if classified && resolved == nil {
			return nil, ErrDaemonDelegateUnavailable
		}
		delegate = resolved
	}
	list := func(parent string) ([]workspace.ListEntry, error) {
		if withHidden, ok := delegate.(DaemonHiddenFileDelegate); ok {
			return withHidden.ListDirWithHidden(ctx, parent, false)
		}
		if delegate != nil {
			return delegate.ListDir(ctx, parent)
		}
		return files.Resolver.ListForUserWithHidden(ctx, request.UserID, request.SessionID, parent, false)
	}
	if request.SnapshotID == "" {
		return listCaseArtifacts(list)
	}
	folder := filepath.Join(root, "session-assets", "home-cases", request.SnapshotID)
	if err := os.MkdirAll(filepath.Dir(folder), 0700); err != nil {
		return nil, err
	}
	if err := os.Mkdir(folder, 0700); err != nil {
		return nil, err
	}
	artifacts, err := copyCaseArtifacts(ctx, files, delegate, folder, request)
	if err != nil {
		_ = os.RemoveAll(folder)
	}
	return artifacts, err
}

func listCaseArtifacts(list func(string) ([]workspace.ListEntry, error)) ([]caseArtifact, error) {
	dirs := []string{"."}
	artifacts := []caseArtifact{}
	for scanned := 0; len(dirs) > 0 && len(artifacts) < 200 && scanned < 2000; {
		parent := dirs[0]
		dirs = dirs[1:]
		entries, err := list(parent)
		if err != nil {
			if parent != "." && errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return nil, err
		}
		for _, entry := range entries {
			scanned++
			if scanned > 2000 || len(artifacts) == 200 {
				break
			}
			if !validCaseArtifactPath(entry.Name) || strings.Contains(entry.Name, "/") {
				continue
			}
			file := path.Join(parent, entry.Name)
			if entry.IsDir {
				dirs = append(dirs, file)
			} else if entry.Size <= caseFileLimit {
				artifacts = append(artifacts, caseArtifact{Name: entry.Name, Path: file, Deliverable: isCaseDeliverable(file)})
			}
		}
	}
	return artifacts, nil
}

func validCaseArtifactPath(value string) bool {
	if !fs.ValidPath(value) || strings.ContainsAny(value, "\\\x00") {
		return false
	}
	return !slices.ContainsFunc(strings.Split(value, "/"), func(part string) bool { return strings.HasPrefix(part, ".") })
}

func isCaseDeliverable(file string) bool {
	if slices.ContainsFunc(strings.Split(strings.ToLower(path.Dir(file)), "/"), func(part string) bool {
		return slices.Contains([]string{"bin", "obj", "node_modules", "__pycache__", "venv", "dist", "build", "target"}, part)
	}) {
		return false
	}
	return slices.Contains([]string{".docx", ".doc", ".xlsx", ".xls", ".csv", ".pptx", ".ppt", ".pdf", ".md", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".html"}, strings.ToLower(path.Ext(file)))
}

func copyCaseArtifacts(ctx context.Context, files *WorkspaceFileHandlers, delegate DaemonFileDelegate, folder string, request caseSourceRequest) ([]caseArtifact, error) {
	total := int64(0)
	selected := make([]caseArtifact, 0, len(request.Files))
	seen := make(map[string]bool, len(request.Files))
	for i, name := range request.Files {
		if !validCaseArtifactPath(name) || seen[name] {
			return nil, fs.ErrInvalid
		}
		seen[name] = true
		var src io.Reader
		var closer io.Closer
		if delegate != nil {
			opener, ok := delegate.(DaemonFileStreamDelegate)
			if !ok {
				return nil, ErrDaemonDelegateUnavailable
			}
			stream, err := opener.OpenFile(ctx, name, false)
			if err != nil {
				return nil, err
			}
			src = stream.Content
			closer, _ = src.(io.Closer)
		} else {
			file, _, err := files.Resolver.OpenRegularStrict(ctx, request.UserID, request.SessionID, name)
			if err != nil {
				return nil, err
			}
			src, closer = file, file
		}
		n, err := writeCaseArtifact(folder, i, src, closer)
		if err != nil {
			return nil, err
		}
		total += n
		if total > caseTotalLimit {
			return nil, errCaseFilesTooLarge
		}
		selected = append(selected, caseArtifact{Name: path.Base(name)})
	}
	return selected, nil
}

func writeCaseArtifact(folder string, index int, src io.Reader, closer io.Closer) (int64, error) {
	if closer != nil {
		defer closer.Close()
	}
	if src == nil {
		return 0, fs.ErrInvalid
	}
	out, err := os.OpenFile(filepath.Join(folder, strconv.Itoa(index)), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return 0, err
	}
	n, copyErr := io.Copy(out, io.LimitReader(src, caseFileLimit+1))
	err = errors.Join(copyErr, out.Close())
	if n > caseFileLimit {
		return n, errCaseFilesTooLarge
	}
	return n, err
}
