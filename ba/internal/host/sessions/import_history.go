package sessions

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const importBoundaryKey = "import_boundary"

func ImportBoundaryLogSeq(history History) uint64 {
	entries := history.Entries
	current := EntriesAfterImport(entries)
	if len(current) == len(entries) {
		return 0
	}
	return entries[len(entries)-len(current)-1].LogSeq
}

// EntriesAfterImport limits live controls to the current session incarnation.
func EntriesAfterImport(entries []Entry) []Entry {
	for i := len(entries) - 1; i >= 0; i-- {
		if isImportBoundary(entries[i]) {
			return entries[i+1:]
		}
	}
	return entries
}

func isImportBoundary(entry Entry) bool {
	return entry.Kind == "truncate" && string(entry.Extra[importBoundaryKey]) == "true"
}

// ImportHistory replaces only an idle target, while this writer owns its
// sidecar lock. Root and legacy child image conversion share the offline
// migrator. S1 must extract media before calling this and never import lock
// files; on error the caller must not start a run on the partially imported
// target.
func (w *Writer) ImportHistory(ctx context.Context, data []byte, children map[string][]byte) (Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return Entry{}, errors.New("history writer is unavailable")
	}

	if err := removeWindowCheckpoint(w.root); err != nil {
		return Entry{}, err
	}
	if cut := bytes.LastIndexByte(data, '\n') + 1; cut < len(data) {
		tail, err := ReadFrom(bytes.NewReader(data[cut:]))
		if err != nil || len(tail) != 1 {
			data = bytes.Clone(data[:cut])
		}
	}
	entries, err := ReadFrom(bytes.NewReader(data))
	if err != nil {
		return Entry{}, err
	}
	if err := validateFrozenRunFields(w.root, entries); err != nil {
		return Entry{}, err
	}
	checkedResults := make(map[string]bool)
	checkToolResults := func(entries []Entry) error {
		for _, entry := range entries {
			name, _, _, ok := toolResultReference(entry.Kind, entry.Message)
			if !ok || checkedResults[name] {
				continue
			}
			if err := ValidateHistoryAsset(w.root.Name(), toolResultDir+"/"+name); err != nil {
				return fmt.Errorf("imported tool result %q: %w", name, err)
			}
			checkedResults[name] = true
		}
		return nil
	}
	if err := checkToolResults(entries); err != nil {
		return Entry{}, err
	}
	high, epoch := w.next, w.epoch
	var last uint64
	for _, entry := range entries {
		if entry.LogSeq <= last || entry.LogSeq < entry.physicalLine {
			return Entry{}, errors.New("invalid imported log sequence")
		}
		last = entry.LogSeq
		high = max(high, last)
		if entry.Kind == "truncate" {
			var previous, current uint64
			_ = json.Unmarshal(entry.Extra["previous_high_log_seq"], &previous)
			_ = json.Unmarshal(entry.Extra["epoch"], &current)
			high = max(high, previous)
			epoch = max(epoch, current)
		}
	}
	high = max(high, uint64(len(bytes.Split(bytes.TrimSuffix(data, []byte{'\n'}), []byte{'\n'}))))
	for name, raw := range children {
		if filepath.Base(name) != name || strings.ContainsAny(name, `/\`) || !strings.HasPrefix(name, "agent-") || !strings.HasSuffix(name, ".jsonl") {
			return Entry{}, ErrPathOutsideRoot
		}
		childEntries, err := ReadFrom(bytes.NewReader(raw))
		if err != nil {
			return Entry{}, fmt.Errorf("child %s: %w", name, err)
		}
		if err := validateFrozenRunFields(w.root, childEntries); err != nil {
			return Entry{}, fmt.Errorf("child %s: %w", name, err)
		}
		if err := checkToolResults(childEntries); err != nil {
			return Entry{}, fmt.Errorf("child %s: %w", name, err)
		}
	}
	data, err = w.normalizeImportedRunFields(data, true)
	if err != nil {
		return Entry{}, err
	}
	converted, err := convertImageHistory(w.root, data, w.sessionID)
	if err != nil {
		return Entry{}, err
	}
	sub, openErr := w.root.Open("subagents")
	if openErr == nil {
		names, err := sub.Readdirnames(-1)
		sub.Close()
		if err != nil {
			return Entry{}, err
		}
		for _, name := range names {
			if strings.HasPrefix(name, "agent-") && strings.HasSuffix(name, ".jsonl") {
				if err := w.root.Remove("subagents/" + name); err != nil {
					return Entry{}, err
				}
			}
		}
	} else if !errors.Is(openErr, os.ErrNotExist) {
		return Entry{}, openErr
	}
	for name, raw := range children {
		raw, err = w.normalizeImportedRunFields(raw, false)
		if err != nil {
			return Entry{}, err
		}
		convertedChild, err := convertImageHistory(w.root, raw, w.sessionID)
		if err != nil {
			return Entry{}, err
		}
		if err := w.root.Mkdir("subagents", 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return Entry{}, err
		}
		if err := atomicImageWrite(w.root, "subagents/"+name, convertedChild); err != nil {
			return Entry{}, err
		}
	}
	receipt := Entry{Kind: "truncate", LogSeq: high + 1, TargetID: HistoryFromEntries(entries).ActiveBranch, Extra: map[string]json.RawMessage{}}
	receipt.Extra[importBoundaryKey] = json.RawMessage("true")
	receipt.Extra["epoch"], _ = json.Marshal(epoch + 1)
	receipt.Extra["previous_high_log_seq"], _ = json.Marshal(high)
	control, err := json.Marshal(receipt)
	if err != nil {
		return Entry{}, err
	}
	output := bytes.Clone(converted)
	if len(output) > 0 && output[len(output)-1] != '\n' {
		output = append(output, '\n')
	}
	output = append(output, control...)
	output = append(output, '\n')
	if err := atomicImageWrite(w.root, "session.jsonl", output); err != nil {
		w.failed = true
		return Entry{}, err
	}
	w.next = high + 1
	w.epoch = epoch + 1
	w.windowAnchor, w.windowIDs = windowAnchor{}, nil
	if w.publish != nil {
		w.publishBestEffort(ctx, receipt)
	}
	return receipt, nil
}

// OpenHistoryImportArchive pins one server-staged source before opening a writer.
// The request only names a random file beneath its own session metadata root.
func OpenHistoryImportArchive(workspace, sessionID, name string) (*os.File, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, err
	}
	const prefix = ".history-import-"
	if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, ".zip") {
		return nil, ErrPathOutsideRoot
	}
	token := strings.TrimSuffix(strings.TrimPrefix(name, prefix), ".zip")
	if decoded, err := hex.DecodeString(token); err != nil || len(decoded) != 16 || token != strings.ToLower(token) {
		return nil, ErrPathOutsideRoot
	}
	return OpenRegularNoFollow(workspace, filepath.Join(sessionID, ".blade", name))
}

type importContextReader struct {
	ctx    context.Context
	source io.Reader
}

func (r importContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(p)
}

// ImportArchive keeps assets streamed; root and child normalization deliberately
// retain ImportHistory's existing in-memory behavior and writer-owned semantics.
func (w *Writer) ImportArchive(ctx context.Context, source *os.File) (Entry, error) {
	info, err := source.Stat()
	if err != nil {
		return Entry{}, err
	}
	archive, err := zip.NewReader(source, info.Size())
	if err != nil {
		return Entry{}, err
	}
	var history []byte
	children := make(map[string][]byte)
	seen := make(map[string]bool)
	for _, member := range archive.File {
		if err := ctx.Err(); err != nil {
			return Entry{}, err
		}
		name := member.Name
		if seen[name] || !member.Mode().IsRegular() {
			return Entry{}, ErrPathOutsideRoot
		}
		seen[name] = true
		input, err := member.Open()
		if err != nil {
			return Entry{}, err
		}
		stream := importContextReader{ctx: ctx, source: input}
		switch {
		case name == "session.jsonl":
			history, err = io.ReadAll(stream)
		case strings.HasPrefix(name, "subagents/"):
			child := strings.TrimPrefix(name, "subagents/")
			if filepath.Base(child) != child || strings.ContainsAny(child, `/\`) || !strings.HasPrefix(child, "agent-") || !strings.HasSuffix(child, ".jsonl") {
				err = ErrPathOutsideRoot
			} else {
				children[child], err = io.ReadAll(stream)
			}
		default:
			err = w.ImportAsset(name, stream)
		}
		err = errors.Join(err, input.Close())
		if err != nil {
			return Entry{}, err
		}
	}
	if !seen["session.jsonl"] {
		return Entry{}, errors.New("import archive has no root history")
	}
	if err := ctx.Err(); err != nil {
		return Entry{}, err
	}
	return w.ImportHistory(ctx, history, children)
}
