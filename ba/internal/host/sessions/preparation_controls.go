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

// ReadPreparationControls scans the committed journal without retaining message
// bodies. BeginPreparation calls it while holding the same lock as admission.
func ReadPreparationControls(ctx context.Context, workspace, sessionID string) ([]Entry, uint64, error) {
	var controls []Entry
	var admissionSeq uint64
	err := withSessionHistoryOpenAt(workspace, sessionID, func(open historyOpenFunc) error {
		f, err := open("session.jsonl")
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		return scanJournalLines(ctx, f, 0, info.Size(), 0, func(raw []byte, pos messagePosition) error {
			// An unfinished append isn't committed, even if it is valid JSON.
			if raw[len(raw)-1] != '\n' {
				return nil
			}
			if !utf8.Valid(raw) {
				return errors.New("session history is not valid UTF-8")
			}
			entry, err := preparationEntry(raw, pos.line)
			if err != nil {
				return err
			}
			if isAdmissionBoundary(entry.Kind, entry.ID) {
				admissionSeq = max(admissionSeq, entry.LogSeq)
			}
			switch entry.Kind {
			case "run_start", "run_end", "run_rejected", "step_start", "step_end", "run_recovered", "truncate":
				controls = append(controls, entry)
			}
			return nil
		})
	})
	return controls, admissionSeq, err
}

func preparationEntry(raw []byte, line int) (Entry, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return Entry{}, nil
	}
	if raw[0] != '{' || !json.Valid(raw) {
		entry, ok, err := decodeHistoryLine(raw, line)
		if ok && entry.LogSeq == 0 {
			entry.LogSeq = uint64(line + 1)
		}
		return entry, err
	}
	fields, _ := objectFieldViews(raw)
	sequence := fields["log_seq"]
	if err := validateStoredLogSeq(sequence); err != nil {
		return Entry{}, fmt.Errorf("history line %d: %w", line+1, err)
	}
	entry := Entry{LogSeq: uint64(line + 1)}
	_ = json.Unmarshal(fields["kind"], &entry.Kind)
	_ = json.Unmarshal(fields["id"], &entry.ID)
	if len(sequence) != 0 {
		_ = json.Unmarshal(sequence, &entry.LogSeq)
	}
	switch entry.Kind {
	case "run_start", "run_end", "run_rejected", "step_start", "step_end", "run_recovered", "truncate":
		entry.Extra = make(map[string]json.RawMessage)
		for _, name := range []string{"run_id", "pre_llm_rejected", importBoundaryKey} {
			if value := fields[name]; value != nil {
				entry.Extra[name] = bytes.Clone(value)
			}
		}
	}
	return entry, nil
}
