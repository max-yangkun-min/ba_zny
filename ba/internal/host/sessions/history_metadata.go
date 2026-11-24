package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"unicode/utf8"
)

// ReadRootMetadataAt uses the same protected root and parser, but does not
// reopen old tool-results. Control/status checks need records, not their text.
// An unfinished append is ignored just as it is by the incremental consumer.
func ReadRootMetadataAt(workspace, sessionID string) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	root, err := openSessionHistoryRoot(workspace, sessionID)
	if err != nil {
		return History{}, err
	}
	defer root.Close()
	f, err := root.Open("session.jsonl")
	if errors.Is(err, os.ErrNotExist) {
		return HistoryFromEntries(nil), nil
	}
	if err != nil {
		return History{}, err
	}
	defer f.Close()
	body, err := readAll(f)
	if err != nil {
		return History{}, err
	}
	body = body[:bytes.LastIndexByte(body, '\n')+1]
	entries, err := decodeHistoryBytes(body, false)
	if err != nil {
		return History{}, err
	}
	return HistoryFromEntries(entries), nil
}

// MaterializeRootEntriesAt resolves only the frozen source branch passed by
// the finalizer. Abandoned/old external results cannot block event consumption.
func MaterializeRootEntriesAt(workspace, sessionID string, entries []Entry) error {
	if err := validateHistorySessionID(sessionID); err != nil {
		return err
	}
	if len(entries) == 0 {
		return nil
	}
	return withSessionHistoryOpenAt(workspace, sessionID, func(open historyOpenFunc) error {
		return materializeExternalEntriesWithOpener(open, entries)
	})
}

// ReadRootUnmaterializedAt reads the root session journal with the same layout
// and live-append semantics as ReadRootHistoryAt, without opening external
// tool-result files upfront so callers can filter entries first.
func ReadRootUnmaterializedAt(workspace, sessionID string) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	var entries []Entry
	err := withSessionHistoryOpenAt(workspace, sessionID, func(open historyOpenFunc) error {
		f, err := open("session.jsonl")
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		readEntries, readErr := readFrom(f, true)
		closeErr := f.Close()
		if readErr != nil {
			return readErr
		}
		if closeErr != nil {
			return closeErr
		}
		entries = readEntries
		return nil
	})
	if err != nil {
		return History{}, err
	}
	return HistoryFromEntries(entries), nil
}

// ReadRootMetadataEntriesAfterAt shares the P3 cursor/parser without reopening
// external tool files. The caller owns the returned raw batch.
func ReadRootMetadataEntriesAfterAt(workspace, sessionID string, offset int64, line uint64, identity string) ([]Entry, int64, uint64, string, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return nil, 0, 0, "", err
	}
	return readRootEntriesAfterAt(workspace, sessionID, offset, line, identity, false)
}

// ReadRootProjectionEntriesAfterAt retains only the display-side controls
// from run specs. The generic metadata reader also serves recovery consumers.
func ReadRootProjectionEntriesAfterAt(ctx context.Context, workspace, id string, offset int64, line uint64, identity string) (entries []Entry, nextOffset int64, nextLine uint64, fileID string, err error) {
	if err := validateHistorySessionID(id); err != nil {
		return nil, 0, 0, "", err
	}
	err = withMessageJournal(ctx, workspace, id, func(f *os.File, _ historyOpenFunc, version messageVersion) error {
		fileID = version.identity
		if identity != "" && (identity != fileID || offset > version.size) {
			offset, line = 0, 0
		}
		nextOffset, nextLine = offset, line
		var skipped uint64
		return scanJournalLines(ctx, f, offset, version.size, int(line), func(raw []byte, pos messagePosition) error {
			if raw[len(raw)-1] != '\n' {
				return nil
			}
			if !utf8.Valid(raw) {
				return errors.New("session history is not valid UTF-8")
			}
			entry, ok, err := decodeProjectionEntry(raw, pos)
			if err != nil {
				return err
			}
			if !ok {
				skipped++
				return nil
			}
			entry.physicalLine = uint64(pos.line + 1 - int(line))
			entry.skippedLinesBefore = skipped
			skipped = 0
			entries = append(entries, entry)
			nextOffset, nextLine = pos.offset+int64(len(raw)), uint64(pos.line+1)
			return nil
		})
	})
	return
}

func decodeProjectionEntry(raw []byte, pos messagePosition) (Entry, bool, error) {
	raw = bytes.TrimSpace(raw)
	decode := func() (Entry, bool, error) {
		entry, ok, err := decodeMessageEntry(raw, pos)
		if spec := entry.Extra["run_spec"]; ok && entry.Kind == "run_start" && len(spec) > 0 {
			entry.Extra["run_spec"] = projectionRunSpec(spec)
		}
		return entry, ok, err
	}
	if !bytes.Contains(raw, []byte(`"run_spec"`)) || !json.Valid(raw) {
		return decode()
	}
	fields, duplicate := objectFieldViews(raw)
	if duplicate || hasFieldAlias(fields, "kind", "run_spec") {
		return decode()
	}
	var kind string
	_ = json.Unmarshal(fields["kind"], &kind)
	if kind != "run_start" {
		return decode()
	}
	if spec := fields["run_spec"]; len(spec) > 0 {
		fields["run_spec"] = projectionRunSpec(spec)
	}
	for key, value := range fields {
		fields[key] = bytes.Clone(value)
	}
	var entry Entry
	if err := entry.unmarshalFields(fields); err != nil {
		return Entry{}, false, fmt.Errorf("history line %d: %w", pos.line+1, err)
	}
	if entry.LogSeq == 0 {
		entry.LogSeq, entry.syntheticLogSeq = uint64(pos.line+1), true
	}
	return entry, true, nil
}

func projectionRunSpec(raw json.RawMessage) json.RawMessage {
	// Match encoding/json's case-insensitive struct field lookup and retain
	// enough metadata for run status and branch selection.
	var controls struct {
		StartReason string          `json:"start_reason,omitempty"`
		Headless    bool            `json:"headless,omitempty"`
		Subagent    bool            `json:"subagent,omitempty"`
		BranchTip   string          `json:"branch_tip,omitempty"`
		Mode        string          `json:"mode,omitempty"`
		Model       json.RawMessage `json:"model,omitempty"`
	}
	_ = json.Unmarshal(raw, &controls)
	compact, _ := json.Marshal(controls)
	return compact
}

// RootProjectionVersion identifies a root snapshot for an in-flight read.
func RootProjectionVersion(ctx context.Context, workspace, id string) (key string, err error) {
	if err := validateHistorySessionID(id); err != nil {
		return "", err
	}
	err = withMessageJournal(ctx, workspace, id, func(_ *os.File, _ historyOpenFunc, version messageVersion) error {
		key = fmt.Sprintf("%#v", version)
		return nil
	})
	return
}
