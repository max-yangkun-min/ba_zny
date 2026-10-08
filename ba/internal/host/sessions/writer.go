package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"sync"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

var ErrHistoryBusy = errors.New("session history is held by another writer")
var publishFailures = promauto.NewCounter(prometheus.CounterOpts{
	Name: "blade_agent_runner_event_publish_failures_total",
	Help: "Durable session records that could not be published to Redis.",
})

// Publisher receives durable records after the file has been synced. A publish
// error never rolls back the append; consumers recover from the log.
type Publisher func(context.Context, Entry) error

type Writer struct {
	sessionID string
	mu        sync.Mutex
	root      *os.Root
	lock      *os.File
	next      uint64
	epoch     uint64
	publish   Publisher
	closed    bool
	failed    bool
	entries   []Entry
	offset    int64
	line      uint64
	identity  string
}

// OpenWriter takes the session's sidecar lock for the writer's whole lifetime.
// It opens the session below workspace without following session path links.
// A competing writer returns ErrHistoryBusy immediately.
func OpenWriter(workspace, sessionID string, publish Publisher) (*Writer, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return nil, err
	}
	lock, err := openImageHistoryLock(root, ".session.jsonl.lock")
	if err != nil {
		root.Close()
		return nil, err
	}
	if err = lockSessionHistory(lock); err != nil {
		lock.Close()
		root.Close()
		return nil, err
	}
	w := &Writer{root: root, lock: lock, publish: publish, sessionID: sessionID}
	if err = w.repairAndLoad(); err != nil {
		w.Close()
		return nil, err
	}
	return w, nil
}

func (w *Writer) repairAndLoad() error {
	f, err := w.root.OpenFile("session.jsonl", os.O_CREATE|os.O_RDWR, 0600)
	if err == nil {
		// Persist the directory entry on every open, not only on creation: an
		// earlier open may have created the file and then failed this sync.
		err = syncRootDir(w.root)
	}
	if err != nil {
		if f != nil {
			f.Close()
		}
		return err
	}
	defer f.Close()
	b, err := readAll(f)
	if err != nil {
		return err
	}
	if cut := bytes.LastIndexByte(b, '\n') + 1; cut < len(b) {
		tail := b[cut:]
		entries, parseErr := ReadFrom(bytes.NewReader(append(bytes.Clone(tail), '\n')))
		if parseErr == nil && len(entries) == 1 {
			if _, err = f.Seek(0, 2); err != nil {
				return err
			}
			if _, err = f.Write([]byte{'\n'}); err != nil {
				return err
			}
			b = append(b, '\n')
		} else {
			if err = f.Truncate(int64(cut)); err != nil {
				return err
			}
			b = b[:cut]
		}
		if err = f.Sync(); err != nil {
			return err
		}
	}
	lines := bytes.Split(b, []byte{'\n'})
	var last uint64
	var skipped uint64
	for i, raw := range lines[:len(lines)-1] {
		// Legacy entries use physical line numbers, including lines ReadFrom skips.
		if seq := uint64(i + 1); seq > w.next {
			w.next = seq
		}
		if len(bytes.TrimSpace(raw)) == 0 {
			skipped++
			continue
		}
		entries, e := ReadFrom(bytes.NewReader(append(bytes.Clone(raw), '\n')))
		if e != nil || len(entries) > 1 {
			return fmt.Errorf("history line %d is invalid: %w", i+1, errors.Join(e, ErrNonFinite))
		}
		if len(entries) == 0 {
			skipped++
			continue
		}
		entry := entries[0]
		if entry.syntheticLogSeq {
			entry.LogSeq = uint64(i + 1)
		}
		entry.physicalLine = uint64(i + 1)
		entry.skippedLinesBefore = skipped
		skipped = 0
		w.entries = append(w.entries, entry)
		if entry.LogSeq < uint64(i+1) {
			return fmt.Errorf("history line %d has log_seq below its physical line number", i+1)
		}
		if entry.LogSeq <= last {
			return fmt.Errorf("history line %d has a repeated or decreasing log_seq", i+1)
		}
		last = entry.LogSeq
		if entry.LogSeq > w.next {
			w.next = entry.LogSeq
		}
		if entry.Kind == "truncate" {
			var meta struct {
				Epoch    uint64 `json:"epoch"`
				Previous uint64 `json:"previous_high_log_seq"`
			}
			if e = json.Unmarshal(raw, &meta); e != nil {
				return e
			}
			if meta.Epoch > w.epoch {
				w.epoch = meta.Epoch
			}
			if meta.Previous > w.next {
				w.next = meta.Previous
			}
		}
	}
	info, err := f.Stat()
	if err != nil {
		return err
	}
	w.identity, err = historyFileIdentity(f, info)
	if len(w.entries) > 0 {
		w.line = w.entries[len(w.entries)-1].physicalLine
		for i := uint64(0); i < w.line; i++ {
			w.offset += int64(bytes.IndexByte(b[w.offset:], '\n') + 1)
		}
	}
	return err
}

