package sessions

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestMessageHistoryIndexUpdates(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "session")
	dir := filepath.Join(root, ".blade", "history")
	for _, dir := range []string{dir, filepath.Join(root, "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "session.jsonl")
	initial := strings.Join([]string{
		`{"kind":"message","id":"u","input_run_id":"run","message":{"role":"user","content":"first"}}`,
		`{"kind":"message","id":"tool","parent_id":"u","input_run_id":"run","message":{"role":"assistant","tool_calls":[{"id":"ask"}],"content":"pending"},"metric":NaN}`,
		`{"kind":"ask_user_answer","id":"answer","parent_id":"tool","run_id":"run","data":{"answer":"yes"}}`,
		`{"kind":"run_start","run_id":"next","model_recovery_from":"run"}`,
		`{"kind":"message","id":"inactive","parent_id":"u","activate_branch":false,"message":{"role":"user"}}`,
		`{"kind":"rewind_marker","target_id":"answer"}`,
		`{"kind":"run_timing","run_id":"run","data":{"tool_call_id":"ask"}}`,
		`damaged line`,
		"",
	}, "\n")
	write := func(path, data string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(path, initial+"\xe4\xb8")
	assertRead := func(query MessageHistoryQuery, want ...string) {
		t.Helper()
		encoded, err := ReadMessageHistory(t.Context(), workspace, "session", query, true, func(e Entry, recovery bool) ([]byte, error) {
			return fmt.Appendf(nil, "%s/%s/%t", e.Kind, e.ID, recovery), nil
		})
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, data := range encoded {
			got = append(got, string(data))
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("read %+v: got %v, want %v", query, got, want)
		}
	}
	tool := MessageHistoryQuery{RunID: "run", ToolCallID: "ask"}
	inputs := MessageHistoryQuery{Inputs: true}
	assertRead(tool, "message/tool/false", "ask_user_answer/answer/false", "run_timing//false")
	assertRead(inputs, "message/u/false", "ask_user_answer/answer/false", "run_start//true")

	// A readable suffix is replaced when it later becomes a complete line.
	write(path, initial+`{"kind":"message","id":"new","parent_id":"u","message":{"role":"user","content":"`+"中"+`"}}`)
	assertRead(inputs, "message/u/false", "message/new/false", "run_start//true")
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteString("\n" + `{"kind":"rewind_marker","target_id":"answer"}` + "\n"); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	assertRead(inputs, "message/u/false", "ask_user_answer/answer/false", "run_start//true")
	write(path, `{"kind":"message","id":"truncated","message":{"role":"user"}}`+"\n")
	assertRead(inputs, "message/truncated/false")
	oldTime := time.Unix(1_600_000_000, 0)
	write(path+".new", `{"kind":"message","id":"replaced","message":{"role":"user"}}`+"\n")
	if err := os.Chtimes(path+".new", oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	assertRead(inputs, "message/replaced/false")
	messageHistoryCache.Lock()
	cached := messageHistoryCache.indexes[root].Value.(messageCacheEntry).index
	messageHistoryCache.Unlock()
	if cached.version.modified != oldTime.UnixNano() {
		t.Fatal("replacement with an older mtime was not cached")
	}

	write(path, `{"kind":"message","id":"modified","message":{"role":"tool"}}`+"\n")
	if err := os.Chtimes(path, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	assertRead(inputs)
	write(path, "\xff\n")
	if _, err := ReadMessageHistory(t.Context(), workspace, "session", inputs, true, nil); err == nil {
		t.Fatal("complete invalid UTF-8 line was accepted")
	}
}

func TestMessageFlightCancellation(t *testing.T) {
	key := messageFlightKey{path: t.TempDir(), full: true}
	entered, stopped := make(chan struct{}), make(chan struct{})
	ctx1, cancel1 := context.WithCancel(t.Context())
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel1()
	defer cancel2()
	work := func(ctx context.Context, _ *messageFlight) {
		close(entered)
		<-ctx.Done()
		close(stopped)
	}
	request := func(ctx context.Context) <-chan error {
		done := make(chan error, 1)
		go func() { _, err := joinMessageFlight(ctx, key, work); done <- err }()
		return done
	}
	first := request(ctx1)
	<-entered
	second := request(ctx2)
	deadline := time.Now().Add(time.Second)
	for {
		messageHistoryCache.Lock()
		refs := messageHistoryCache.flights[key].refs
		messageHistoryCache.Unlock()
		if refs == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("second reader did not join")
		}
		runtime.Gosched()
	}
	cancel1()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-stopped:
		t.Fatal("first cancellation stopped work for the second reader")
	default:
	}
	cancel2()
	if err := <-second; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("last cancellation left shared work running")
	}
}

func TestMessageHistoryConcurrentAppendKeepsSnapshot(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "s", ".blade", "history")
	for _, dir := range []string{dir, filepath.Join(root, "s", "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	f, err := os.Create(filepath.Join(dir, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString("{\"kind\":\"message\",\"id\":\"a\"}\n"); err != nil {
		t.Fatal(err)
	}
	waiting, resume := make(chan struct{}), make(chan struct{})
	done := make(chan error, 1)
	go func() {
		old, err := ReadMessageHistory(t.Context(), root, "s", MessageHistoryQuery{}, true, func(e Entry, _ bool) ([]byte, error) {
			close(waiting)
			select {
			case <-resume:
			case <-t.Context().Done():
			}
			return []byte(e.ID), nil
		})
		if err == nil && len(old) != 1 {
			err = fmt.Errorf("original response contains %d records", len(old))
		}
		done <- err
	}()
	select {
	case <-waiting:
	case err := <-done:
		t.Fatalf("first read stopped before append: %v", err)
	case <-time.After(time.Second):
		t.Fatal("first read never reached encoding")
	}
	if _, err := f.WriteString("{\"kind\":\"message\",\"id\":\"b\",\"parent_id\":\"a\"}\n"); err != nil {
		t.Fatal(err)
	}
	newer, err := ReadMessageHistory(t.Context(), root, "s", MessageHistoryQuery{}, true, func(e Entry, _ bool) ([]byte, error) {
		return []byte(e.ID), nil
	})
	close(resume)
	if err != nil || len(newer) != 2 || string(newer[1]) != "b" {
		t.Fatalf("later response = %q, %v", newer, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestMessageHistoryRetriesConcurrentTruncate(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "s", ".blade", "history")
	for _, dir := range []string{dir, filepath.Join(root, "s", "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(dir, "session.jsonl")
	start := "{\"kind\":\"message\",\"id\":\"a\",\"message\":{\"role\":\"user\"}}\n"
	next := "{\"kind\":\"message\",\"id\":\"b\",\"parent_id\":\"a\",\"message\":{\"role\":\"user\"}}\n"
	if err := os.WriteFile(path, []byte(start+next), 0600); err != nil {
		t.Fatal(err)
	}
	reads := 0
	result, err := ReadMessageHistory(t.Context(), root, "s", MessageHistoryQuery{Inputs: true}, true, func(e Entry, _ bool) ([]byte, error) {
		reads++
		if reads == 1 {
			if err := os.WriteFile(path, []byte(strings.Replace(start, `"a"`, `"c"`, 1)), 0600); err != nil {
				return nil, err
			}
		}
		return []byte(e.ID), nil
	})
	if err != nil || reads != 2 || len(result) != 1 || string(result[0]) != "c" {
		t.Fatalf("retry result = %q, reads = %d, err = %v", result, reads, err)
	}
}

func TestMessageCacheRetainsLargeMultiSessionWorkingSet(t *testing.T) {
	cache := messageCacheState{
		indexes: make(map[string]*list.Element),
		flights: make(map[messageFlightKey]*messageFlight),
	}
	sample := messageRecord{id: "msg-0001", parent: "msg-0000", kind: "message", inputRun: "ex_1234567890", role: "user"}
	perSession := 10_000 * sample.size()
	for i := range 25 {
		path := fmt.Sprintf("/w/s-%02d", i)
		cache.storeIndex(path, &messageIndex{
			version: messageVersion{identity: path, size: 100 << 20, modified: 1},
			bytes:   perSession,
		})
	}
	if got := len(cache.indexes); got != 25 {
		t.Fatalf("retained sessions = %d, want 25 (bytes=%d, cap=%d)", got, cache.bytes, messageHistoryCacheBytes)
	}
	// Exceeding the byte cap still evicts the oldest entries.
	cache.storeIndex("/w/huge", &messageIndex{
		version: messageVersion{identity: "huge", size: 1, modified: 1},
		bytes:   messageHistoryCacheBytes - perSession + 1,
	})
	if cache.bytes > messageHistoryCacheBytes {
		t.Fatalf("cache bytes %d exceeded cap %d", cache.bytes, messageHistoryCacheBytes)
	}
	if _, ok := cache.indexes["/w/s-00"]; ok {
		t.Fatal("expected oldest session /w/s-00 to be evicted when cap exceeded")
	}
}
