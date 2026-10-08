package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestRunnerHistoryAppendProcessesOnlySuffix(t *testing.T) {
	for _, count := range []int{10, 1000, 10000} {
		t.Run(fmt.Sprint(count), func(t *testing.T) {
			data := ""
			for i := 1; i <= count; i++ {
				parent := ""
				if i > 1 {
					parent = fmt.Sprint(i - 1)
				}
				data += fmt.Sprintf("{\"kind\":\"message\",\"log_seq\":%d,\"id\":\"%d\",\"parent_id\":\"%s\",\"message\":{\"role\":\"assistant\",\"content\":\"old\"}}\n", i, i, parent)
			}
			root, path := replayFile(t, data)
			reader := RunnerLogReader{Workspace: root, SessionID: "s1"}
			if _, err := reader.Read(context.Background(), 0); err != nil {
				t.Fatal(err)
			}
			reducer := reader.projections[readerScope{}].reducer
			before := reducer.RecordsProcessed
			file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				t.Fatal(err)
			}
			fmt.Fprintf(file, "{\"kind\":\"message\",\"log_seq\":%d,\"id\":\"new\",\"parent_id\":\"%d\",\"message\":{\"role\":\"assistant\",\"content\":\"new\"}}\n", count+1, count)
			fmt.Fprintf(file, "{\"kind\":\"step_start\",\"log_seq\":%d,\"turn_id\":\"live\"}\n", count+2)
			file.Close()
			wires, err := reader.Read(context.Background(), uint64(count))
			if err != nil {
				t.Fatal(err)
			}
			if reducer != reader.projections[readerScope{}].reducer || reducer.RecordsProcessed-before != 2 || len(replayTurns(wires)) != 1 {
				t.Fatal("ordinary append rebuilt old history")
			}
			for i := 0; i < 100; i++ {
				events, err := reader.ProjectTemporary(map[string]any{"session_id": "s1", "kind": "llm_delta", "step_log_seq": float64(count + 2), "payload": map[string]any{"content": "x"}})
				if err != nil || len(events) != 1 {
					t.Fatalf("delta=%v error=%v", events, err)
				}
			}
			if reducer.RecordsProcessed-before != 2 {
				t.Fatal("token replayed persistent history")
			}
			t.Logf("history=%d new_records=2 new_turns=1 token_lookups=100 token_history_records=0", count)
		})
	}
}

func TestRunnerHistoryRewriteRebuildsREST(t *testing.T) {
	for _, op := range []string{"rewind", "truncate", "atomic", "branch", "compaction", "child-tail"} {
		t.Run(op, func(t *testing.T) {
			data := `{"kind":"message","log_seq":1,"id":"u","message":{"role":"user","content":"question"}}
{"kind":"message","log_seq":2,"id":"a","parent_id":"u","message":{"role":"assistant","content":"old answer"}}
`
			root, path := replayFile(t, data)
			if op == "child-tail" {
				childDir := filepath.Join(filepath.Dir(path), "subagents")
				if err := os.MkdirAll(childDir, 0755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(childDir, "agent-child.jsonl"), []byte(`{"kind":"message","id":"child","loop_name":"agent:child","message":{"role":"assistant","content":"child answer"}}`+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			source := runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
			if _, err := source.Refresh(context.Background()); err != nil {
				t.Fatal(err)
			}
			if _, err := source.reader.ReadCached(context.Background(), 0); err != nil {
				t.Fatal(err)
			}
			old := source.reader.projections[readerScope{}].reducer
			marker := map[string]any{"kind": "rewind_marker", "log_seq": 3, "target_id": "u"}
			switch op {
			case "truncate", "atomic":
				data = `{"kind":"message","log_seq":1,"id":"u","message":{"role":"user","content":"question"}}` + "\n"
				marker = map[string]any{"kind": "truncate", "log_seq": 20, "epoch": 1}
			case "branch":
				marker = map[string]any{"kind": "message", "log_seq": 3, "id": "branch", "parent_id": "u", "message": map[string]any{"role": "assistant", "content": "branch answer"}}
			case "child-tail":
				marker = map[string]any{"kind": "message", "log_seq": 3, "id": "next", "parent_id": "a", "message": map[string]any{"role": "assistant", "content": "next answer"}}
			case "compaction":
				marker = map[string]any{"kind": "compaction", "id": "c", "parent_id": "a", "log_seq": 3, "data": map[string]any{"status": "completed", "summary": "short"}}
			}
			raw, _ := json.Marshal(marker)
			if op == "atomic" {
				os.WriteFile(path+".new", append([]byte(data), append(raw, '\n')...), 0600)
				os.Rename(path+".new", path)
			} else if op == "truncate" {
				os.WriteFile(path, append([]byte(data), append(raw, '\n')...), 0600)
			} else {
				f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
				f.Write(append(raw, '\n'))
				f.Close()
			}
			rebuilt, err := source.Refresh(context.Background())
			if err != nil || !rebuilt {
				t.Fatalf("rebuilt=%v err=%v", rebuilt, err)
			}
			records, err := source.reader.ReadCached(context.Background(), 0)
			if err != nil {
				t.Fatal(err)
			}
			if old == source.reader.projections[readerScope{}].reducer {
				t.Fatal("rewrite reused reducer")
			}
			history, err := sessions.ReadHistoryAt(root, "s1")
			if err != nil {
				t.Fatal(err)
			}
			projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
				return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
			})
			snapshot := snapshotFromEntries(history.Entries)
			snapshot.Subagents = history.Subagents
			rest, err := projector.ProjectHistorySnapshot(context.Background(), snapshot, false)
			if err != nil {
				t.Fatal(err)
			}
			a, _ := json.Marshal(rest)
			b, _ := json.Marshal(replayTurns(records))
			if string(a) != string(b) {
				t.Fatalf("REST=%s push=%s", a, b)
			}
		})
	}
}
