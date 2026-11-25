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
	Recaption *string `json:"recaption,omitempty"`
	// Artifacts 是这一段交付的产物（文件 / 链接），脉络卡片上直接列出来。
	Artifacts []SessionTurnIndexArtifact `json:"artifacts,omitempty"`
	CreatedAt *string                    `json:"created_at"`
	// Entries 是这一段（从上一个小结之后到本小结）里的每一次用户发言，按时间
	// 顺序排列。脉络面板展开一个包时列的就是这些。EntryID 就是其中第一条。
	Entries []SessionTurnIndexEntry `json:"entries,omitempty"`
}

// SessionTurnIndexArtifact 是这一段交付的产物，与 post_chat_followup.final_artifacts 同形。
type SessionTurnIndexArtifact struct {
	Kind   string `json:"kind"`
	Target string `json:"target"`
	Label  string `json:"label"`
}

// SessionTurnIndexEntry 是分段里的一次用户发言，展开后可单独点击定位。
type SessionTurnIndexEntry struct {
	EntryID   string  `json:"entry_id"`
	Preview   string  `json:"preview"`
	CreatedAt *string `json:"created_at"`
	// Answer 标记 AskUserQuestion 的应答。它在消息列表里渲染在助手的提问卡片内部，
	// 没有独立的行，脉络里点它定位不到，所以面板会把它从可点击条目里滤掉。
	Answer bool `json:"answer,omitempty"`
}
type SessionTurnIndex struct {
	SessionID string                 `json:"session_id"`
	Items     []SessionTurnIndexItem `json:"items"`
}

func (h *HistoryHandler) TurnIndexHandler() http.Handler {
	return h.readable(http.HandlerFunc(h.TurnIndex))
}
func (h *HistoryHandler) TurnIndex(w http.ResponseWriter, r *http.Request) {
	loader := h.loader
	projector, _ := h.projector.(BuilderProjector)
	if !projector.supportsDisplayRefs {
		switch file := loader.(type) {
		case FileHistoryLoader:
			file.Projection = nil
			loader = file
		case *FileHistoryLoader:
			copyLoader := *file
			copyLoader.Projection = nil
			loader = copyLoader
		}
	}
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

// navigableTurnItems 把会话按「小结」分段聚合：每段从上一个有效小结之后开始，
// 到下一个带小结的用户发言结束。没小结的轮一律并入它后面那个小结的段；会话末尾
// 还没等到下一个小结的尾巴单独成段（无小结）。
//
// 每段里的 Entries 是该段内的每次用户发言，供脉络面板展开后单独定位。
func navigableTurnItems(turns []projections.TurnProjection) []SessionTurnIndexItem {
	rendered := []navigationMessage{}
	for _, turn := range turns {
		if message := navigationProjection(turn); message != nil {
			rendered = append(rendered, *message)
		}
	}

	// 先收集所有可导航的用户发言，同时算出每条发言所属轮是否已有一个 followup
	// （= 那次 run 已经收尾）。
	type speech struct {
		entry       SessionTurnIndexEntry
		item        SessionTurnIndexItem
		hasFollowup bool
	}
	speeches := []speech{}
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
		entry := SessionTurnIndexEntry{EntryID: message.turn.TurnID, Preview: preview, CreatedAt: message.turn.StartedAt, Answer: message.answer}
		item := SessionTurnIndexItem{EntryID: message.turn.TurnID, Preview: preview, CreatedAt: message.turn.StartedAt}
		followup := assistantFollowupFor(rendered, i)
		if followup != nil {
			if recaption := strings.TrimSpace(followup.Recaption); recaption != "" {
				item.Recaption = &recaption
			}
			if len(followup.FinalArtifacts) > 0 {
				artifacts := make([]SessionTurnIndexArtifact, 0, len(followup.FinalArtifacts))
				for _, artifact := range followup.FinalArtifacts {
					artifacts = append(artifacts, SessionTurnIndexArtifact{
						Kind:   artifact.Kind,
						Target: artifact.Target,
						Label:  artifact.Label,
					})
				}
				item.Artifacts = artifacts
			}
		}
		speeches = append(speeches, speech{entry: entry, item: item, hasFollowup: followup != nil})
	}

	// 再按小结分段：每一次带 followup 的发言（= 一次 run 完成）都封一段，没 followup
	// 的往后归；末尾还没等到 followup 的尾巴单独成段。
	items := []SessionTurnIndexItem{}
	pending := []SessionTurnIndexEntry{}
	for _, s := range speeches {
		pending = append(pending, s.entry)
		if !s.hasFollowup {
			continue
		}
		item := s.item
		item.Entries = append([]SessionTurnIndexEntry(nil), pending...)
		// 段起点取段内第一条发言，点击定位到那一条。
		item.EntryID = pending[0].EntryID
		item.Preview = pending[0].Preview
		item.CreatedAt = pending[0].CreatedAt
		items = append(items, item)
		pending = nil
	}
	// 会话末尾还没等到小结的尾巴单独成段。
	if len(pending) > 0 {
		item := SessionTurnIndexItem{
			EntryID:   pending[0].EntryID,
			Preview:   pending[0].Preview,
			CreatedAt: pending[0].CreatedAt,
			Entries:   append([]SessionTurnIndexEntry(nil), pending...),
		}
		items = append(items, item)
	}
	return items
}

// assistantFollowupFor 找到 rendered[i]（一条用户发言）所属那一轮的「本轮小结」。
//
// 一轮 = 一次用户发言 + 它在下一个用户发言之前的整段助手执行。实际一个长 run 里
// 中间会有多个 assistant 轮（工具调用中转），而 post_chat_followup 挂在**本轮最后一
// 个** assistant 上（run 结束时生成），所以要在区间内找带 followup 的那一条，不能
// 只取第一个 assistant。连续发言（排队、多连发）中间没有任何助手时返回 nil。
func assistantFollowupFor(rendered []navigationMessage, i int) *projections.PostChatFollowup {
	for j := i + 1; j < len(rendered); j++ {
		next := rendered[j]
		if next.role == "user" {
			return nil
		}
		if next.role == "assistant" && next.turn.LoopID == "root" && next.turn.PostChatFollowup != nil {
			return next.turn.PostChatFollowup
		}
	}
	return nil
}
