package sessions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func detailEvidenceJournal(t *testing.T) (workspace, path string) {
	t.Helper()
	workspace = t.TempDir()
	session := filepath.Join(workspace, "s")
	history := filepath.Join(session, ".blade", "history")
	for _, dir := range []string{filepath.Join(session, "workspace"), history} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	return workspace, filepath.Join(history, "session.jsonl")
}

func TestSessionActivePlanUsesCommittedRootBranch(t *testing.T) {
	workspace, path := detailEvidenceJournal(t)
	const base = `{"kind":"session_header","id":"s"}
{"kind":"message","id":"start","message":{"role":"user"}}
{"kind":"plan_update","id":"first","parent_id":"start","data":{"plan_id":"first"}}
{"kind":"plan_update","id":"abandoned","parent_id":"first","data":{"plan_id":"abandoned"}}
{"kind":"rewind_marker","target_id":"first"}
{"kind":"plan_update","id":"child","parent_id":"first","loop_name":"subagent"}
{"kind":"run_end","id":"control"}
`
	const last = `{"kind":"plan_update","id":"invalid","parent_id":"child","loop_name":"root","data":false}`
	for _, tc := range []struct{ body, tip, latest string }{
		{"", "", ""},
		{base[:strings.Index(base, "{\"kind\":\"plan_update\"")], "start", ""},
		{base, "child", "first"},
		{base + last, "child", "first"},
		{base + "\xff", "child", "first"},
		{base + `{"kind":"plan_update","log_seq":0}`, "child", "first"},
		{base + last + "\n", "invalid", "invalid"},
		{base + `{"kind":"plan_update","id":"legacy","parent_id":"child","data":{"plan_id":"legacy","metric":NaN}}` + "\n", "legacy", "legacy"},
	} {
		// Use atomic replacement so each case has a distinct file identity.
		if tc.body != "" {
			if err := os.WriteFile(path+".new", []byte(tc.body), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(path+".new", path); err != nil {
				t.Fatal(err)
			}
		}
		tip, latest, err := ReadSessionActivePlanAt(t.Context(), workspace, "s")
		id := ""
		if latest != nil {
			id = latest.ID
		}
		if err != nil || tip != tc.tip || id != tc.latest {
			t.Fatalf("tip=%q plan=%q err=%v; want tip=%q plan=%q", tip, id, err, tc.tip, tc.latest)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := ReadSessionActivePlanAt(ctx, workspace, "s"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled detail read: %v", err)
	}
}

func TestRequestEvidenceIndexUpdatesAndReadPurity(t *testing.T) {
	workspace, path := detailEvidenceJournal(t)
	const header = `{"kind":"session_header","id":"s"}` + "\n"
	const input = `{"kind":"message","id":"u","client_request_id":"input","input_run_id":"run","message":{"role":"user"}}` + "\n"
	const approve = `{"kind":"plan_update","id":"p","client_request_id":"approval","approved_request_id":"approval","input_run_id":"approved"}` + "\n"
	const reject = `{"kind":"run_end","client_request_id":"reject","run_id":"rejected","status":"failed","pre_llm_rejected":true}` + "\n"
	const boundary = `{"kind":"truncate","import_boundary":true}` + "\n"
	body := header + input

	check := func(id, status, run string, rejected bool) {
		t.Helper()
		e, err := ReadRequestEvidenceContextAt(t.Context(), workspace, "s", id)
		if err != nil || e.Status != status || e.ExecutionID != run || e.PreLLMRejected != rejected || e.RequestID != id {
			t.Fatalf("looking up %q: %+v, %v", id, e, err)
		}
	}
	write := func(target, data string) {
		t.Helper()
		if err := os.WriteFile(target, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	appendJournal := func(lines string) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(lines)
		if err := errors.Join(err, f.Close()); err != nil {
			t.Fatal(err)
		}
		body += lines
	}

	write(path, body)
	check("input", "consumed", "run", false)
	check("approval", "not_found", "", false)
	appendJournal(approve + reject + `{"kind":"run_start","client_request_id":null}
{"kind":"message","message":{"role":"assistant"},"client_request_id":123}
{"kind":"message","id":"anonymous","message":{"role":"user"},"client_request_id":null}
`)
	check("input", "consumed", "run", false)
	check("approval", "consumed", "approved", false)
	check("reject", "consumed", "rejected", true)
	appendJournal(boundary + approve)
	check("input", "not_found", "", false)
	check("approval", "consumed", "approved", false)
	got, err := os.ReadFile(path)
	if err != nil || string(got) != body {
		t.Fatalf("journal changed: %v", err)
	}
	files, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(files) != 1 || files[0].Name() != "session.jsonl" {
		t.Fatalf("history directory changed: %v, %v", files, err)
	}
	write(path, header)
	check("approval", "not_found", "", false)
	write(path+".restored", header+input)
	oldTime := time.Unix(1_600_000_000, 0)
	if err := os.Chtimes(path+".restored", oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".restored", path); err != nil {
		t.Fatal(err)
	}
	check("input", "consumed", "run", false)

	for name, invalid := range map[string]string{
		"complete line without newline": strings.TrimSuffix(reject, "\n"),
		"invalid UTF-8":                 "\xff\n",
		"empty kind":                    "{}\n",
		"missing role":                  `{"kind":"message","message":{}}` + "\n",
		"invalid message":               `{"kind":"message","message":[]}` + "\n",
		"non-string request ID":         `{"kind":"message","message":{"role":"user"},"client_request_id":123}` + "\n",
	} {
		t.Run(name, func(t *testing.T) {
			write(path, header+input)
			check("input", "consumed", "run", false)
			appendJournal(invalid)
			if _, err := ReadRequestEvidenceContextAt(t.Context(), workspace, "s", "input"); err == nil {
				t.Fatal("corruption after a valid index was accepted")
			}
		})
	}
	write(path, strings.Replace(header, `"s"`, `"other"`, 1))
	if _, err := ReadRequestEvidenceContextAt(t.Context(), workspace, "s", "input"); err == nil {
		t.Fatal("mismatched session header was accepted")
	}
}

func TestRequestEvidenceSnapshotAfterAppendAndTruncate(t *testing.T) {
	workspace, path := detailEvidenceJournal(t)
	const header = `{"kind":"session_header","id":"s"}` + "\n"
	const input = `{"kind":"message","id":"u","client_request_id":"input","input_run_id":"run","message":{"role":"user"}}` + "\n"
	if err := os.WriteFile(path, []byte(header), 0600); err != nil {
		t.Fatal(err)
	}
	version := func() messageVersion {
		t.Helper()
		var version messageVersion
		err := withMessageJournal(t.Context(), workspace, "s", func(_ *os.File, _ historyOpenFunc, v messageVersion) error {
			version = v
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return version
	}
	beforeAppend := version()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(input)
	if err := errors.Join(err, f.Close()); err != nil {
		t.Fatal(err)
	}
	prefix, err := readRequestEvidenceIndex(t.Context(), workspace, "s", beforeAppend, nil)
	if err != nil || len(prefix.requests) != 0 {
		t.Fatalf("frozen prefix: %v, %v", prefix, err)
	}
	beforeTruncate := version()
	if err := os.Truncate(path, int64(len(header))); err != nil {
		t.Fatal(err)
	}
	if _, err := readRequestEvidenceIndex(t.Context(), workspace, "s", beforeTruncate, prefix); !errors.Is(err, ErrPathChanged) {
		t.Fatalf("stale snapshot error: %v", err)
	}
	e, err := ReadRequestEvidenceContextAt(t.Context(), workspace, "s", "input")
	if err != nil || e.Status != "not_found" {
		t.Fatalf("reopened evidence: %v, %v", e, err)
	}
}

type evidenceWaitContext struct {
	context.Context
	waiting chan struct{}
}

func (c evidenceWaitContext) Done() <-chan struct{} {
	close(c.waiting)
	return c.Context.Done()
}

func TestRequestEvidenceFlightCancellation(t *testing.T) {
	key := requestEvidenceFlightKey{path: t.TempDir()}
	stopped := make(chan struct{})
	read := func(ctx context.Context, _ *requestEvidenceIndex) (*requestEvidenceIndex, error) {
		<-ctx.Done()
		close(stopped)
		return nil, ctx.Err()
	}
	start := func() (context.CancelFunc, <-chan error) {
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		waiting, done := make(chan struct{}), make(chan error, 1)
		go func() {
			_, err := joinRequestEvidenceFlight(evidenceWaitContext{ctx, waiting}, key, read)
			done <- err
		}()
		select {
		case <-waiting:
		case <-time.After(time.Second):
			t.Fatal("request did not join the shared read")
		}
		return cancel, done
	}
	first, firstDone := start()
	second, secondDone := start()
	first()
	if err := <-firstDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("first request: %v", err)
	}
	select {
	case <-stopped:
		t.Fatal("canceling one request stopped the shared read")
	default:
	}
	second()
	if err := <-secondDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("second request: %v", err)
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("shared read survived all requests")
	}
}
