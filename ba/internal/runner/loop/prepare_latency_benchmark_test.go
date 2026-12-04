package loop

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type benchmarkPrepareServer struct {
	s1HTTPModelServer
	calls       int
	prepareTime time.Duration
	version     string
}

func (s *benchmarkPrepareServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	started := time.Now()
	s.calls++
	prepared, err := fixturePreparedRun(ctx, s, lookup)
	prepared.HistoryVersion = s.version
	s.prepareTime += time.Since(started)
	return prepared, err
}

func prepareStageSums(b *testing.B) map[string]float64 {
	b.Helper()
	families, err := observability.Registry.Gather()
	if err != nil {
		b.Fatal(err)
	}
	stages := map[string]float64{}
	for _, family := range families {
		if family.GetName() != "blade_agent_stage_duration_seconds" {
			continue
		}
		for _, metric := range family.Metric {
			stages[metric.Label[0].GetValue()] = metric.Histogram.GetSampleSum()
		}
	}
	return stages
}

func BenchmarkPrepareFirstHTTP(b *testing.B) {
	ctx := context.Background()
	workspace := b.TempDir()
	historyDir := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(historyDir, 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		b.Fatal(err)
	}
	path := filepath.Join(historyDir, "session.jsonl")
	file, err := os.Create(path)
	if err != nil {
		b.Fatal(err)
	}
	out := bufio.NewWriter(file)
	content := strings.Repeat("x", 3200)
	tip := ""
	for i := 0; i < 16000; i++ {
		id := fmt.Sprintf("entry-%d", i)
		if _, err := fmt.Fprintf(out, "{\"kind\":\"message\",\"id\":%q,\"parent_id\":%q,\"loop_name\":\"root\",\"message\":{\"role\":\"user\",\"content\":%q}}\n", id, tip, content); err != nil {
			b.Fatal(err)
		}
		tip = id
	}
	if err := out.Flush(); err != nil {
		b.Fatal(err)
	}
	if err := file.Close(); err != nil {
		b.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		b.Fatal(err)
	}
	appendEntry := func(entry sessions.Entry) {
		entry.ParentID, entry.LoopName = tip, "root"
		if _, err := writer.AppendImages(ctx, entry); err != nil {
			b.Fatal(err)
		}
		tip = entry.ID
	}
	for i := 0; i < 12; i++ {
		id := fmt.Sprintf("tool-%d", i)
		appendEntry(sessions.Entry{Kind: "message", ID: id, Message: json.RawMessage(fmt.Sprintf("{\"role\":\"tool\",\"tool_call_id\":%q,\"content\":%q}", id, id+strings.Repeat("result ", 18000)))})
	}
	appendEntry(sessions.Entry{Kind: "compaction", ID: "compacted", Message: json.RawMessage(`{"role":"user","content":"summary"}`), Extra: map[string]json.RawMessage{"data": json.RawMessage(fmt.Sprintf(`{"summary_range":{"start_entry_id":"entry-0","end_entry_id":%q}}`, tip))}})
	if err := writer.Close(); err != nil {
		b.Fatal(err)
	}
	assets, err := os.ReadDir(filepath.Join(historyDir, "tool-results"))
	if err != nil || len(assets) != 12 {
		b.Fatalf("external tool assets=%d: %v", len(assets), err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		b.Fatal(err)
	}
	version := fmt.Sprintf("%x", sha256.Sum256(original))
	if destination := os.Getenv("ISSUE4885_BENCH_JOURNAL"); destination != "" {
		if err := os.WriteFile(destination, original, 0600); err != nil {
			b.Fatal(err)
		}
	}

	for _, name := range []string{"begin_preparation", "writer_open", "writer_entries", "validate_version", "history_materialization", "first_http", "full_limit"} {
		b.Run(name, func(b *testing.B) {
			var started time.Time
			firstRequest := make(chan time.Time, 1)
			endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case firstRequest <- time.Now():
				default:
				}
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
			}))
			defer endpoint.Close()
			mini := miniredis.RunT(b)
			queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: mini.Addr()})}
			defer queue.Client.Close()
			if err := queue.Init(ctx); err != nil {
				b.Fatal(err)
			}
			spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", Model: "bench", Provider: serverapi.Provider{Model: "bench"}, MaxTurns: 1, CWD: filepath.Join(workspace, "s1", "workspace"), Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}
			service := &benchmarkPrepareServer{s1HTTPModelServer: s1HTTPModelServer{url: endpoint.URL, fakeServer: fakeServer{spec: spec}}, version: version}
			engine := &Engine{Redis: queue, Workspace: workspace, Server: service, Model: llm.New(), RunnerID: "benchmark", UserLimit: 1, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return &fakeTool{}, nil
			}}
			if name == "full_limit" {
				lease := runner.Lease{Redis: queue, SessionID: "busy", RunnerID: "other", UserID: "alice"}
				if err := lease.Acquire(ctx, 1); err != nil {
					b.Fatal(err)
				}
			}
			request := runner.RunRequest{SessionID: "s1", UserID: "alice", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"benchmark"`)}}
			var toHTTP time.Duration
			before := prepareStageSums(b)
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				b.StopTimer()
				request.RunID = fmt.Sprintf("bench-%s-%d", name, i)
				var w *sessions.Writer
				if name == "writer_entries" || name == "history_materialization" {
					w, err = sessions.OpenWriter(workspace, "s1", nil)
					if err != nil {
						b.Fatal(err)
					}
					if name == "history_materialization" {
						if _, err := w.Entries(); err != nil {
							b.Fatal(err)
						}
					}
				}
				if name == "first_http" {
					if err := os.WriteFile(path, original, 0600); err != nil {
						b.Fatal(err)
					}
				}
				b.StartTimer()
				switch name {
				case "begin_preparation":
					_, _, err = queue.BeginPreparation(ctx, workspace, runner.PendingRun{Request: request})
				case "writer_open":
					w, err = (runner.HistoryWrites{Workspace: workspace, Queue: queue}).Open(ctx, "s1")
				case "writer_entries":
					_, err = w.Entries()
				case "validate_version":
					err = sessions.ValidatePrepareVersion(workspace, "s1", version)
				case "history_materialization":
					_, err = w.History()
				case "first_http", "full_limit":
					started = time.Now()
					_, err = queue.SubmitRun(ctx, request)
					if err != nil {
						b.Fatal(err)
					}
					claims, claimErr := queue.ClaimNew(ctx, "benchmark", 1)
					if claimErr != nil || len(claims) != 1 {
						b.Fatalf("claims=%d error=%v", len(claims), claimErr)
					}
					attempts := 1
					if name == "full_limit" {
						attempts = 3
					}
					for j := 0; j < attempts; j++ {
						err = engine.Run(ctx, claims[0])
						if name == "full_limit" && !errors.Is(err, runner.ErrUserLimit) {
							b.Fatalf("expected limit: %v", err)
						}
					}
					if name == "full_limit" {
						err = queue.AckRun(ctx, claims[0].ID)
					} else if err == nil {
						var firstHTTP time.Time
						select {
						case firstHTTP = <-firstRequest:
						default:
						}
						if firstHTTP.Before(started) {
							b.Fatal("first request did not reach mock")
						}
						toHTTP += firstHTTP.Sub(started)
					}
				}
				b.StopTimer()
				if w != nil {
					_ = w.Close()
				}
				if err != nil {
					b.Fatal(err)
				}
			}
			if name == "first_http" || name == "full_limit" {
				b.ReportMetric(float64(service.calls)/float64(b.N), "prepare/op")
				b.ReportMetric(float64(service.prepareTime.Nanoseconds())/float64(b.N), "prepare-ns/op")
			}
			if name == "first_http" {
				for stage, sum := range prepareStageSums(b) {
					if delta := sum - before[stage]; delta > 0 {
						b.ReportMetric(delta*1e3/float64(b.N), stage+"-ms/op")
					}
				}
			}
			if toHTTP > 0 {
				b.ReportMetric(float64(toHTTP.Nanoseconds())/float64(b.N), "first-http-ns/op")
			}
		})
	}
}
