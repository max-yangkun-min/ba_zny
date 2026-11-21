package sessions

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

func ReadReplayState(ctx context.Context, database *sql.DB, postgres bool, sessionID, userID string) (json.RawMessage, error) {
	query := "SELECT replay_state FROM sessions WHERE id=? AND user_id=?"
	if postgres {
		query = "SELECT replay_state FROM sessions WHERE id=$1 AND user_id=$2"
	}
	var value sql.NullString
	err := database.QueryRowContext(ctx, query, sessionID, userID).Scan(&value)
	if value.String == "" {
		return nil, err
	}
	return json.RawMessage(value.String), err
}

func MergeReplayState(ctx context.Context, database *sql.DB, postgres bool, sessionID, userID string, fields map[string]any) (json.RawMessage, error) {
	return mergeReplayState(ctx, database, postgres, sessionID, userID, fields, false)
}

var ErrReplayInactive = errors.New("replay is no longer active")

func MergeActiveReplayState(ctx context.Context, database *sql.DB, postgres bool, sessionID, userID string, fields map[string]any) (json.RawMessage, error) {
	return mergeReplayState(ctx, database, postgres, sessionID, userID, fields, true)
}

func mergeReplayState(ctx context.Context, database *sql.DB, postgres bool, sessionID, userID string, fields map[string]any, activeOnly bool) (json.RawMessage, error) {
	query := "UPDATE sessions SET replay_state=? WHERE id=? AND user_id=? AND COALESCE(replay_state,'')=?"
	if postgres {
		query = "UPDATE sessions SET replay_state=$1 WHERE id=$2 AND user_id=$3 AND COALESCE(replay_state,'')=$4"
	}
	for {
		before, err := ReadReplayState(ctx, database, postgres, sessionID, userID)
		if err != nil {
			return nil, err
		}
		state := make(map[string]json.RawMessage)
		if len(before) != 0 && (json.Unmarshal(before, &state) != nil || state == nil) {
			return nil, errors.New("replay is not configured")
		}
		if activeOnly && string(state["status"]) != `"replay"` {
			return nil, ErrReplayInactive
		}
		for name, value := range fields {
			encoded, err := json.Marshal(value)
			if err != nil {
				return nil, err
			}
			state[name] = encoded
		}
		after, err := json.Marshal(state)
		if err != nil {
			return nil, err
		}
		result, err := database.ExecContext(ctx, query, string(after), sessionID, userID, string(before))
		if err != nil {
			return nil, err
		}
		count, err := result.RowsAffected()
		if err != nil || count != 0 {
			return after, err
		}
	}
}

type ReplayState struct {
	SourceSessionID   string  `json:"source_session_id"`
	SourceBranchTip   string  `json:"source_branch_tip"`
	Status            string  `json:"status"`
	NextSourceEntryID *string `json:"next_source_entry_id"`
	Mode              string  `json:"mode"`
	Speed             int     `json:"speed"`
	HideFailedTools   bool    `json:"hide_failed_tools"`
	OnMismatch        string  `json:"on_mismatch"`
	ShowInputHint     bool    `json:"show_input_hint"`
	ShowNextButton    bool    `json:"show_next_button"`
	RecordWorkspace   bool    `json:"record_workspace_snapshots"`
	Imported          bool    `json:"imported"`
}

type ReplayChildMaterial struct {
	Name      string `json:"name"`
	BranchTip string `json:"branch_tip"`
}

const ReplayChildrenFile = "replay-children.json"

func ReplayChildID(parent, source string) string {
	digest := sha256.Sum256([]byte(parent + "\x00" + source))
	return fmt.Sprintf("replay-child-%x", digest[:16])
}

