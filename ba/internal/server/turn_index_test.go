package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

func TestTurnIndexPythonFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/turn_index.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name     string
		History  string
		Turns    []projections.TurnProjection
		External map[string]*string
		Expected []SessionTurnIndexItem
	}
	if err = json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			for i := range c.Turns {
				turn := &c.Turns[i]
				if turn.Role != projections.RoleUser {
					continue
				}
				for j := range turn.Blocks {
					b := &turn.Blocks[j]
					if b.Type != projections.ContentText {
						continue
					}
					if ref, ok := b.Content.(string); ok && strings.HasPrefix(ref, "__FILE__:") {
						if value := c.External[ref]; value != nil {
							b.Content = *value
						} else {
							b.Content = ""
						}
					}
				}
			}
			if c.History != "" {
				workspace := t.TempDir()
				root := filepath.Join(workspace, "s1", ".blade", "history")
				if err := os.MkdirAll(root, 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(c.History), 0600); err != nil {
					t.Fatal(err)
				}
				for reference, value := range c.External {
					if value == nil {
						continue
					}
					if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(filepath.Join(root, "tool-results", strings.TrimPrefix(reference, "__FILE__:")), []byte(*value), 0600); err != nil {
						t.Fatal(err)
					}
				}
				projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
				if err != nil {
					t.Fatal(err)
				}
				handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
				if err != nil {
					t.Fatal(err)
				}
				response := httptest.NewRecorder()
				handler.TurnIndex(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil))
				if response.Code != 200 {
					t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
				}
				var endpoint SessionTurnIndex
				if err := json.Unmarshal(response.Body.Bytes(), &endpoint); err != nil {
					t.Fatal(err)
				}
				flattened := flattenTurnIndexEntries(endpoint.Items)
				if endpoint.SessionID != "s1" || !reflect.DeepEqual(flattened, c.Expected) {
					t.Fatalf("endpoint=%+v expected=%+v", flattened, c.Expected)
				}
			}
			result := flattenTurnIndexEntries(navigableTurnItems(c.Turns))
			if !reflect.DeepEqual(result, c.Expected) {
				t.Fatalf("result=%+v expected=%+v", result, c.Expected)
			}
		})
	}
}

// flattenTurnIndexEntries 把「按小结分段」的目录展开回逐条用户发言，供只关心
// 「哪些发言可导航 / 顺序 / 标题」的黄金数据比对。分段本身由专门的测试覆盖。
func flattenTurnIndexEntries(items []SessionTurnIndexItem) []SessionTurnIndexItem {
	flattened := make([]SessionTurnIndexItem, 0, len(items))
	for _, item := range items {
		if len(item.Entries) == 0 {
			flattened = append(flattened, item)
			continue
		}
		for i, entry := range item.Entries {
			flat := SessionTurnIndexItem{EntryID: entry.EntryID, Preview: entry.Preview, CreatedAt: entry.CreatedAt}
			// 小结信息只附在段尾那次发言上，展开时跟着走。
			if i == len(item.Entries)-1 {
				flat.Recaption = item.Recaption
				flat.Artifacts = item.Artifacts
			}
			flattened = append(flattened, flat)
		}
	}
	return flattened
}

func TestTurnIndexReadsUserSpeechWithoutToolResults(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	entries := `{"id":"user","kind":"message","loop_name":"root","message":{"role":"user","content":"__FILE__:user.txt"}}
{"id":"tool","parent_id":"user","kind":"message","loop_name":"root","message":{"role":"tool","content":"__FILE__:tool.txt"}}
`
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(entries), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tool-results", "user.txt"), []byte("user speech"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "tool-results", "tool.txt"), []byte{255}, 0600); err != nil {
		t.Fatal(err)
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.TurnIndex(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil))
	if response.Code != 200 {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var result SessionTurnIndex
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 || result.Items[0].EntryID != "user" || result.Items[0].Preview != "user speech" {
		t.Fatalf("result=%+v", result)
	}
}

