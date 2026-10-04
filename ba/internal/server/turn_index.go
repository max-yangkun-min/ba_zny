package server

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

type SessionTurnIndexItem struct {
	EntryID   string  `json:"entry_id"`
	Preview   string  `json:"preview"`
	CreatedAt *string `json:"created_at"`
}
type SessionTurnIndex struct {
	SessionID string                 `json:"session_id"`
	Items     []SessionTurnIndexItem `json:"items"`
}

func (h *HistoryHandler) TurnIndexHandler() http.Handler {
	return h.readable(http.HandlerFunc(h.TurnIndex))
}
func (h *HistoryHandler) TurnIndex(w http.ResponseWriter, r *http.Request) {
	// The file loader takes the same immutable branch snapshot as Turns, without
	// expanding assistant/tool results. Test loaders keep the ordinary interface.
	loader := h.loader
	if indexLoader, ok := loader.(interface {
		LoadTurnIndex(context.Context, string) (HistorySnapshot, error)
	}); ok {
		copyHandler := *h
		copyHandler.loader = turnIndexLoader{indexLoader.LoadTurnIndex}
		h = &copyHandler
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
	turns, err := h.projectSnapshot(r.Context(), snapshot, branch, ownerMayReadContext(r))
	if err != nil {
		historyError(w, err)
		return
	}
	writeHistoryJSON(w, http.StatusOK, SessionTurnIndex{sessionIDFromRequest(r), navigableTurnItems(turns)})
}

type turnIndexLoader struct {
	load func(context.Context, string) (HistorySnapshot, error)
}

func (l turnIndexLoader) Load(ctx context.Context, id string) (HistorySnapshot, error) {
	return l.load(ctx, id)
}

var hiddenNavigationMessage = regexp.MustCompile(`(?is)^(?:<system-reminder>\s*.*?\s*</system-reminder>|<system-notification>\s*.*?\s*</system-notification>)$`)
var legacyForkNavigationMarkers = []string{"父智能体在派生你之前已经完成了一些操作。", "可通过 `read_file` 读取。", "# 你的任务"}

type navigationMessage struct {
	turn   projections.TurnProjection
	role   string
	text   string
	scalar bool
	answer bool
}

func navigationText(content any) string {
	switch value := content.(type) {
	case string:
		return value
	case []any:
		var text strings.Builder
		for _, part := range value {
			if p, ok := part.(map[string]any); ok && p["type"] == "text" {
				if s, ok := p["text"].(string); ok {
					text.WriteString(s)
				}
			}
		}
		return text.String()
	}
	return ""
}
func navigationProjection(turn projections.TurnProjection) *navigationMessage {
	m := &navigationMessage{turn: turn, role: string(turn.Role), scalar: true, answer: turn.Role != projections.RoleUser}
	if turn.Kind == projections.KindContext {
		m.role = "assistant"
		return m
	}
	if turn.Kind == projections.KindCompaction && turn.CompactionID != nil {
		m.role = "assistant"
		if turn.SummaryPreview != nil {
			m.text = *turn.SummaryPreview
		}
		return m
	}
	for _, block := range turn.Blocks {
		if block.Type == projections.ContentModeChange || block.Type == projections.ContentPlanStatus {
			m.role = "assistant"
			if block.Type == projections.ContentPlanStatus {
				m.role = "tool"
			}
			m.text = navigationText(block.Content)
			_, m.scalar = block.Content.(string)
			return m
		}
	}
	for _, block := range turn.Blocks {
		if block.Type == projections.ContentAskUserAnswer {
			if data, ok := block.Content.(map[string]any); ok {
				if answer, ok := data["answer"].(string); ok && strings.TrimSpace(answer) != "" {
					m.role = "user"
					m.text = answer
					return m
				}
			}
		}
	}
	workspaceNotice := false
	for _, block := range turn.Blocks {
		if block.Type == projections.ContentText {
			m.text += navigationText(block.Content)
			if _, ok := block.Content.(string); !ok {
				m.scalar = false
			}
		}
		if block.Type == projections.ContentSystemNotification {
			if data, ok := block.Content.(map[string]any); ok && data["notification_type"] == "workspace_change" {
				workspaceNotice = true
			}
		}
	}
	if turn.Role == projections.RoleSystem {
		if len(turn.ToolCalls) == 0 && m.text == "" && !workspaceNotice {
			return nil
		}
		m.role = "assistant"
	}

	return m
}
func navigableTurnItems(turns []projections.TurnProjection) []SessionTurnIndexItem {
	rendered := []navigationMessage{}
	for _, turn := range turns {
		if message := navigationProjection(turn); message != nil {
			rendered = append(rendered, *message)
		}
	}
	items := []SessionTurnIndexItem{}
	for i, message := range rendered {
		if message.turn.LoopID != "root" || message.role != "user" {
			continue
		}
		if message.answer && i+1 < len(rendered) {
			next := rendered[i+1]
			if next.role == "user" && next.scalar && next.text == message.text {
				continue
			}
		}
		text := strings.TrimSpace(message.text)
		hidden := hiddenNavigationMessage.MatchString(text)
		legacy := true
		for _, marker := range legacyForkNavigationMarkers {
			legacy = legacy && strings.Contains(text, marker)
		}
		if text != "" && (hidden || legacy) {
			continue
		}
		preview := strings.Join(strings.Fields(text), " ")
		runes := []rune(preview)
		if len(runes) > 80 {
			preview = string(runes[:80]) + "…"
		}
		items = append(items, SessionTurnIndexItem{message.turn.TurnID, preview, message.turn.StartedAt})
	}
	return items
}