func readAll(f *os.File) ([]byte, error) { return io.ReadAll(f) }

// Entries reads appended records through the same rooted directory held by
// this writer. Returned records are detached from the writer's raw cache.
func (w *Writer) Entries() ([]Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.entriesLocked()
}

// History resolves external results without reopening a possibly replaced
// session directory. Materialization never changes the raw writer cache.
func (w *Writer) History() (History, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	entries, err := w.entriesLocked()
	if err != nil {
		return History{}, err
	}
	if err = materializeExternalEntriesWithOpener(w.root.Open, entries); err != nil {
		return History{}, err
	}
	return HistoryFromEntries(entries), nil
}

func (w *Writer) entriesLocked() ([]Entry, error) {
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	entries, offset, line, identity, err := readRootEntriesAfterWithOptions(w.root.Open, w.offset, w.line, w.identity, false)
	if err != nil {
		return nil, err
	}
	if identity == "" {
		return nil, os.ErrNotExist
	}
	if identity != w.identity || offset < w.offset || line < w.line {
		w.entries = nil
	} else {
		for i := range entries {
			entries[i].physicalLine += w.line
		}
	}
	w.entries = append(w.entries, entries...)
	w.offset, w.line, w.identity = offset, line, identity
	return CloneEntries(w.entries), nil
}

// CloneEntries detaches messages, fields and pointers before materialization or mutation.
func CloneEntries(entries []Entry) []Entry {
	out := make([]Entry, len(entries))
	copy(out, entries)
	for i := range out {
		e := &out[i]
		e.Message = bytes.Clone(e.Message)
		if e.EntryIDs != nil {
			e.EntryIDs = append([]string{}, e.EntryIDs...)
		}
		if e.ActivateBranch != nil {
			value := *e.ActivateBranch
			e.ActivateBranch = &value
		}
		if e.EnableThinking != nil {
			value := *e.EnableThinking
			e.EnableThinking = &value
		}
		clone := func(fields map[string]json.RawMessage) map[string]json.RawMessage {
			if fields == nil {
				return nil
			}
			out := make(map[string]json.RawMessage, len(fields))
			for k, v := range fields {
				out[k] = bytes.Clone(v)
			}
			return out
		}
		e.Extra, e.rawKnown = clone(e.Extra), clone(e.rawKnown)
	}
	return out
}
func (w *Writer) Append(ctx context.Context, entry Entry) (Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return Entry{}, os.ErrClosed
	}
	entry.LogSeq = w.next + 1
	entry.syntheticLogSeq = false
	data, err := json.Marshal(entry)
	if err != nil {
		return Entry{}, err
	}
	f, err := w.root.OpenFile("session.jsonl", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return Entry{}, err
	}
	offset, err := f.Seek(0, 2)
	if err == nil {
		_, err = f.Write(append(data, '\n'))
		if err != nil {
			// Remove a partial line; a reader never sees it as a complete record.
			w.failed = true
			if truncateErr := f.Truncate(offset); truncateErr != nil {
				err = errors.Join(err, truncateErr)
			}
		} else if err = f.Sync(); err != nil {
			// Keep the complete line: a concurrent reader may already have
			// consumed it, so removing it would let a reopened writer reuse
			// this log_seq for different content.
			w.failed = true
		}
	} else {
		w.failed = true
	}
	closeErr := f.Close()
	if err != nil {
		return Entry{}, err
	}
	w.next = entry.LogSeq
	if closeErr != nil {
		// The line is already synced, so the append is committed; a close
		// error must not make callers treat it as unwritten.
		log.Printf("session history close failed after sync (log_seq=%d): %v", entry.LogSeq, closeErr)
	}
	if w.publish != nil {
		w.publishBestEffort(ctx, entry)
	}
	return entry, nil
}

func (w *Writer) publishBestEffort(ctx context.Context, entry Entry) {
	if err := w.publish(ctx, entry); err != nil {
		publishFailures.Inc()
		log.Printf("session event publish failed (log_seq=%d, kind=%s): %v", entry.LogSeq, entry.Kind, err)
	}
}

