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

// ReadRootDisplayHistoryAt streams the journal for the history tree. An ID
// still takes precedence over the usual idless control layout in imported logs.
func ReadRootDisplayHistoryAt(ctx context.Context, workspace, id string) (history History, err error) {
	if err := validateHistorySessionID(id); err != nil {
		return History{}, err
	}
	for attempt := 0; attempt <= 2; attempt++ {
		var entries []Entry
		err = withMessageJournal(ctx, workspace, id, func(f *os.File, open historyOpenFunc, version messageVersion) error {
			if err := scanJournalLines(ctx, f, 0, version.size, 0, func(raw []byte, pos messagePosition) error {
				if !utf8.Valid(raw) {
					if raw[len(raw)-1] != '\n' {
						return nil // torn UTF-8 suffix of a live append
					}
					return errors.New("session history is not valid UTF-8")
				}
				raw = bytes.TrimSpace(raw)
				if len(raw) == 0 {
					return nil
				}
				if raw[0] == '{' && json.Valid(raw) {
					fields, duplicate := objectFieldViews(raw)
					if !duplicate && !hasFieldAlias(fields, "kind", "id", "log_seq") {
						if err := validateStoredLogSeq(fields["log_seq"]); err != nil {
							return fmt.Errorf("history line %d: %w", pos.line+1, err)
						}
						var kind, id string
						_ = json.Unmarshal(fields["kind"], &kind)
						_ = json.Unmarshal(fields["id"], &id)
						if !displayHistoryRecord(kind, id) {
							return nil
						}
					}
				}
				entry, ok, err := decodeMessageEntry(raw, pos)
				if ok && displayHistoryRecord(entry.Kind, entry.ID) {
					entries = append(entries, entry)
				}
				return err
			}); err != nil {
				return err
			}
			if err := materializeExternalEntriesWithContext(ctx, open, entries); err != nil {
				return err
			}
			// Reopen by workspace path to detect replacement of the journal or
			// its parent during the read. Appends still include this snapshot.
			matches := false
			err := withMessageJournal(ctx, workspace, id, func(_ *os.File, _ historyOpenFunc, current messageVersion) error {
				matches = versionIncludes(current, version)
				return nil
			})
			if err == nil && !matches {
				return ErrPathChanged
			}
			return err
		})
		if err == nil {
			return HistoryFromEntries(entries), nil
		}
		if !errors.Is(err, ErrPathChanged) {
			break
		}
	}
	return History{}, err
}

func displayHistoryRecord(kind, id string) bool {
	switch kind {
	case "rewind_marker", "truncate", "mark_deprecated", "restore_deprecated", "activate_branch":
		return true
	case "session_header":
		return false
	default:
		return id != "" && !IsDetachedAnnotation(kind)
	}
}

// DisplayMessageAndData decodes the fields consumed by the history tree with
// the same legacy number normalization as Entry.MarshalJSON.
func (e Entry) DisplayMessageAndData() (message, data map[string]any, err error) {
	if identifierRawPending(e) {
		return nil, nil, ErrNonFinite
	}
	rawMessage := e.Message
	if len(rawMessage) == 0 {
		rawMessage = e.Extra["message"]
	}
	decode := func(raw json.RawMessage) (map[string]any, error) {
		if len(raw) == 0 {
			return nil, nil
		}
		if !utf8.Valid(raw) {
			return nil, errors.New("history entry is not valid UTF-8")
		}
		decoder := json.NewDecoder(bytes.NewReader(normalizeNonFinite(raw)))
		decoder.UseNumber()
		var value any
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		object, _ := value.(map[string]any)
		return object, nil
	}
	message, err = decode(rawMessage)
	if err == nil && e.Kind == "ask_user_answer" {
		data, err = decode(e.Extra["data"])
	}
	return message, data, err
}