func ReadReplayChildMaterial(workspace, targetID string, state ReplayState) (map[string]ReplayChildMaterial, error) {
	file, err := OpenRegularNoFollow(ReplaySourceWorkspace(workspace, targetID, state),
		filepath.Join(state.SourceSessionID, ".blade", ReplayChildrenFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var material map[string]ReplayChildMaterial
	err = json.NewDecoder(io.LimitReader(file, 64<<10)).Decode(&material)
	return material, err
}

func ReplaySourceWorkspace(workspace, targetID string, state ReplayState) string {
	if state.Imported {
		return filepath.Join(workspace, targetID, ".blade", "replay-source")
	}
	return workspace
}

const ReplayFileMaxBytes = 16 << 20
const replayFilesDir = "replay-files"

func ValidReplayFilePath(name string) bool {
	if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\\x00") {
		return false
	}
	for _, segment := range strings.Split(name, "/") {
		if strings.HasPrefix(segment, ".") || segment == "node_modules" || segment == "__pycache__" {
			return false
		}
	}
	return true
}

func ReplaySnapshotName(entryID string, after bool) string {
	hash := sha256.Sum256([]byte(entryID))
	suffix := ".before.json"
	if after {
		suffix = ".after.json"
	}
	return path.Join(replayFilesDir, hex.EncodeToString(hash[:])+suffix)
}

func OpenReplayFiles(workspace, sessionID string) (*os.Root, error) {
	return openSessionHistoryRoot(workspace, sessionID)
}

func StoreReplayFile(root *os.Root, data []byte) (string, error) {
	digest := fmt.Sprintf("%x", sha256.Sum256(data))
	name := path.Join(replayFilesDir, "objects", digest)
	if err := root.MkdirAll(path.Dir(name), 0700); err != nil {
		return "", err
	}
	if _, err := root.Stat(name); err == nil {
		return digest, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	return digest, atomicImageWrite(root, name, data)
}

func ReplayFileBytes(root *os.Root, digest string) ([]byte, error) {
	if len(digest) != 64 {
		return nil, errors.New("invalid recorded file digest")
	}
	if _, err := hex.DecodeString(digest); err != nil {
		return nil, err
	}
	name := path.Join(replayFilesDir, "objects", digest)
	info, err := root.Stat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > ReplayFileMaxBytes {
		return nil, errors.New("invalid recorded file")
	}
	data, err := root.ReadFile(name)
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != digest {
		return nil, errors.New("recorded file checksum mismatch")
	}
	return data, nil
}

func StoreReplaySnapshot(root *os.Root, entryID string, after bool, files map[string]string) error {
	if err := root.MkdirAll(replayFilesDir, 0700); err != nil {
		return err
	}
	data, err := json.Marshal(files)
	if err != nil {
		return err
	}
	return atomicImageWrite(root, ReplaySnapshotName(entryID, after), data)
}

func LoadReplaySnapshot(root *os.Root, entryID string, after bool) (map[string]string, error) {
	data, err := root.ReadFile(ReplaySnapshotName(entryID, after))
	if err != nil {
		return nil, err
	}
	var files map[string]string
	if err := json.Unmarshal(data, &files); err != nil {
		return nil, err
	}
	for name := range files {
		if !ValidReplayFilePath(name) {
			return nil, errors.New("invalid recorded workspace path")
		}
	}
	return files, nil
}

type ReplaySlice struct {
	ID      string
	Input   json.RawMessage
	Entries []Entry
	Next    *string
}

func (turn ReplaySlice) InputHint() string {
	if len(replayNonText(turn.Input)) != 0 {
		return ""
	}
	return ExchangeInputText(turn.Input)
}

func (h History) ReplaySlice(cursor string) (ReplaySlice, bool) {
	entries := historyBranch(h.Entries, h.ActiveBranch)
	var result ReplaySlice
	for _, entry := range entries {
		if IsDetachedAnnotation(entry.Kind) || (entry.LoopName != "" && entry.LoopName != "root") {
			continue
		}
		input := replayUserInput(entry)
		if result.Input == nil {
			if input != nil && (cursor == "" || entry.ID == cursor) {
				result.ID = entry.ID
				result.Input = input
			}
			continue
		}
		if input != nil {
			result.Next = &entry.ID
			break
		}
		result.Entries = append(result.Entries, entry)
	}
	return result, result.Input != nil
}

func (h History) LatestReplayInputID() string {
	entries := historyBranch(h.Entries, h.ActiveBranch)
	for index := len(entries) - 1; index >= 0; index-- {
		entry := entries[index]
		if (entry.LoopName == "" || entry.LoopName == "root") && replayUserInput(entry) != nil {
			return entry.ID
		}
	}
	return ""
}

func (turn ReplaySlice) WithoutFailedTools() []Entry {
	failedByTurn := make(map[int]map[string]bool)
	hidden := make(map[int]bool)
	assistant := -1
	for index, entry := range turn.Entries {
		var message struct {
			Role   string
			CallID string `json:"tool_call_id"`
			Error  bool   `json:"_error"`
		}
		_ = json.Unmarshal(entry.Message, &message)
		switch message.Role {
		case "assistant":
			assistant = index
		case "tool":
			if assistant >= 0 && message.Error && message.CallID != "" {
				if failedByTurn[assistant] == nil {
					failedByTurn[assistant] = make(map[string]bool)
				}
				failedByTurn[assistant][message.CallID] = true
				hidden[index] = true
			}
		}
	}
	if len(hidden) == 0 {
		return turn.Entries
	}
	var result []Entry
	for index, entry := range turn.Entries {
		if hidden[index] {
			continue
		}
		failed := failedByTurn[index]
		if len(failed) == 0 {
			result = append(result, entry)
			continue
		}
		var message map[string]json.RawMessage
		_ = json.Unmarshal(entry.Message, &message)
		var calls []json.RawMessage
		_ = json.Unmarshal(message["tool_calls"], &calls)
		calls = slices.DeleteFunc(calls, func(raw json.RawMessage) bool {
			var call struct{ ID string }
			_ = json.Unmarshal(raw, &call)
			return failed[call.ID]
		})
		if len(calls) == 0 {
			delete(message, "tool_calls")
			if strings.TrimSpace(ExchangeInputText(message["content"])) == "" && len(replayNonText(message["content"])) == 0 {
				continue
			}
		} else {
			message["tool_calls"], _ = json.Marshal(calls)
		}
		entry.Message, _ = json.Marshal(message)
		result = append(result, entry)
	}
	return result
}

func replayUserInput(entry Entry) json.RawMessage {
	if entry.Kind != "" && entry.Kind != "message" {
		return nil
	}
	var source InputSource
	if json.Unmarshal(entry.Extra["input_source"], &source) == nil && (source.Kind == "subagent" || source.Kind == "bg_bash") {
		return nil
	}
	var message struct {
		Role    string
		Content json.RawMessage
	}
	if json.Unmarshal(entry.Message, &message) != nil || message.Role != "user" || IsInternalExchangeInput(message.Content) {
		return nil
	}
	return message.Content
}

func ReplayInputMatches(actual, recorded json.RawMessage) bool {
	if strings.TrimSpace(ExchangeInputText(actual)) != strings.TrimSpace(ExchangeInputText(recorded)) {
		return false
	}
	return slices.EqualFunc(replayNonText(actual), replayNonText(recorded), bytes.Equal)
}

func replayNonText(content json.RawMessage) [][]byte {
	var parts []map[string]any
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.UseNumber()
	if decoder.Decode(&parts) != nil {
		return nil
	}
	var result [][]byte
	for _, part := range parts {
		if part != nil && part["type"] != "text" {
			raw, _ := json.Marshal(part)
			result = append(result, raw)
		}
	}
	return result
}
