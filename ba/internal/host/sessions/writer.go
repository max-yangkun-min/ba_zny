package sessions

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"log"
	"os"
	"slices"
	"sync"
	"unicode/utf8"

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
	sessionID         string
	mu                sync.Mutex
	root              *os.Root
	lock              *os.File
	next              uint64
	epoch             uint64
	publish           Publisher
	publishBatch      BatchPublisher
	closed            bool
	failed            bool
	entries           []Entry
	entriesLoaded     bool
	prepareDigest     string
	prepareFile       os.FileInfo
	windowAnchor      windowAnchor
	windowIDs         map[string]uint64
	offset            int64
	line              uint64
	identity          string
	trailingBytes     int64
	trailingLines     uint64
	deferSync         bool
	pendingSync       []string
	writtenToolAssets map[string]bool
}

// OpenWriter takes the session's sidecar lock for the writer's whole lifetime.
// It opens the session below workspace without following session path links.
// A competing writer returns ErrHistoryBusy immediately.
func OpenWriter(workspace, sessionID string, publish Publisher, batch ...BatchPublisher) (*Writer, error) {
	return openWriter(workspace, sessionID, publish, false, batch...)
}

// OpenAdmissionWriter loads the entries and byte fingerprint needed by StartClaim.
func OpenAdmissionWriter(workspace, sessionID string, publish Publisher, batch BatchPublisher) (*Writer, error) {
	return openWriter(workspace, sessionID, publish, true, batch)
}

func openWriter(workspace, sessionID string, publish Publisher, admission bool, batch ...BatchPublisher) (*Writer, error) {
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
	if err = w.repairAndLoad(admission); err != nil {
		w.Close()
		return nil, err
	}
	return w, nil
}

func (w *Writer) repairAndLoad(admission bool) error {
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
	// Keep only IDs while validating a journal with an existing checkpoint.
	// A newly appended ID must not shadow even an omitted branch ancestor.
	if _, err := w.root.Stat(windowCheckpointName); err == nil {
		w.windowIDs = make(map[string]uint64)
	}
	reader := bufio.NewReader(f)
	var last, line, skipped uint64
	var digest hash.Hash
	var scannedFile os.FileInfo
	if admission {
		scannedFile, err = f.Stat()
		if err != nil {
			return err
		}
		digest = sha256.New()
	}
	var offset int64
	var validationErr error
	for {
		raw, readErr := readJournalLine(reader)
		if readErr != nil && readErr != io.EOF {
			return readErr
		}
		if len(raw) == 0 {
			break
		}
		entry, ok, decodeErr := decodeHistoryLine(raw, int(line))
		if readErr == io.EOF {
			if decodeErr == nil && ok && utf8.Valid(raw) {
				if _, err = f.Seek(0, io.SeekEnd); err != nil {
					return err
				}
				if _, err = f.Write([]byte{'\n'}); err != nil {
					return err
				}
				offset++
			} else {
				if err = f.Truncate(offset); err != nil {
					return err
				}
				if err = f.Sync(); err != nil {
					return err
				}
				break
			}
			if err = f.Sync(); err != nil {
				return err
			}
		}
		if digest != nil {
			if !utf8.Valid(raw) && validationErr == nil {
				validationErr = errors.New("session history is not valid UTF-8")
			}
			_, _ = digest.Write(raw)
			if readErr == io.EOF {
				_, _ = digest.Write([]byte{'\n'})
			}
		}
		line++
		offset += int64(len(raw))
		w.next = max(w.next, line)
		if validationErr != nil {
			if readErr == io.EOF {
				break
			}
			continue
		}
		if decodeErr != nil {
			validationErr = fmt.Errorf("history line %d is invalid: %w", line, errors.Join(decodeErr, ErrNonFinite))
			continue
		}
		if !ok {
			skipped++
			continue
		}
		if entry.LogSeq == 0 {
			entry.LogSeq = line
			entry.syntheticLogSeq = true
		}
		if entry.LogSeq < line {
			validationErr = fmt.Errorf("history line %d has log_seq below its physical line number", line)
			continue
		}
		if entry.LogSeq <= last {
			validationErr = fmt.Errorf("history line %d has a repeated or decreasing log_seq", line)
			continue
		}
		last = entry.LogSeq
		w.next = max(w.next, last)
		if w.windowIDs != nil && entry.ID != "" && w.windowIDs[entry.ID] == 0 {
			w.windowIDs[entry.ID] = entry.LogSeq
		}
		if entry.Kind == "truncate" {
			var meta struct {
				Epoch    uint64 `json:"epoch"`
				Previous uint64 `json:"previous_high_log_seq"`
			}
			if err = json.Unmarshal(raw, &meta); err != nil {
				validationErr = err
				continue
			}
			w.epoch = max(w.epoch, meta.Epoch)
			w.next = max(w.next, meta.Previous)
		}
		if isWindowCompaction(entry) {
			w.windowAnchor = windowAnchor{entry.ID, entry.LogSeq, offset}
		}
		if admission {
			entry.physicalLine, entry.skippedLinesBefore = line, skipped
			w.entries = append(w.entries, entry)
		}
		skipped = 0
		w.offset, w.line = offset, line
	}

	if validationErr != nil {
		return validationErr
	}
	info, err := f.Stat()
	if err != nil {
		return err
	}
	w.identity, err = historyFileIdentity(f, info)
	w.trailingBytes, w.trailingLines = offset-w.offset, line-w.line
	if admission {
		w.entriesLoaded = true
		w.prepareDigest = hex.EncodeToString(digest.Sum(nil))
		if samePreparedFile(info, scannedFile) {
			w.prepareFile = info
		}
	}
	return err
}