// TruncateTo keeps the target's ancestor chain, headers and annotations. The
// control record and retained lines are installed in one atomic replacement.
func (w *Writer) TruncateTo(ctx context.Context, target string) (Entry, error) {
	return w.TruncateWithCommand(ctx, target, "")
}

// TruncateWithCommand stores the command receipt in the same atomic replacement.
func (w *Writer) TruncateWithCommand(ctx context.Context, target, commandID string) (Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return Entry{}, os.ErrClosed
	}
	f, err := w.root.Open("session.jsonl")
	if err != nil {
		return Entry{}, err
	}
	data, err := readAll(f)
	f.Close()
	if err != nil {
		return Entry{}, err
	}
	lines := bytes.Split(data, []byte{'\n'})
	type row struct {
		raw   []byte
		entry Entry
	}
	rows := make([]row, 0, len(lines))
	byID := map[string]Entry{}
	for _, raw := range lines {
		if len(bytes.TrimSpace(raw)) == 0 {
			continue
		}
		entries, e := ReadFrom(bytes.NewReader(append(bytes.Clone(raw), '\n')))
		if e != nil || len(entries) > 1 {
			return Entry{}, fmt.Errorf("invalid history line")
		}
		if len(entries) == 0 {
			// ReadFrom ignores this complete legacy line, so the rewritten
			// history can omit it. The truncate record keeps the old high water.
			continue
		}
		rows = append(rows, row{raw, entries[0]})
		if entries[0].ID != "" {
			byID[entries[0].ID] = entries[0]
		}
	}
	keep := map[string]bool{}
	for id := target; id != ""; {
		if keep[id] {
			return Entry{}, errors.New("history ancestor cycle")
		}
		e, ok := byID[id]
		if !ok {
			return Entry{}, fmt.Errorf("unknown target %q", id)
		}
		keep[id] = true
		id = e.ParentID
	}
	var out bytes.Buffer
	for _, r := range rows {
		if r.entry.Kind == "session_header" || isRunControl(r.entry.Kind) || IsDetachedAnnotation(r.entry.Kind) || keep[r.entry.ID] && r.entry.ID != "" {
			out.Write(r.raw)
			out.WriteByte('\n')
		}
	}
	meta := map[string]any{"kind": "truncate", "epoch": w.epoch + 1, "previous_high_log_seq": w.next, "log_seq": w.next + 1, "target_id": target}
	if commandID != "" {
		meta["command_id"] = commandID
	}
	control, err := json.Marshal(meta)
	if err != nil {
		return Entry{}, err
	}
	out.Write(control)
	out.WriteByte('\n')
	temp := ".session.jsonl.truncate.tmp"
	// A crash before rename can leave this temporary file behind. The lock
	// guarantees that no live writer owns it now.
	if err := w.root.Remove(temp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return Entry{}, err
	}
	tf, err := w.root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return Entry{}, err
	}
	_, err = tf.Write(out.Bytes())
	if err == nil {
		err = tf.Sync()
	}
	closeErr := tf.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		w.root.Remove(temp)
		return Entry{}, err
	}
	if err = renameImageFile(w.root, temp, "session.jsonl"); err != nil {
		// Rename may have succeeded before syncing the directory failed. The
		// on-disk high water is now uncertain, so this writer cannot continue.
		w.failed = true
		w.root.Remove(temp)
		return Entry{}, err
	}
	w.next++
	w.epoch++
	// The inode was atomically replaced. Rebuild through the same tail parser
	// on the next read; no old branch records survive this replacement.
	w.entries, w.offset, w.line, w.identity = nil, 0, 0, ""
	entry := Entry{Kind: "truncate", LogSeq: w.next, TargetID: target, Extra: map[string]json.RawMessage{}}
	if commandID != "" {
		entry.Extra["command_id"], _ = json.Marshal(commandID)
	}
	// Keep an empty root target in the published record, same as the durable row.
	entry.Extra["target_id"], _ = json.Marshal(target)
	entry.Extra["epoch"], _ = json.Marshal(w.epoch)
	entry.Extra["previous_high_log_seq"], _ = json.Marshal(w.next - 1)
	if w.publish != nil {
		w.publishBestEffort(ctx, entry)
	}
	return entry, nil
}

func (w *Writer) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	w.entries = nil
	a := w.lock.Close()
	b := w.root.Close()
	return errors.Join(a, b)
}

func isRunControl(kind string) bool {
	switch kind {
	case "run_start", "run_end", "step_start", "step_end", "loop_started", "loop_ended", "child_pause", "truncate":
		return true
	}
	return false
}
