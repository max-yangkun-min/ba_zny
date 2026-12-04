package sessions

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"unicode/utf8"
)

const windowCheckpointName = "window-checkpoint.json"

type windowAnchor struct {
	ID     string `json:"compaction_entry_id"`
	LogSeq uint64 `json:"checkpoint_log_seq"`
	Offset int64  `json:"checkpoint_offset"`
}

type windowCheckpoint struct {
	windowAnchor
	Version   int     `json:"version"`
	Epoch     uint64  `json:"epoch"`
	Identity  string  `json:"journal_identity"`
	BranchTip string  `json:"branch_tip"`
	Entries   []Entry `json:"entries"`
	Digest    []byte  `json:"digest,omitempty"`
}

func removeWindowCheckpoint(root *os.Root) error {
	err := root.Remove(windowCheckpointName)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return syncRootDir(root)
}

func isWindowCompaction(entry Entry) bool {
	if entry.Kind != "compaction" || entry.ID == "" || len(entry.Message) == 0 ||
		(entry.LoopName != "" && entry.LoopName != "root") {
		return false
	}
	data := compactionData(entry)
	if data["fallback_applied"] == true {
		return false
	}
	switch data["status"] {
	case nil, "", "completed", "succeeded", "success":
	default:
		return false
	}
	rangeData, _ := data["summary_range"].(map[string]any)
	start, _ := rangeData["start_entry_id"].(string)
	end, _ := rangeData["end_entry_id"].(string)
	if start == "" || end == "" {
		return false
	}
	var message struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	return json.Unmarshal(entry.Message, &message) == nil && message.Role == "user" &&
		len(message.Content) != 0 && string(message.Content) != "null"
}

func unsupportedWindowEntry(entry Entry) bool {
	if (entry.LoopName != "" && entry.LoopName != "root") ||
		(IsDetachedAnnotation(entry.Kind) && entry.ID != "") ||
		(len(entry.Message) != 0 && !json.Valid(entry.Message)) || identifierRawPending(entry) {
		return true
	}
	for _, raw := range entry.Extra {
		if !json.Valid(raw) {
			return true
		}
	}
	switch entry.Kind {
	case "rewind_marker", "truncate", "restore_deprecated", "loop_started", "loop_ended", "child_pause",
		"finalization", "post_chat_followup":
		return true
	}
	return false
}

func (w *Writer) writeWindowCheckpoint(ctx context.Context) error {
	anchor := w.windowAnchor
	if anchor.Offset > w.offset || w.identity == "" {
		return nil
	}
	var entries []Entry
	if w.entriesLoaded {
		entries = w.entries
	} else {
		f, err := w.root.Open("session.jsonl")
		if err != nil {
			return err
		}
		defer f.Close()
		err = scanJournal(ctx, io.LimitReader(f, anchor.Offset), func(entry Entry) bool {
			entries = append(entries, entry)
			return true
		})
		if err != nil {
			return err
		}
	}
	cut := slices.IndexFunc(entries, func(entry Entry) bool { return entry.LogSeq == anchor.LogSeq })
	if cut < 0 || slices.ContainsFunc(entries[:cut+1], unsupportedWindowEntry) {
		return nil
	}
	ids := make(map[string]uint64)
	for _, entry := range entries[:cut+1] {
		if entry.ID != "" {
			if ids[entry.ID] != 0 {
				return nil
			}
			ids[entry.ID] = entry.LogSeq
		}
	}
	history := HistoryFromEntries(entries[:cut+1])
	if history.ActiveBranch != anchor.ID {
		return nil
	}
	window := checkpointEntries(history.ActiveBranchEntries(), entries[cut], ids)
	if len(window) == 0 {
		return nil
	}
	checkpoint := windowCheckpoint{windowAnchor: anchor, Version: 1, Epoch: w.epoch, Identity: w.identity,
		BranchTip: anchor.ID, Entries: window}
	payload, err := json.Marshal(checkpoint)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(payload)
	checkpoint.Digest = sum[:]
	if err := atomicImageWriteTo(w.root, windowCheckpointName, func(dst io.Writer) error {
		return json.NewEncoder(dst).Encode(checkpoint)
	}); err != nil {
		return err
	}
	w.windowIDs = ids
	return nil
}

