package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

const feedbackConversationPath = "/api/admin/feedback/{thread_id}/conversation"

type feedbackConversationMessage struct {
	Role    projections.TurnRole `json:"role"`
	Content string               `json:"content"`
}

type feedbackConversation struct {
	Messages []feedbackConversationMessage `json:"messages"`
	Files    []string                      `json:"files"`
}

func feedbackConversationHandler(database *sql.DB, console *sessionConsoleHandler, history *HistoryHandler, loader FileHistoryLoader) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		ctx := r.Context()
		id, claims, err := console.identity(ctx, r)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		admin, err := console.admin(ctx, id, claims)
		if err != nil {
			writeJSONError(w, http.StatusServiceUnavailable, "权限暂时不可用")
			return
		}
		if !admin {
			writeJSONError(w, http.StatusForbidden, "需要管理员权限")
			return
		}
		// The request can only address a feedback thread. The stored consent and
		// current ownership must both agree before opening anyone's history.
		var sessionID, cutoffAt string
		err = database.QueryRowContext(ctx, `
			SELECT f.session_id, f.session_cutoff_at
			FROM feedback_thread f
			JOIN sessions s ON s.id = f.session_id AND s.user_id = f.user_id
			WHERE f.id = $1 AND f.session_cutoff_at IS NOT NULL`, r.PathValue("thread_id")).Scan(&sessionID, &cutoffAt)
		if errors.Is(err, sql.ErrNoRows) {
			writeJSONError(w, http.StatusNotFound, "找不到附带的对话")
			return
		}
		if err == nil {
			var cutoff time.Time
			cutoff, err = time.Parse(time.RFC3339Nano, cutoffAt)
			if err == nil {
				var result feedbackConversation
				result, err = readFeedbackConversation(ctx, history, loader, sessionID, cutoff)
				if err == nil {
					writeUserJSON(w, http.StatusOK, result)
					return
				}
			}
		}
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, sessions.ErrLegacySessionLayout) {
			writeJSONError(w, http.StatusNotFound, "找不到附带的对话")
			return
		}
		writeJSONError(w, http.StatusServiceUnavailable, "暂时无法读取附带的对话")
	})
}

func readFeedbackConversation(ctx context.Context, history *HistoryHandler, loader FileHistoryLoader, sessionID string, cutoff time.Time) (feedbackConversation, error) {
	snapshot, err := loader.LoadRoot(ctx, sessionID)
	if err != nil {
		return feedbackConversation{}, err
	}
	// Rebuild the branch at the cutoff, before projection can merge later text,
	// rewind markers or follow-up artifacts into earlier turns.
	entries := snapshot.EntriesWithAnnotations()
	visible := make([]sessions.Entry, 0, len(entries))
	for _, entry := range entries {
		at, parseErr := time.Parse(time.RFC3339Nano, entry.Timestamp)
		if entry.Kind == "session_header" || parseErr == nil && !at.After(cutoff) {
			visible = append(visible, entry)
		}
	}
	before := snapshotFromEntries(visible)
	branch, err := branchEntries(before.Entries, before.ActiveBranch)
	if err != nil {
		return feedbackConversation{}, err
	}
	turns, err := history.projectSnapshot(ctx, before, branch, false)
	if err != nil {
		return feedbackConversation{}, err
	}
	return feedbackConversationView(turns), nil
}

var feedbackInternalText = regexp.MustCompile(`(?is)<(system-reminder|system-notification)>.*?</(system-reminder|system-notification)>`)

// Keep this marker in sync with ATTACHMENT_TAG_RE in agent-client/src/schemas/message-utils.ts.
var feedbackAttachmentTag = regexp.MustCompile(`\[附件:\s*([^\]]+)\](?:[ \t]*已上传到工作区路径:[ \t]*[^\r\n]+)?`)

func feedbackConversationView(turns []projections.TurnProjection) feedbackConversation {
	view := feedbackConversation{Messages: []feedbackConversationMessage{}, Files: []string{}}
	seen := make(map[string]bool)
	for _, turn := range turns {
		if turn.Kind != projections.KindMessage || turn.LoopID != "root" ||
			(turn.Role != projections.RoleUser && turn.Role != projections.RoleAssistant) {
			continue
		}
		var parts []string
		for _, block := range turn.Blocks {
			if block.Type != projections.ContentText {
				continue
			}
			switch content := block.Content.(type) {
			case string:
				parts = append(parts, content)
			case []any:
				for _, value := range content {
					part, _ := value.(map[string]any)
					if text, ok := part["text"].(string); part["type"] == "text" && ok {
						parts = append(parts, text)
					}
				}
			}
		}
		text := feedbackInternalText.ReplaceAllString(strings.Join(parts, "\n\n"), "")
		text = feedbackAttachmentTag.ReplaceAllStringFunc(text, func(tag string) string {
			name := strings.TrimSpace(feedbackAttachmentTag.FindStringSubmatch(tag)[1])
			return path.Base(strings.ReplaceAll(name, `\`, "/"))
		})
		if text = strings.TrimSpace(text); text != "" {
			view.Messages = append(view.Messages, feedbackConversationMessage{Role: turn.Role, Content: text})
		}
		if turn.Role == projections.RoleAssistant && turn.PostChatFollowup != nil {
			for _, artifact := range turn.PostChatFollowup.FinalArtifacts {
				name := path.Base(artifact.Target)
				if artifact.Kind == "file" && name != "." && name != "/" && !seen[name] {
					seen[name] = true
					view.Files = append(view.Files, name)
				}
			}
		}
	}
	return view
}
