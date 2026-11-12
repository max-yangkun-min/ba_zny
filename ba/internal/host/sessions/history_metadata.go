package sessions

import (
	"bytes"
	"errors"
	"io"
	"os"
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
	body, err := io.ReadAll(f)
	if err != nil {
		return History{}, err
	}
	body = body[:bytes.LastIndexByte(body, '\n')+1]
	entries, err := ReadFrom(bytes.NewReader(body))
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