// Keep the raw inputs to folding. The range endpoints let the existing model
// fold position the summary, and Context is folded again against the live tail.
func checkpointEntries(branch []Entry, compaction Entry, priorIDs map[string]uint64) []Entry {
	rangeData, _ := compactionData(compaction)["summary_range"].(map[string]any)
	planned := FoldPlanningEntries(branch)
	start, end := -1, -1
	for i, entry := range planned {
		switch {
		case entry.ID == rangeData["start_entry_id"]:
			start = i
		}
		if entry.ID == rangeData["end_entry_id"] {
			end = i
		}
	}
	compacted := slices.IndexFunc(planned, func(entry Entry) bool { return entry.ID == compaction.ID })
	if start < 0 || end < start || compacted <= end {
		return nil
	}

	covered := make(map[string]bool, end-start+1)
	latestContext := map[string]Entry{}
	for _, entry := range planned[start : end+1] {
		covered[entry.ID] = true
		if entry.Kind == "context" && !IsMessageContext(entry) {
			latestContext[windowContextKey(entry)] = entry
		}
	}
	// A planning fold can hide records inside the range before compaction
	// sees them. Classify the cut in original order so they stay out of the file.
	inCut := false
	var retained []Entry
	targets := map[string]bool{}
	for _, entry := range branch {
		if entry.ID == planned[start].ID {
			inCut = true
		}
		inRange := inCut && !IsDetachedAnnotation(entry.Kind)
		if entry.ID == planned[end].ID {
			inCut = false
		}
		keep := !inRange || entry.ID == planned[start].ID || entry.ID == planned[end].ID
		switch entry.Kind {
		case "planning_enter", "planning_exit", "planning_summary", "plan_update", "mode_change", "mark_deprecated", "tool_result_archive":
			keep = true
		case "compaction":
			if !keep && covered[entry.ID] {
				// Earlier summaries inside the cut only supply archive metadata.
				data := make(map[string]json.RawMessage)
				_ = json.Unmarshal(entry.Extra["data"], &data)
				archive, _ := json.Marshal(map[string]json.RawMessage{
					"archived_tool_calls": data["archived_tool_calls"], "superseded_context_entry_ids": data["superseded_context_entry_ids"],
				})
				entry = Entry{Kind: "tool_result_archive", Extra: map[string]json.RawMessage{"data": archive}}
				keep = true
			}
		case "context":
			if inRange && covered[entry.ID] && !IsMessageContext(entry) {
				latest := latestContext[windowContextKey(entry)]
				data := compactionData(latest)
				keep = keep || latest.ID == entry.ID || data["full_content"] == nil || data["action"] == "removed"
			}
		}
		if keep {
			if inRange && (entry.Kind == "message" || entry.Kind == "ask_user_answer" || entry.Kind == "tool_result") {
				// The model fold uses these range endpoints only as anchors.
				entry = Entry{Kind: entry.Kind, ID: entry.ID, ParentID: entry.ParentID, LogSeq: entry.LogSeq}
			}
			retained = append(retained, entry)
			targets[entry.ID] = true
		}
	}
	baselines, _ := SynthesizeCompactionBaselines(planned, start, end, compaction, nil)
	for _, baseline := range baselines {
		targets[baseline.ID] = true
	}

	// An annotation for an unknown ID can still affect a future tail entry.
	keepTarget := func(id string) bool { return targets[id] || priorIDs[id] == 0 }
	window := retained[:0]
	for _, entry := range retained {
		switch entry.Kind {
		case "model_image_filter", "mark_deprecated":
			entry.EntryIDs = slices.DeleteFunc(slices.Clone(entry.EntryIDs), func(id string) bool { return !keepTarget(id) })
			if len(entry.EntryIDs) == 0 {
				continue
			}
		case "compaction", "tool_result_archive":
			entry = windowArchiveTargets(entry, keepTarget)
			if entry.Kind == "tool_result_archive" && len(entry.Extra["data"]) == 0 {
				continue
			}
		}
		window = append(window, entry)
	}
	return window
}

func windowContextKey(entry Entry) string {
	var source map[string]any
	_ = json.Unmarshal(entry.Extra["source"], &source)
	_, _, key := contextIdentityFromSource(source, entry.ID)
	return key
}

func windowArchiveTargets(entry Entry, keepTarget func(string) bool) Entry {
	// Keep fields other than the two archive effects byte-for-byte. A
	// call-ID-only replacement may still apply to a later retry.
	data := make(map[string]json.RawMessage)
	if json.Unmarshal(entry.Extra["data"], &data) != nil || data == nil {
		return entry
	}
	var calls []json.RawMessage
	if json.Unmarshal(data["archived_tool_calls"], &calls) == nil {
		calls = slices.DeleteFunc(calls, func(raw json.RawMessage) bool {
			var call struct {
				ID string `json:"entry_id"`
			}
			return json.Unmarshal(raw, &call) == nil && call.ID != "" && !keepTarget(call.ID)
		})
		data["archived_tool_calls"], _ = json.Marshal(calls)
	}
	var ids []string
	if json.Unmarshal(data["superseded_context_entry_ids"], &ids) == nil {
		ids = slices.DeleteFunc(ids, func(id string) bool { return !keepTarget(id) })
		data["superseded_context_entry_ids"], _ = json.Marshal(ids)
	}
	if entry.Kind == "tool_result_archive" && entry.ID == "" && len(calls) == 0 && len(ids) == 0 {
		return Entry{Kind: entry.Kind}
	}
	entry.Extra = CloneEntries([]Entry{entry})[0].Extra
	entry.Extra["data"], _ = json.Marshal(data)
	return entry
}

