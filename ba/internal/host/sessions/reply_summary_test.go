package sessions

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestLatestReplyUsesVisibleTextOnActiveBranch(t *testing.T) {
	const at = "2026-11-23T00:00:00Z"
	message := func(id, parent, role string, content any) Entry {
		raw, err := json.Marshal(map[string]any{"role": role, "content": content})
		if err != nil {
			t.Fatal(err)
		}
		return Entry{Kind: "message", ID: id, ParentID: parent, Timestamp: at, Message: raw}
	}
	visible := strings.Repeat("界", 501)
	entries := []Entry{
		message("parent", "", "user", "输入"),
		message("kept", "parent", "assistant", []map[string]string{
			{"type": "reasoning", "text": "不应读取"},
			{"type": "text", "text": visible},
		}),
		message("abandoned", "parent", "assistant", "弃用分支"),
		message("reasoning", "kept", "assistant", []map[string]string{{"type": "reasoning", "text": "隐藏"}}),
	}
	summary, err := LatestReplyAt("", "", HistoryFromEntries(entries), 500)
	if err != nil {
		t.Fatal(err)
	}
	if summary == nil || summary.At != at || summary.Text != strings.Repeat("界", 500) || utf8.RuneCountInString(summary.Text) != 500 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
}
