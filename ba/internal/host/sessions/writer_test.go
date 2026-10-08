package sessions

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"
)

func writerTestRoot(t *testing.T) string {
	t.Helper()
	root := filepath.Join(t.TempDir(), "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(filepath.Dir(filepath.Dir(root)), "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	return root
}

func openTestWriter(root string, publish Publisher) (*Writer, error) {
	sessionDir := filepath.Dir(filepath.Dir(root))
	return OpenWriter(filepath.Dir(sessionDir), filepath.Base(sessionDir), publish)
}

func TestWriterRejectsLinkedSessionPath(t *testing.T) {
	for _, linked := range []string{"session", ".blade", "history"} {
		t.Run(linked, func(t *testing.T) {
			workspace := t.TempDir()
			target := filepath.Join(workspace, "other", ".blade", "history")
			if err := os.MkdirAll(target, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(filepath.Join(workspace, "other", "workspace"), 0700); err != nil {
				t.Fatal(err)
			}
			var link, destination string
			if linked == "session" {
				link, destination = filepath.Join(workspace, "s1"), filepath.Join(workspace, "other")
			} else {
				if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
					t.Fatal(err)
				}
				if linked == ".blade" {
					link, destination = filepath.Join(workspace, "s1", ".blade"), filepath.Join(workspace, "other", ".blade")
				} else {
					if err := os.Mkdir(filepath.Join(workspace, "s1", ".blade"), 0700); err != nil {
						t.Fatal(err)
					}
					link, destination = filepath.Join(workspace, "s1", ".blade", "history"), target
				}
			}
			if err := os.Symlink(destination, link); err != nil {
				t.Skipf("symlink unavailable: %v", err)
			}
			if w, err := OpenWriter(workspace, "s1", nil); err == nil {
				w.Close()
				t.Fatal("writer followed linked session path")
			}
			if _, err := os.Stat(filepath.Join(target, "session.jsonl")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("other session changed: %v", err)
			}
			if _, err := os.Stat(filepath.Join(target, ".session.jsonl.lock")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("other session locked: %v", err)
			}
		})
	}
}

func TestWriterKeepsAppendingWhenPublicationFails(t *testing.T) {
	root := writerTestRoot(t)
	before := testutil.ToFloat64(publishFailures)
	w, err := openTestWriter(root, func(context.Context, Entry) error { return errors.New("redis unavailable") })
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for i := uint64(1); i <= 2; i++ {
		entry, err := w.Append(context.Background(), Entry{Kind: "message"})
		if err != nil || entry.LogSeq != i {
			t.Fatalf("append %d: %+v %v", i, entry, err)
		}
	}
	entries, err := Read(filepath.Join(root, "session.jsonl"))
	if err != nil || len(entries) != 2 || entries[1].LogSeq != 2 {
		t.Fatalf("durable history: %+v %v", entries, err)
	}
	if got := testutil.ToFloat64(publishFailures) - before; got != 2 {
		t.Fatalf("publish failures: %v", got)
	}
}

func TestWriterLockSequenceAndRecovery(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\"}\n{\"kind\":\"message\",\"id\":\"old\"}\n{\"kind\":"), 0600); err != nil {
		t.Fatal(err)
	}
	var published []uint64
	writer, err := openTestWriter(root, func(_ context.Context, e Entry) error {
		durable, readErr := Read(path)
		if readErr != nil || len(durable) == 0 || durable[len(durable)-1].LogSeq != e.LogSeq {
			t.Errorf("published before durable append: %v %v", durable, readErr)
		}
		published = append(published, e.LogSeq)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if _, err = openTestWriter(root, nil); !errors.Is(err, ErrHistoryBusy) {
		t.Fatalf("second writer: %v", err)
	}
	const n = 20
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, e := writer.Append(context.Background(), Entry{Kind: "message"}); e != nil {
				t.Error(e)
			}
		}()
	}
	wg.Wait()
	entries, err := Read(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != n+2 {
		t.Fatalf("entries: %d", len(entries))
	}
	seen := map[uint64]bool{}
	for _, e := range entries {
		if seen[e.LogSeq] {
			t.Fatalf("duplicate %d", e.LogSeq)
		}
		seen[e.LogSeq] = true
	}
	if entries[0].LogSeq != 1 || entries[len(entries)-1].LogSeq != n+2 {
		t.Fatalf("sequence: %d to %d", entries[0].LogSeq, entries[len(entries)-1].LogSeq)
	}
	if len(published) != n {
		t.Fatalf("published %d", len(published))
	}
}