func TestNavigableTurnItemsFollowupSummary(t *testing.T) {
	starts := func(s string) *string { return &s }

	userTurn := func(id, text string) projections.TurnProjection {
		return projections.TurnProjection{
			TurnID:    id,
			LoopID:    "root",
			Role:      projections.RoleUser,
			StartedAt: starts("2026-01-01T00:00:00Z"),
			Blocks: []projections.ContentBlock{
				{Type: projections.ContentText, Content: text},
			},
		}
	}
	assistantTurn := func(id string, followup *projections.PostChatFollowup) projections.TurnProjection {
		return projections.TurnProjection{
			TurnID:           id,
			LoopID:           "root",
			Role:             projections.RoleAssistant,
			StartedAt:        starts("2026-01-01T00:00:01Z"),
			Blocks:           []projections.ContentBlock{{Type: projections.ContentText, Content: "答复"}},
			PostChatFollowup: followup,
		}
	}

	t.Run("透出 recaption 与交付物标记", func(t *testing.T) {
		followup := &projections.PostChatFollowup{
			Recaption:      "  生成了考勤表  ",
			FinalArtifacts: []projections.FinalArtifact{{Kind: "file", Target: "report.xlsx", Label: "考勤表"}},
		}
		turns := []projections.TurnProjection{
			userTurn("u1", "帮我做考勤表"),
			assistantTurn("a1", followup),
		}
		items := navigableTurnItems(turns)
		if len(items) != 1 {
			t.Fatalf("items=%+v", items)
		}
		got := items[0]
		if got.EntryID != "u1" || got.Preview != "帮我做考勤表" {
			t.Fatalf("item=%+v", got)
		}
		if got.Recaption == nil || *got.Recaption != "生成了考勤表" {
			t.Fatalf("recaption=%v", got.Recaption)
		}
		if len(got.Artifacts) != 1 || got.Artifacts[0].Target != "report.xlsx" || got.Artifacts[0].Label != "考勤表" {
			t.Fatalf("artifacts=%v", got.Artifacts)
		}
	})

	t.Run("recaption 为空与无交付物时不输出字段", func(t *testing.T) {
		turns := []projections.TurnProjection{
			userTurn("u1", "你好"),
			assistantTurn("a1", &projections.PostChatFollowup{FeedbackEligible: true}),
		}
		items := navigableTurnItems(turns)
		if len(items) != 1 || items[0].Recaption != nil || len(items[0].Artifacts) != 0 {
			t.Fatalf("items=%+v", items)
		}
	})

	t.Run("连续发言中间无助手回复不误挂,后轮小结归后轮", func(t *testing.T) {
		followup := &projections.PostChatFollowup{Recaption: "第一步完成"}
		turns := []projections.TurnProjection{
			userTurn("u1", "开始"),
			userTurn("u2", "继续"),
			assistantTurn("a1", followup),
		}
		items := navigableTurnItems(turns)
		// 方案甲：u1（无小结）并入它后面那个小结的段，和 u2 合成一段。
		if len(items) != 1 {
			t.Fatalf("items=%+v", items)
		}
		if len(items[0].Entries) != 2 || items[0].Entries[0].EntryID != "u1" || items[0].Entries[1].EntryID != "u2" {
			t.Fatalf("段内发言应为 u1,u2，got=%+v", items[0].Entries)
		}
		if items[0].EntryID != "u1" {
			t.Fatalf("段起点应为 u1，got=%s", items[0].EntryID)
		}
		if items[0].Recaption == nil || *items[0].Recaption != "第一步完成" {
			t.Fatalf("段小结应来自 u2，got=%v", items[0].Recaption)
		}
	})

	t.Run("助手在用户之前的小结不该挂到后续用户", func(t *testing.T) {
		followup := &projections.PostChatFollowup{Recaption: "旧轮"}
		turns := []projections.TurnProjection{
			assistantTurn("a0", followup),
			userTurn("u1", "新问题"),
		}
		// u1 后面没有任何助手，recaption 应为空。
		items := navigableTurnItems(turns)
		if len(items) != 1 || items[0].Recaption != nil {
			t.Fatalf("items=%+v", items)
		}
	})
}

