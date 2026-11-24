package server

import (
	"bufio"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type historyBenchResponse struct {
	status int
	header http.Header
}

func (w *historyBenchResponse) Header() http.Header         { return w.header }
func (w *historyBenchResponse) WriteHeader(status int)      { w.status = status }
func (w *historyBenchResponse) Write(p []byte) (int, error) { return len(p), nil }

func BenchmarkHistoryMessages150MiB(b *testing.B) {
	root := b.TempDir()
	dir := filepath.Join(root, "s1", ".blade", "history")
	if err := os.MkdirAll(filepath.Join(root, "s1", "workspace"), 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		b.Fatal(err)
	}
	f, err := os.Create(filepath.Join(dir, "session.jsonl"))
	if err != nil {
		b.Fatal(err)
	}
	out := bufio.NewWriter(f)
	parent := ""
	body := strings.Repeat("x", 1<<20)
	for i := 0; i < 150; i++ {
		fmt.Fprintf(out, `{"kind":"message","id":"u%d","parent_id":%q,"input_run_id":"r%d","message":{"role":"user","content":"hello"}}%s`, i, parent, i, "\n")
		fmt.Fprintf(out, `{"kind":"message","id":"m%d","parent_id":"u%d","input_run_id":"r%d","message":{"role":"tool","tool_call_id":"t%d","content":%q}}%s`, i, i, i, i, body, "\n")
		parent = fmt.Sprintf("m%d", i)
	}
	fmt.Fprintln(out, `{"kind":"context","id":"ctx","parent_id":"m149","message":{"role":"user","content":"context"},"data":{"full_content":"private"}}`)
	fmt.Fprintln(out, `{"kind":"message","id":"fork","parent_id":"u149","activate_branch":false,"message":{"role":"assistant","content":"alternate"}}`)
	fmt.Fprintln(out, `{"kind":"rewind_marker","target_id":"ctx"}`)
	fmt.Fprintln(out, `{"kind":"ask_user_answer","run_id":"r149","data":{"answer":"yes"}}`)
	fmt.Fprintln(out, `{"kind":"run_start","run_id":"r150","model_recovery_from":"r149","run_spec":{"private":true}}`)
	if err := out.Flush(); err != nil {
		b.Fatal(err)
	}
	if err := f.Close(); err != nil {
		b.Fatal(err)
	}
	for _, tc := range []struct {
		name, query string
		parallel    int
	}{
		{"run", "?input_run_id=r149", 1}, {"tool", "?tool_call_id=t149", 1}, {"inputs", "?scope=inputs", 1},
		{"all", "", 1}, {"all8", "", 8},
	} {
		for _, warm := range []bool{false, true} {
			mode := "cold"
			if warm {
				mode = "warm"
			}
			b.Run(tc.name+"/"+mode, func(b *testing.B) {
				benchmarkRoot := b.TempDir()
				ids := make([]string, 1)
				if !warm {
					ids = make([]string, b.N)
				}
				for i := range ids {
					id := fmt.Sprintf("%s-%d", strings.ReplaceAll(b.Name(), "/", "-"), i)
					target := filepath.Join(benchmarkRoot, id, ".blade", "history")
					if err := os.MkdirAll(filepath.Join(benchmarkRoot, id, "workspace"), 0700); err != nil {
						b.Fatal(err)
					}
					if err := os.MkdirAll(target, 0700); err != nil {
						b.Fatal(err)
					}
					if err := os.Link(f.Name(), filepath.Join(target, "session.jsonl")); err != nil {
						b.Fatal(err)
					}
					ids[i] = id
				}
				h, err := NewHistoryHandler(NewFileHistoryLoader(benchmarkRoot), nil)
				if err != nil {
					b.Fatal(err)
				}
				request := func(id, query string) {
					r := httptest.NewRequest("GET", "/api/sessions/"+id+"/messages"+query, nil)
					r.SetPathValue("session_id", id)
					w := &historyBenchResponse{header: make(http.Header)}
					h.Messages(w, r)
					if w.status != 200 {
						b.Errorf("HTTP %d", w.status)
					}
				}
				if warm {
					request(ids[0], tc.query)
				}
				b.ReportAllocs()
				cpu := benchHistoryCPU()
				b.ResetTimer()
				for i := 0; i < b.N; i++ {
					id := ids[i%len(ids)]
					if tc.parallel == 1 {
						request(id, tc.query)
						continue
					}
					var group sync.WaitGroup
					start := make(chan struct{})
					for j := 0; j < tc.parallel; j++ {
						group.Go(func() { <-start; request(id, tc.query) })
					}
					close(start)
					group.Wait()
				}
				b.StopTimer()
				b.ReportMetric(float64(benchHistoryCPU()-cpu)/float64(b.N), "cpu-ns/op")
			})
		}
	}
}

func benchHistoryCPU() time.Duration {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return 0
	}
	return time.Duration(usage.Utime.Nano() + usage.Stime.Nano())
}