// ReadModelWindow returns the model's active chain followed by detached
// annotations. The authoritative fallback is History's normal branch read.
func (w *Writer) ReadModelWindow(ctx context.Context) (entries []Entry, tip string, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.failed {
		return nil, "", os.ErrClosed
	}
	if entries, tip, ok := w.readWindowCheckpoint(ctx); ok {
		return entries, tip, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	entries, err = w.loadEntriesLocked()
	if err != nil {
		return nil, "", err
	}
	history := HistoryFromEntries(entries)
	window := CloneEntries(history.ActiveBranchEntries())
	if err := materializeExternalEntriesWithContext(ctx, w.root.Open, window); err != nil {
		return nil, "", err
	}
	return window, history.ActiveBranch, nil
}

func (w *Writer) readWindowCheckpoint(ctx context.Context) ([]Entry, string, bool) {
	if w.windowAnchor.ID == "" || w.windowIDs == nil {
		return nil, "", false
	}
	raw, err := w.root.ReadFile(windowCheckpointName)
	if err != nil {
		return nil, "", false
	}
	var checkpoint windowCheckpoint
	if json.Unmarshal(raw, &checkpoint) != nil || checkpoint.Version != 1 || checkpoint.Epoch != w.epoch ||
		checkpoint.windowAnchor != w.windowAnchor || checkpoint.BranchTip != checkpoint.ID ||
		checkpoint.Identity != w.identity || checkpoint.LogSeq > w.next || checkpoint.Offset > w.offset {
		return nil, "", false
	}
	digest := checkpoint.Digest
	checkpoint.Digest = nil
	payload, err := json.Marshal(checkpoint)
	sum := sha256.Sum256(payload)
	if err != nil || !bytes.Equal(digest, sum[:]) {
		return nil, "", false
	}
	f, err := w.openJournalRange(checkpoint.Offset, checkpoint.Identity)
	if err != nil {
		return nil, "", false
	}
	defer f.Close()
	tail := &io.LimitedReader{R: f, N: w.offset - checkpoint.Offset}
	entries, tip, err := extendWindow(ctx, checkpoint, w.windowIDs, tail)
	if err != nil || tail.N != 0 || materializeExternalEntriesWithContext(ctx, w.root.Open, entries) != nil {
		return nil, "", false
	}
	return entries, tip, true
}

var errWindowFallback = errors.New("model window requires full history")

func extendWindow(ctx context.Context, checkpoint windowCheckpoint, priorIDs map[string]uint64, tail io.Reader) ([]Entry, string, error) {
	var entries, annotations []Entry
	newIDs := map[string]bool{}
	for _, entry := range checkpoint.Entries {
		if IsDetachedAnnotation(entry.Kind) {
			annotations = append(annotations, entry)
		} else {
			entries = append(entries, entry)
		}
	}
	tip, seq := checkpoint.BranchTip, checkpoint.LogSeq
	err := scanJournal(ctx, tail, func(entry Entry) bool {
		prior := priorIDs[entry.ID]
		if !entry.HasStoredLogSeq() || entry.LogSeq <= seq || unsupportedWindowEntry(entry) ||
			IsPlanningEnter(entry) || IsPlanningExit(entry) || entry.Kind == "planning_summary" ||
			(entry.Kind == "compaction" && (len(entry.Message) != 0 || entry.ID != "")) ||
			(prior != 0 && prior <= checkpoint.LogSeq) || newIDs[entry.ID] {
			return false
		}
		seq = entry.LogSeq
		if entry.Kind == "mark_deprecated" && slices.ContainsFunc(entry.EntryIDs, func(id string) bool { return !newIDs[id] }) {
			return false
		}
		if IsDetachedAnnotation(entry.Kind) {
			annotations = append(annotations, entry)
			return true
		}
		if entry.ID == "" {
			return true
		}
		next := historyBranchTip(tip, entry.Kind, entry.ID, entry.TargetID, entry.ActivateBranch != nil && !*entry.ActivateBranch)
		if next != entry.ID || entry.ParentID != tip {
			return false
		}
		tip = next
		newIDs[entry.ID] = true
		entries = append(entries, entry)
		return true
	})
	return append(entries, annotations...), tip, err
}

// scanJournal reads complete records and supports entries larger than a
// Scanner token. Blank or malformed lines are safe through the full reader.
func scanJournal(ctx context.Context, source io.Reader, visit func(Entry) bool) error {
	reader := bufio.NewReader(source)
	for line := 0; ; line++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		raw, err := reader.ReadBytes('\n')
		if err == io.EOF && len(raw) == 0 {
			return nil
		}
		if err != nil {
			return err
		}
		entry, ok, err := decodeHistoryLine(raw, line)
		if err != nil {
			return err
		}
		if !ok || !utf8.Valid(raw) {
			return errWindowFallback
		}
		if entry.LogSeq == 0 {
			entry.LogSeq = uint64(line + 1)
			entry.syntheticLogSeq = true
		}
		if !visit(entry) {
			return errWindowFallback
		}
	}
}
