package server

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
)

func TestStreamSourceRootProgressSurvivesChildScanError(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n")
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	ctx := context.Background()
	if _, err := s.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(ctx, 0, runnerstream.Scope{}); err != nil {
		t.Fatal(err)
	}
	children := filepath.Join(filepath.Dir(path), "subagents")
	if err := os.MkdirAll(children, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(children, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(children, 0700)
	if _, err := os.ReadDir(children); err == nil {
		t.Skip("filesystem does not enforce directory permissions")
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("{\"kind\":\"message\",\"id\":\"a1\",\"parent_id\":\"u1\",\"log_seq\":2,\"message\":{\"role\":\"assistant\",\"content\":\"answer\"}}\n")
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Refresh(ctx); err == nil || len(s.cache) != 0 {
		t.Fatal("child failure retained a stale root catch-up", err)
	}
	if err := os.Chmod(children, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	records, err := s.Read(ctx, 0, runnerstream.Scope{})
	if err != nil || len(records) != 2 {
		t.Fatal("retry omitted the appended root record", records, err)
	}
}

func TestStreamSourceRebuildsAppendedRewind(t *testing.T) {
	root, path := replayFile(t, "{\"kind\":\"message\",\"id\":\"u1\",\"log_seq\":1,\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n")
	s := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || rebuilt {
		t.Fatal(rebuilt, err)
	}
	before, err := s.Read(context.Background(), 0, runnerstream.Scope{})
	if err != nil || len(before) == 0 {
		t.Fatal(before, err)
	}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || rebuilt {
		t.Fatal(rebuilt, err)
	}
	after, err := s.Read(context.Background(), 0, runnerstream.Scope{})
	if err != nil || len(after) == 0 || &before[0] != &after[0] {
		t.Fatal("unchanged repair discarded cached catch-up", err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString("{\"kind\":\"rewind_marker\",\"log_seq\":2,\"target_id\":\"u1\"}\n")
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	if rebuilt, err := s.Refresh(context.Background()); err != nil || !rebuilt {
		t.Fatal(rebuilt, err)
	}
	if len(s.cache) != 0 {
		t.Fatal("rewind retained old catch-up records")
	}
}

// Exercise the actual subscription source, including its status scope filter.
func TestStreamSourceEconomicalLifecycleMatchesSelectedHistory(t *testing.T) {
	for _, statusOnly := range []bool{false, true} {
		for _, branch := range []string{"a", "b"} {
			for _, terminal := range []string{"running", "completed", "interrupted", "failed"} {
				t.Run(fmt.Sprintf("status=%t/branch=%s/%s", statusOnly, branch, terminal), func(t *testing.T) {
					data := `{"kind":"message","id":"a","log_seq":1,"loop_name":"root","message":{"role":"user","content":"a"}}
{"kind":"message","id":"b","log_seq":2,"loop_name":"root","message":{"role":"user","content":"b"}}
{"kind":"rewind_marker","log_seq":3,"target_id":"` + branch + `"}
{"kind":"run_start","parent_id":"a","log_seq":4,"run_id":"maintenance","economical_compaction":true,"run_spec":{"start_reason":"manual-compaction","branch_tip":"a"}}
`
					root, path := replayFile(t, data)
					scope := runnerstream.Scope{Status: statusOnly}
					read := func(source *runnerStreamSource, after uint64) []map[string]any {
						t.Helper()
						if _, err := source.Refresh(context.Background()); err != nil {
							t.Fatal(err)
						}
						records, err := source.Read(context.Background(), after, scope)
						if err != nil {
							t.Fatal(err)
						}
						return records
					}
					check := func(records []map[string]any, want string) {
						t.Helper()
						kinds := []string{}
						for _, record := range records {
							for _, event := range record["events"].([]map[string]any) {
								kind, _ := event["type"].(string)
								if strings.HasPrefix(kind, "compaction:") {
									kinds = append(kinds, kind)
									if event["payload"].(map[string]any)["compaction_id"] != "maintenance" {
										t.Fatal(event)
									}
								}
							}
						}
						if strings.Join(kinds, ",") != want {
							t.Fatalf("lifecycle=%v want=%s", kinds, want)
						}
					}
					source := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
					want := ""
					if branch == "a" {
						want = "compaction:start"
					}
					check(read(source, 0), want)
					if terminal != "running" {
						file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
						if err != nil {
							t.Fatal(err)
						}
						_, err = fmt.Fprintf(file, "{\"kind\":\"run_end\",\"log_seq\":5,\"run_id\":\"maintenance\",\"economical_compaction\":true,\"compaction_run\":true,\"status\":%q}\n", terminal)
						file.Close()
						if err != nil {
							t.Fatal(err)
						}
						end := map[string]string{"completed": "compaction:end", "interrupted": "compaction:abort", "failed": "compaction:error"}[terminal]
						next := ""
						if branch == "a" {
							next = end
							want += "," + end
						}
						check(read(source, 4), next)
					}
					// A fresh subscription must reconstruct the same selected lifecycle.
					fresh := &runnerStreamSource{reader: RunnerLogReader{Workspace: root, SessionID: "s1"}}
					check(read(fresh, 0), want)
					// Compare actual REST projection for this same persisted branch.
					projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder { return projections.NewBuilder(projections.BuilderOptions{}) })
					snapshot := snapshotFromEntries(fresh.reader.entries)
					turns, err := projector.ProjectHistorySnapshot(context.Background(), snapshot, true)
					if err != nil {
						t.Fatal(err)
					}
					count := 0
					for _, turn := range turns {
						if turn.Kind == projections.KindCompaction {
							count++
							wantStatus := map[string]projections.TurnStatus{"running": projections.StatusStreaming, "completed": projections.StatusCompleted, "interrupted": projections.StatusInterrupted, "failed": projections.StatusFailed}[terminal]
							if turn.TurnID != "compaction:maintenance" || turn.Status != wantStatus {
								t.Fatalf("REST identity/status=%+v", turn)
							}
						}
					}
					expected := 0
					if branch == "a" {
						expected = 1
					}
					if count != expected {
						raw, _ := json.Marshal(turns)
						t.Fatalf("REST count=%d: %s", count, raw)
					}
				})
			}
		}
	}
}
