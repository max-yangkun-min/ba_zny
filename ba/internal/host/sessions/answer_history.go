package sessions

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"unicode/utf8"
)

// ReadAnswerHistory keeps branch links and answer admission evidence while
// streaming past message bodies and tool outputs.
func ReadAnswerHistory(ctx context.Context, workspace, sid string) (History, error) {
	if err := validateHistorySessionID(sid); err != nil {
		return History{}, err
	}
	root, err := openSessionHistoryRoot(workspace, sid)
	if err != nil {
		return History{}, err
	}
	defer root.Close()
	file, err := root.Open("session.jsonl")
	if errors.Is(err, os.ErrNotExist) {
		return HistoryFromEntries(nil), nil
	}
	if err != nil {
		return History{}, err
	}
	defer file.Close()

	var entries []Entry
	reader := bufio.NewReader(file)
	for line := 0; ; line++ {
		if err := ctx.Err(); err != nil {
			return History{}, err
		}
		raw, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return HistoryFromEntries(entries), nil
		}
		if err != nil {
			return History{}, err
		}
		if !utf8.Valid(raw) {
			return History{}, errors.New("session history is not valid UTF-8")
		}
		entry, ok, err := decodeAnswerHistoryLine(raw, line)
		if err != nil {
			return History{}, err
		}
		if ok {
			if entry.LogSeq == 0 {
				entry.LogSeq = uint64(line + 1)
			}
			entries = append(entries, entry)
		}
	}
}

func decodeAnswerHistoryLine(raw []byte, line int) (Entry, bool, error) {
	var fields struct {
		Kind     string          `json:"kind"`
		ID       string          `json:"id"`
		Parent   string          `json:"parent_id"`
		Target   string          `json:"target_id"`
		Activate *bool           `json:"activate_branch"`
		Seq      json.RawMessage `json:"log_seq"`
	}
	if err := json.Unmarshal(raw, &fields); err != nil || fields.Kind == "" ||
		fields.Kind == "ask_user_answer" || fields.Kind == "run_start" ||
		fields.Kind == "truncate" || validateStoredLogSeq(fields.Seq) != nil {
		// Reuse the legacy parser for malformed and non-finite records, and
		// retain only the controls used by the shared branch selection logic.
		full, ok, err := decodeHistoryLine(raw, line)
		entry := Entry{Kind: full.Kind, ID: full.ID, ParentID: full.ParentID, TargetID: full.TargetID,
			ActivateBranch: full.ActivateBranch, LogSeq: full.LogSeq}
		for _, key := range []string{"run_id", "run_spec",
			"resume_on_restart", "received_at", "time_zone", importBoundaryKey, "data"} {
			if value, ok := full.Extra[key]; ok && (key != "data" || entry.Kind == "ask_user_answer") {
				if entry.Extra == nil {
					entry.Extra = make(map[string]json.RawMessage)
				}
				entry.Extra[key] = value
			}
		}
		return entry, ok, err
	}
	entry := Entry{Kind: fields.Kind, ID: fields.ID, ParentID: fields.Parent, TargetID: fields.Target, ActivateBranch: fields.Activate}
	_ = json.Unmarshal(fields.Seq, &entry.LogSeq)
	return entry, true, nil
}