// 分段聚合：每段从上一个小结之后开始，到下一个带小结的发言结束；没小结的轮并入
// 它后面那个小结的段；会话末尾还没等到小结的尾巴单独成段。
func TestNavigableTurnItemsGroupsBySummary(t *testing.T) {
	starts := func(s string) *string { return &s }
	userTurn := func(id, text string) projections.TurnProjection {
		return projections.TurnProjection{
			TurnID:    id,
			LoopID:    "root",
			Role:      projections.RoleUser,
			StartedAt: starts("2026-01-01T00:00:00Z"),
			Blocks:    []projections.ContentBlock{{Type: projections.ContentText, Content: text}},
		}
	}
	assistantTurn := func(id string, followup *projections.PostChatFollowup) projections.TurnProjection {
		return projections.TurnProjection{
			TurnID:           id,
			LoopID:           "root",
			Role:             projections.RoleAssistant,
			Blocks:           []projections.ContentBlock{{Type: projections.ContentText, Content: "答复"}},
			PostChatFollowup: followup,
		}
	}

	turns := []projections.TurnProjection{
		userTurn("u1", "第一段"),
		assistantTurn("a1", &projections.PostChatFollowup{Recaption: "小结一"}),
		userTurn("u2", "中间没小结"),
		assistantTurn("a2", nil),
		userTurn("u3", "第二段"),
		assistantTurn("a3", &projections.PostChatFollowup{Recaption: "小结二"}),
		userTurn("u4", "尾巴没小结"),
		assistantTurn("a4", nil),
	}
	items := navigableTurnItems(turns)
	if len(items) != 3 {
		t.Fatalf("items=%+v", items)
	}
	// 段1：u1
	if items[0].EntryID != "u1" || items[0].Recaption == nil || *items[0].Recaption != "小结一" || len(items[0].Entries) != 1 {
		t.Fatalf("seg0=%+v", items[0])
	}
	// 段2：u2、u3（u2 没小结，并入它在后面的小结段）
	if items[1].EntryID != "u2" || items[1].Recaption == nil || *items[1].Recaption != "小结二" {
		t.Fatalf("seg1=%+v", items[1])
	}
	if len(items[1].Entries) != 2 || items[1].Entries[0].EntryID != "u2" || items[1].Entries[1].EntryID != "u3" {
		t.Fatalf("seg1 entries=%+v", items[1].Entries)
	}
	// 段3：u4（末尾尾巴，无小结）
	if items[2].EntryID != "u4" || items[2].Recaption != nil || len(items[2].Entries) != 1 {
		t.Fatalf("seg2=%+v", items[2])
	}
}

func TestTurnIndexFollowupRecaptionEndToEnd(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	// 一轮对话：用户 → 助手回复 → 小结 annotation。小结挂在助手回复上，记录 recaption 与交付物。
	history := `{"kind": "session_header", "id": "s1", "timestamp": "2026-10-04T14:52:08.978323+00:00", "model": null, "intent": null}
{"id": "user-1", "kind": "message", "loop_name": "root", "message": {"role": "user", "content": "帮我做考勤表"}, "parent_id": null, "timestamp": "2026-10-04T14:52:09.000000+00:00"}
{"id": "assistant-1", "kind": "message", "loop_name": "root", "message": {"role": "assistant", "content": "已生成"}, "parent_id": "user-1", "timestamp": "2026-10-04T14:52:10.000000+00:00"}
{"kind": "post_chat_followup", "loop_name": "root", "data": {"assistant_entry_id": "assistant-1", "recaption": "生成了考勤统计表", "suggestions": [], "final_artifacts": [{"kind": "file", "target": "考勤表.xlsx", "label": "考勤表"}], "feedback_eligible": true}, "timestamp": "2026-10-04T14:52:11.000000+00:00"}
`
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(history), 0600); err != nil {
		t.Fatal(err)
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.TurnIndex(response, httptest.NewRequest(http.MethodGet, "/api/sessions/s1/turn-index", nil))
	if response.Code != 200 {
		t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
	}
	var result SessionTurnIndex
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Items) != 1 {
		t.Fatalf("items=%+v", result.Items)
	}
	item := result.Items[0]
	if item.EntryID != "user-1" {
		t.Fatalf("entry=%s", item.EntryID)
	}
	if item.Recaption == nil || *item.Recaption != "生成了考勤统计表" {
		t.Fatalf("recaption=%v (want 生成了考勤统计表)", item.Recaption)
	}
	if len(item.Artifacts) != 1 || item.Artifacts[0].Target != "考勤表.xlsx" {
		t.Fatalf("artifacts=%v", item.Artifacts)
	}
}