func TestWriterTruncateKeepsHighWaterAndEpoch(t *testing.T) {
	root := writerTestRoot(t)
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, e := range []Entry{{Kind: "session_header"}, {Kind: "message", ID: "a"}, {Kind: "message", ID: "b", ParentID: "a"}} {
		if _, err = w.Append(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	first, err := w.TruncateTo(ctx, "a")
	if err != nil {
		t.Fatal(err)
	}
	if first.LogSeq != 4 {
		t.Fatal(first.LogSeq)
	}
	second, err := w.TruncateTo(ctx, "a")
	if err != nil {
		t.Fatal(err)
	}
	if second.LogSeq != 5 {
		t.Fatal(second.LogSeq)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	w, err = openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	next, err := w.Append(ctx, Entry{Kind: "message", ID: "c", ParentID: "a"})
	if err != nil {
		t.Fatal(err)
	}
	if next.LogSeq != 6 {
		t.Fatal(next.LogSeq)
	}
	entries, err := Read(filepath.Join(root, "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.ID == "b" {
			t.Fatal("dropped branch retained")
		}
	}
}

func TestWriterPreservesCompleteTailWithoutNewline(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	if err := os.WriteFile(path, []byte(`{"kind":"message","id":"old"}`), 0600); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	next, err := w.Append(context.Background(), Entry{Kind: "run_start"})
	if err != nil {
		t.Fatal(err)
	}
	if next.LogSeq != 2 {
		t.Fatalf("next sequence: %d", next.LogSeq)
	}
	entries, err := Read(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 || entries[0].ID != "old" {
		t.Fatalf("lost complete tail: %+v", entries)
	}
}

func TestWriterContinuesAfterMalformedLegacyLines(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	old := []byte("{\"kind\":\"session_header\"}\n" +
		"this is not json\n" +
		"{\"kind\":\"message\",\"id\":\"old\"}\n" +
		"{broken}\n")
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	before, err := Read(path)
	if err != nil || len(before) != 2 || before[0].LogSeq != 1 || before[1].LogSeq != 3 {
		t.Fatalf("legacy read: %+v %v", before, err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	unchanged, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(unchanged, old) {
		t.Fatalf("opening rewrote history: %q %v", unchanged, err)
	}
	next, err := w.Append(context.Background(), Entry{Kind: "message", ID: "new"})
	if err != nil || next.LogSeq != 5 {
		t.Fatalf("append after bad line: %+v %v", next, err)
	}
	after, err := Read(path)
	if err != nil || len(after) != 3 || !reflect.DeepEqual(after[:2], before) || after[2].ID != "new" || after[2].LogSeq != 5 {
		t.Fatalf("read after append: %+v %v", after, err)
	}
}

func TestWriterTruncatesMalformedLegacyLines(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	data := []byte("{\"kind\":\"session_header\"}\n{bad legacy line}\n{\"kind\":\"message\",\"id\":\"a\"}\n\n")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	control, err := w.TruncateTo(ctx, "a")
	if err != nil || control.LogSeq != 5 {
		t.Fatalf("truncate: %+v %v", control, err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	contents, err := os.ReadFile(path)
	if err != nil || bytes.Contains(contents, []byte("bad legacy line")) || bytes.Contains(contents, []byte("\n\n")) {
		t.Fatalf("rewritten history: %q %v", contents, err)
	}
	w, err = openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	next, err := w.Append(ctx, Entry{Kind: "message", ID: "b", ParentID: "a"})
	if err != nil || next.LogSeq != 6 {
		t.Fatalf("append after truncate: %+v %v", next, err)
	}
	entries, err := Read(path)
	if err != nil || len(entries) != 4 || entries[2].Kind != "truncate" || entries[2].LogSeq != 5 || entries[3].LogSeq != 6 {
		t.Fatalf("history: %+v %v", entries, err)
	}
}

func TestWriterProcessLock(t *testing.T) {
	args := os.Args
	if len(args) >= 3 && args[len(args)-2] == "writer-lock-helper" {
		w, err := openTestWriter(args[len(args)-1], nil)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println("locked")
		bufio.NewReader(os.Stdin).ReadByte()
		w.Close()
		return
	}
	root := writerTestRoot(t)
	cmd := exec.Command(os.Args[0], "-test.run=^TestWriterProcessLock$", "--", "writer-lock-helper", root)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "locked\n" {
		t.Fatalf("child lock: %q %v", line, err)
	}
	if _, err = openTestWriter(root, nil); !errors.Is(err, ErrHistoryBusy) {
		t.Fatalf("competing process acquired lock: %v", err)
	}
	stdin.Write([]byte("x"))
	stdin.Close()
	if err = cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	w.Close()
}

func TestWriterRejectsBrokenSequenceBeforeAppend(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	for _, data := range []string{
		"{\"kind\":\"message\",\"log_seq\":2}\n{\"kind\":\"message\",\"log_seq\":2}\n",
		"{\"kind\":\"message\",\"log_seq\":\"2\"}\n",
		"{\"kind\":\"message\"}\n{bad legacy line}\n{\"kind\":\"message\",\"log_seq\":2}\n",
	} {
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if w, err := openTestWriter(root, nil); err == nil {
			w.Close()
			t.Fatalf("accepted broken sequence %s", data)
		}
	}
}

func TestWriterCachedHistoryTracksAppendsAndReplacement(t *testing.T) {
	root := writerTestRoot(t)
	path := filepath.Join(root, "session.jsonl")
	initial := `{"kind":"message","id":"u1","activate_branch":true,"message":{"role":"user","content":"question"},"future":{"x":1}}`
	if err := os.WriteFile(path, []byte("\n"+initial+"\n\n"), 0600); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	check := func() []Entry {
		t.Helper()
		got, err := w.Entries()
		if err != nil {
			t.Fatal(err)
		}
		want, err := Read(path)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("cached history differs from file: got=%+v want=%+v", got, want)
		}
		return got
	}
	got := check()
	got[0].Message[0] = 'x'
	got[0].Extra["future"][0] = 'x'
	got[0].rawKnown["kind"][0] = 'x'
	*got[0].ActivateBranch = false
	check()
	if _, err := w.Append(context.Background(), Entry{Kind: "message", ID: "u2", ParentID: "u1", Message: json.RawMessage(`{"role":"assistant","content":"answer"}`)}); err != nil {
		t.Fatal(err)
	}
	check()
	if _, err := w.TruncateTo(context.Background(), "u1"); err != nil {
		t.Fatal(err)
	}
	check()
	if _, err := w.Append(context.Background(), Entry{Kind: "message", ID: "u3", ParentID: "u1", Message: json.RawMessage(`{"role":"user","content":"again"}`)}); err != nil {
		t.Fatal(err)
	}
	check()
	held := root + "-held"
	if err := os.Rename(root, held); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"other"}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(held, "session.jsonl")
	check()
}

func TestWriterHistoryMaterializationKeepsRawCache(t *testing.T) {
	root := writerTestRoot(t)
	if err := os.Mkdir(filepath.Join(root, "tool-results"), 0700); err != nil {
		t.Fatal(err)
	}
	result := filepath.Join(root, "tool-results", "r.txt")
	if err := os.WriteFile(result, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(`{"kind":"message","id":"tool","message":{"role":"tool","content":"__FILE__:r.txt"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	w, err := openTestWriter(root, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for _, value := range []string{"first", "changed"} {
		if err := os.WriteFile(result, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		history, err := w.History()
		if err != nil {
			t.Fatal(err)
		}
		var message map[string]any
		if err := json.Unmarshal(history.Entries[0].Message, &message); err != nil {
			t.Fatal(err)
		}
		if message["content"] != value {
			t.Fatalf("stale materialization: %v", message)
		}
		raw, err := w.Entries()
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(raw[0].Message, []byte("__FILE__:r.txt")) {
			t.Fatal("materialization polluted raw cache")
		}
	}
}
