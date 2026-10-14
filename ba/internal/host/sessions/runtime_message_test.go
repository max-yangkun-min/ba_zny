package sessions

import "testing"

func TestCompletedPlanDropsInternalCompactionOnlyAfterFinalSummary(t *testing.T) {
	entries := []Entry{
		{ID: "before", Kind: "message"},
		{ID: "enter", Kind: "planning_enter"},
		{ID: "draft", Kind: "message"},
		{ID: "compact", Kind: "compaction"},
		{ID: "exit", Kind: "planning_exit"},
		{ID: "final", Kind: "planning_summary"},
	}
	for _, tc := range []struct {
		name string
		end  int
		want []string
	}{
		{"active", 4, []string{"before", "draft", "compact"}},
		{"awaiting_summary", 5, []string{"before", "draft", "compact"}},
		{"completed", 6, []string{"before", "final"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := FoldPlanningEntries(entries[:tc.end])
			if len(got) != len(tc.want) {
				t.Fatalf("entries: %+v", got)
			}
			for i := range got {
				if got[i].ID != tc.want[i] {
					t.Fatalf("entries: %+v", got)
				}
			}
		})
	}
}
