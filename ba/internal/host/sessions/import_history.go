package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ImportHistory replaces only an idle target, while this writer owns its
// sidecar lock. Root and legacy child image conversion share the offline
// migrator. S1 must extract media before calling this and never import lock
// files; on error the caller must not start a run on the partially imported
// target. No production import route calls this preparation API yet.
func (w *Writer) ImportHistory(ctx context.Context, data []byte, children map[string][]byte) (Entry, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return Entry{}, errors.New("history writer is unavailable")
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
	// Skipped legacy lines also count towards the sequence high water.
	high = max(high, uint64(len(bytes.Split(bytes.TrimSuffix(data, []byte{'\n'}), []byte{'\n'}))))
	for name, raw := range children {
		if filepath.Base(name) != name || strings.ContainsAny(name, `/\`) || !strings.HasPrefix(name, "agent-") || !strings.HasSuffix(name, ".jsonl") {
			return Entry{}, ErrPathOutsideRoot
		}
		if _, err := ReadFrom(bytes.NewReader(raw)); err != nil {
			return Entry{}, fmt.Errorf("child %s: %w", name, err)
		}
	}
	converted, err := convertImageHistory(w.root, data, w.sessionID)
	if err != nil {
		return Entry{}, err
	}
	// Remove old legacy logs while retaining sidecar locks and media.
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
	if w.publish != nil {
		w.publishBestEffort(ctx, receipt)
	}
	return receipt, nil
}
