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
type BatchPublisher func(context.Context, []Entry) error

type Writer struct {
	sessionID    string
	mu           sync.Mutex
	root         *os.Root
	lock         *os.File
	next         uint64
	epoch        uint64
	publish      Publisher
	publishBatch BatchPublisher
	closed       bool
	failed       bool
	entries      []Entry
	offset       int64
	line         uint64
	identity     string
}

// OpenWriter takes the session's sidecar lock for the writer's whole lifetime.
// It opens the session below workspace without following session path links.
// A competing writer returns ErrHistoryBusy immediately.
func OpenWriter(workspace, sessionID string, publish Publisher, batch ...BatchPublisher) (*Writer, error) {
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
	if len(batch) > 0 {
		w.publishBatch = batch[0]
	}
	if err = w.repairAndLoad(); err != nil {
		w.Close()
		return nil, err
	}
	return w, nil
}

func (w *Writer) repairAndLoad() error {
	f, err := w.root.OpenFile("session.jsonl", os.O_CREATE|os.O_RDWR, 0600)
	if err == nil {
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
		if seq := uint64(i + 1); seq > w.next {
			w.next = seq
		}
		if len(bytes.TrimSpace(raw)) == 0 {
			skipped++
			continue
		}
		entry, ok, e := decodeHistoryLine(raw, i)
		if e != nil {
			return fmt.Errorf("history line %d is invalid: %w", i+1, errors.Join(e, ErrNonFinite))
		}
		if !ok {
			skipped++
			continue
		}
		if entry.LogSeq == 0 {
			entry.syntheticLogSeq = true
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

func readAll(f *os.File) ([]byte, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return io.ReadAll(f)
	}
	offset, err := f.Seek(0, io.SeekCurrent)
	if err != nil {
		return nil, err
	}
	return readSized(f, max(0, info.Size()-offset))
}

func readSized(f *os.File, remaining int64) ([]byte, error) {
	// Leave one ReadFrom buffer of spare capacity so its final EOF read does
	// not double a full allocation. Concurrent appends can still grow it.
	var buffer bytes.Buffer
	buffer.Grow(int(remaining) + bytes.MinRead)
	_, err := buffer.ReadFrom(f)
	return buffer.Bytes(), err
}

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
	entries, err := w.AppendBatch(ctx, []Entry{entry})
	if err != nil {
		return Entry{}, err
	}
	return entries[0], nil
}

// AppendBatch commits the ordered records with one sync, before any publication.
// A failed write fences this writer, even if truncating the partial batch succeeds.
func (w *Writer) AppendBatch(ctx context.Context, entries []Entry) ([]Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.appendBatchLocked(ctx, entries)
}
func (w *Writer) appendBatchLocked(ctx context.Context, entries []Entry) ([]Entry, error) {
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	if len(entries) == 0 {
		return nil, nil
	}
	entries = CloneEntries(entries)
	cachedEntries := make([]Entry, len(entries))
	var data bytes.Buffer
	for i := range entries {
		delete(entries[i].Extra, importBoundaryKey)
		if err := w.freezeRunSpecFields(&entries[i]); err != nil {
			return nil, err
		}
		entries[i].LogSeq = w.next + uint64(i) + 1
		entries[i].syntheticLogSeq = false
		encoded, err := json.Marshal(entries[i])
		if err != nil {
			return nil, err
		}
		cached, ok, decodeErr := decodeHistoryLine(encoded, int(w.line)+i)
		if decodeErr != nil || !ok {
			return nil, errors.Join(decodeErr, errors.New("invalid encoded history entry"))
		}
		cachedEntries[i] = cached
		data.Write(encoded)
		data.WriteByte('\n')
	}
	f, err := w.root.OpenFile("session.jsonl", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	offset, err := f.Seek(0, 2)
	if err != nil {
		w.failed = true
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	identity, err := historyFileIdentity(f, info)
	if err != nil {
		return nil, err
	}
	n, err := f.Write(data.Bytes())
	if err == nil && n != data.Len() {
		err = io.ErrShortWrite
	}
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		w.failed = true
		rollback := f.Truncate(offset)
		if rollback == nil {
			rollback = f.Sync()
		}
		return nil, errors.Join(err, rollback)
	}
	w.next = entries[len(entries)-1].LogSeq
	if offset == w.offset && identity == w.identity {
		for i := range cachedEntries {
			cachedEntries[i].physicalLine = w.line + uint64(i) + 1
		}
		w.entries = append(w.entries, cachedEntries...)
		w.offset += int64(data.Len())
		w.line += uint64(len(entries))
	}
	if w.publishBatch != nil && len(entries) > 1 {
		if err := w.publishBatch(ctx, entries); err != nil {
			publishFailures.Add(float64(len(entries)))
			log.Printf("session batch event publish failed (records=%d): %v", len(entries), err)
		}
	} else if w.publish != nil {
		for _, entry := range entries {
			w.publishBestEffort(ctx, entry)
		}
	}
	return entries, nil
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
	truncatedPlan := false
	for _, r := range rows {
		if r.entry.Kind == "session_header" || isImportBoundary(r.entry) || isRunControl(r.entry.Kind) || IsDetachedAnnotation(r.entry.Kind) || keep[r.entry.ID] && r.entry.ID != "" {
			out.Write(r.raw)
			out.WriteByte('\n')
		} else if r.entry.Kind == "plan_update" && (r.entry.LoopName == "" || r.entry.LoopName == "root") {
			truncatedPlan = true
		}
	}
	meta := map[string]any{"kind": "truncate", "epoch": w.epoch + 1, "previous_high_log_seq": w.next, "log_seq": w.next + 1, "target_id": target}
	if truncatedPlan {
		meta["truncated_plan"] = true
	}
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
		w.failed = true
		w.root.Remove(temp)
		return Entry{}, err
	}
	w.next++
	w.epoch++
	w.entries, w.offset, w.line, w.identity = nil, 0, 0, ""
	entry := Entry{Kind: "truncate", LogSeq: w.next, TargetID: target, Extra: map[string]json.RawMessage{}}
	if commandID != "" {
		entry.Extra["command_id"], _ = json.Marshal(commandID)
	}
	if truncatedPlan {
		entry.Extra["truncated_plan"] = json.RawMessage(`true`)
	}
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
	case "run_start", "run_end", "step_start", "step_end", "loop_started", "loop_ended", "child_pause", "truncate", "chat_start_started", "chat_start_passed", "chat_start_ready":
		return true
	}
	return false
}
