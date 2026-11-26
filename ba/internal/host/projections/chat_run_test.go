package projections

import "testing"

func TestChatRunWallTimeAcrossModelTurnsAndAppend(t *testing.T) {
	start := func(id string) map[string]any {
		return map[string]any{"kind": "run_start", "run_id": id, "timestamp": "2026-11-26T10:00:00Z"}
	}
	model := func(id, run string) map[string]any {
		return map[string]any{"kind": "message", "id": id, "input_run_id": run, "message": map[string]any{"role": "assistant", "content": id, "_duration_ms": 1000}}
	}
	end := func(id string, ms int) map[string]any {
		return map[string]any{"kind": "run_end", "run_id": id, "status": "completed", "duration_ms": ms}
	}
	reducer := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	if err := reducer.Append([]map[string]any{start("fast"), model("one", "fast"), end("fast", 1100), start("slow"), model("two", "slow"), model("three", "slow")}, nil); err != nil {
		t.Fatal(err)
	}
	active := reducer.Changed()
	if err := reducer.Append([]map[string]any{end("slow", 7900)}, nil); err != nil {
		t.Fatal(err)
	}
	for i, turn := range reducer.Turns() {
		want := 7900
		if i == 0 {
			want = 1100
		}
		if turn.ChatRun == nil || turn.ChatRun.DurationMS == nil || *turn.ChatRun.DurationMS != want || *turn.DurationMS != 1000 {
			t.Fatalf("turn %s timing %+v", turn.TurnID, turn.ChatRun)
		}
	}
	if active[1].ChatRun.DurationMS != nil || len(reducer.Changed()) != 0 {
		t.Fatal("terminal timing mutated a prior snapshot or dirtied message bodies")
	}
}

func TestChatRunStopAfterPause(t *testing.T) {
	records := []map[string]any{
		{"kind": "run_start", "run_id": "r", "timestamp": "2026-11-26T10:00:00Z"},
		{"kind": "message", "id": "a", "input_run_id": "r", "message": map[string]any{"role": "assistant", "content": "question"}},
		{"kind": "run_end", "run_id": "r", "status": "waiting_for_input", "duration_ms": 2500},
		{"kind": "run_end", "run_id": "r", "status": "interrupted", "duration_ms": 2500},
	}
	r := NewHistoryReducer(NewBuilder(BuilderOptions{}))
	for _, entry := range records {
		if err := r.Append([]map[string]any{entry}, nil); err != nil {
			t.Fatal(err)
		}
	}
	for _, input := range []HistoryInput{
		{Entries: records, AllEntries: records, BranchSelected: true},
		{Entries: records[1:3], RunControls: records, BranchSelected: true},
	} {
		cold, err := NewBuilder(BuilderOptions{}).NewHistoryReducer(input)
		if err != nil {
			t.Fatal(err)
		}
		for _, reducer := range []*HistoryReducer{r, cold} {
			run := reducer.Turns()[0].ChatRun
			if run == nil || run.Status != "cancelled" || run.DurationMS == nil || *run.DurationMS != 2500 {
				t.Fatalf("stop after pause: %+v", run)
			}
		}
	}
}