func readJournalLine(reader *bufio.Reader) ([]byte, error) {
	raw, err := reader.ReadSlice('\n')
	if err != bufio.ErrBufferFull {
		return raw, err
	}
	line := append([]byte(nil), raw...)
	for err == bufio.ErrBufferFull {
		raw, err = reader.ReadSlice('\n')
		line = append(line, raw...)
	}
	return line, err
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

// JournalCursor pins the end of the journal before a run starts.
type JournalCursor struct {
	offset   int64
	identity string
}

func (w *Writer) JournalEnd() JournalCursor {
	w.mu.Lock()
	defer w.mu.Unlock()
	return JournalCursor{w.offset, w.identity}
}

// EntriesSince reads just the current run when its starting cursor is usable.
func (w *Writer) EntriesSince(ctx context.Context, start JournalCursor) ([]Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	if start.identity != "" && start.identity == w.identity && start.offset <= w.offset {
		f, err := w.openJournalRange(start.offset, start.identity)
		if err == nil {
			defer f.Close()
			var entries []Entry
			tail := &io.LimitedReader{R: f, N: w.offset - start.offset}
			err = scanJournal(ctx, tail, func(entry Entry) bool {
				entries = append(entries, entry)
				return true
			})
			if err == nil && tail.N == 0 {
				return entries, nil
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return w.entriesLocked()
}

func (w *Writer) openJournalRange(offset int64, identity string) (*os.File, error) {
	f, err := w.root.Open("session.jsonl")
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil {
		var current string
		current, err = historyFileIdentity(f, info)
		if err == nil && (current != identity || info.Size() != w.offset) {
			err = errWindowFallback
		}
	}
	if err == nil {
		_, err = f.Seek(offset, io.SeekStart)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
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
	return w.historyLocked()
}

// MetadataHistory returns a detached entry list whose field values are read-only.
// External text is resolved at its consumption point.
func (w *Writer) MetadataHistory() (History, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	entries, err := w.loadEntriesLocked()
	if err != nil {
		return History{}, err
	}
	return HistoryFromEntries(slices.Clone(entries)), nil
}

// MaterializeEntries resolves selected entries against the writer's locked root.
// The caller owns the slice. Shared raw field maps remain unmodified.
func (w *Writer) MaterializeEntries(ctx context.Context, entries []Entry) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return os.ErrClosed
	}
	return materializeExternalEntriesWithContext(ctx, w.root.Open, entries)
}

func (w *Writer) historyLocked() (History, error) {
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
	entries, err := w.loadEntriesLocked()
	if err != nil {
		return nil, err
	}
	return CloneEntries(entries), nil
}

func (w *Writer) loadEntriesLocked() ([]Entry, error) {
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	offset, line, identity := w.offset, w.line, w.identity
	if !w.entriesLoaded {
		offset, line, identity = 0, 0, ""
	}
	entries, offset, line, identity, err := readRootEntriesAfterWithOptions(w.root.Open, offset, line, identity, false)
	if err != nil {
		return nil, err
	}
	if identity == "" {
		return nil, os.ErrNotExist
	}
	if !w.entriesLoaded || identity != w.identity || offset < w.offset || line < w.line {
		w.entries = nil
	} else {
		for i := range entries {
			entries[i].physicalLine += w.line
		}
	}
	w.entries = append(w.entries, entries...)
	if offset != w.offset || identity != w.identity {
		w.trailingBytes, w.trailingLines = 0, 0
	}
	w.entriesLoaded = true
	w.offset, w.line, w.identity = offset, line, identity
	return w.entries, nil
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
	return w.appendBatchLocked(ctx, entries, false)
}
func (w *Writer) appendBatchLocked(ctx context.Context, entries []Entry, externalizeText bool) ([]Entry, error) {
	if w.closed || w.failed {
		return nil, os.ErrClosed
	}
	if len(entries) == 0 {
		return nil, nil
	}
	entries = CloneEntries(entries)
	cachedEntries := make([]Entry, len(entries))
	var data bytes.Buffer
	var anchor windowAnchor
	for i := range entries {
		delete(entries[i].Extra, importBoundaryKey)
		if err := w.freezeRunSpecFields(&entries[i]); err != nil {
			return nil, err
		}
		entries[i].LogSeq = w.next + uint64(i) + 1
		entries[i].syntheticLogSeq = false
		// Keep the literal message for the runner and publication. Only the
		// journal and its raw cache use the external text reference.
		stored := entries[i]
		if externalizeText {
			var err error
			stored, err = w.externalizeText(stored)
			if err != nil {
				return nil, err
			}
		}
		encoded, err := json.Marshal(stored)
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
		if isWindowCompaction(cached) {
			anchor = windowAnchor{cached.ID, cached.LogSeq, int64(data.Len())}
		}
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
	w.prepareFile = nil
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
	if offset == w.offset+w.trailingBytes && identity == w.identity {
		if w.entriesLoaded {
			cachedEntries[0].skippedLinesBefore = w.trailingLines
			for i := range cachedEntries {
				cachedEntries[i].physicalLine = w.line + w.trailingLines + uint64(i) + 1
			}
			w.entries = append(w.entries, cachedEntries...)
		}
		w.offset = offset + int64(data.Len())
		w.line += w.trailingLines + uint64(len(entries))
		w.trailingBytes, w.trailingLines = 0, 0
	}
	if anchor.ID != "" {
		anchor.Offset += offset
		w.windowAnchor = anchor
		if err := w.writeWindowCheckpoint(ctx); err != nil {
			log.Printf("session model window checkpoint failed (log_seq=%d): %v", anchor.LogSeq, err)
		}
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
	if err := removeWindowCheckpoint(w.root); err != nil {
		return Entry{}, err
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
	w.prepareFile = nil
	if err = renameImageFile(w.root, temp, "session.jsonl"); err != nil {
		w.failed = true
		w.root.Remove(temp)
		return Entry{}, err
	}
	w.next++
	w.epoch++
	w.entries, w.entriesLoaded, w.offset, w.line, w.identity = nil, false, 0, 0, ""
	w.windowAnchor, w.windowIDs = windowAnchor{}, nil
	w.trailingBytes, w.trailingLines = 0, 0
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
