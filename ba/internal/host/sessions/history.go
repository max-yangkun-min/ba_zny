package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

var ErrPathOutsideRoot = errors.New("history path is outside root")
var ErrSymlink = errors.New("history path contains a symlink")
var ErrPathChanged = errors.New("history path changed while opening")
var ErrNotRegular = errors.New("history target is not a regular file")
var ErrNonFinite = errors.New("history contains non-finite JSON number")
var ErrLegacySessionLayout = errors.New("session uses a legacy layout")
var errHistoryNotCreated = errors.New("session history directory is not created")

// OpenRegularNoFollow opens a regular file beneath root without following
// symlinks or replacement directories.
func OpenRegularNoFollow(root, relative string) (*os.File, error) {
	return openHistoryNoFollow(root, relative)
}

const (
	fileRefPrefix = "__FILE__:"
	toolResultDir = "tool-results"
	subagentsDir  = "subagents"
)

// History is the read-only session history and its directly-owned child logs.
// Subagent histories intentionally do not contain another Subagents field:
// Python only enumerates children from the root ConversationLog.
type History struct {
	Entries   []Entry
	Subagents map[string][]Entry
	// ActiveBranch is the latest conversation tip after applying control
	// records. Detached annotations and session headers never advance it.
	ActiveBranch string
}

// IsDetachedAnnotation reports metadata that must never advance a conversation branch.
func IsDetachedAnnotation(kind string) bool {
	switch kind {
	case "history_write_result", "model_image_filter", "post_chat_followup", "turn_timing", "run_timing", "turn_error", "console_selection", "run_preparation":
		return true
	default:
		return false
	}
}

// ActiveBranchEntries returns the entries exposed by Python's
// JsonlHistoryStore.entries() followed by its detached annotations.  The
// on-disk root log is append-only and therefore contains abandoned sibling
// branches as well; callers serving the current conversation (notably public
// share links) must not expose those entries.  Detached annotations are kept
// separately by Python and are appended after the active chain, so preserve
// that ordering here too.
func (h History) ActiveBranchEntries() []Entry {
	entries := historyBranch(h.Entries, h.ActiveBranch)
	for _, entry := range h.Entries {
		if IsDetachedAnnotation(entry.Kind) {
			entries = append(entries, entry)
		}
	}
	return entries
}

// Entry is a session.jsonl object. Known fields are exposed for readers; all
// other fields are retained as JSON and survive a marshal round trip.
// HasStoredLogSeq distinguishes a durable cursor from the line-number cursor
// synthesized for a pre-runner record.
func (e Entry) HasStoredLogSeq() bool { return e.LogSeq != 0 && !e.syntheticLogSeq }

// SkippedLinesBefore is the number of empty or malformed complete lines
// between this entry and the preceding readable entry.
func (e Entry) SkippedLinesBefore() uint64 { return e.skippedLinesBefore }

type Entry struct {
	Kind               string                     `json:"kind,omitempty"`
	LogSeq             uint64                     `json:"log_seq,omitempty"`
	ID                 string                     `json:"id,omitempty"`
	Timestamp          string                     `json:"timestamp,omitempty"`
	ParentID           string                     `json:"parent_id,omitempty"`
	LoopName           string                     `json:"loop_name,omitempty"`
	TargetID           string                     `json:"target_id,omitempty"`
	Model              string                     `json:"model,omitempty"`
	Intent             string                     `json:"intent,omitempty"`
	ActivateBranch     *bool                      `json:"activate_branch,omitempty"`
	EnableThinking     *bool                      `json:"enable_thinking,omitempty"`
	Message            json.RawMessage            `json:"message,omitempty"`
	EntryIDs           []string                   `json:"entry_ids,omitempty"`
	Extra              map[string]json.RawMessage `json:"-"`
	syntheticLogSeq    bool
	skippedLinesBefore uint64
	physicalLine       uint64
	rawKnown           map[string]json.RawMessage
}

// Missing log_seq is allowed for imported history; an explicit value must
// satisfy the same contract in full readers and strict request evidence.
func validateStoredLogSeq(raw json.RawMessage) error {
	if len(raw) == 0 {
		return nil
	}
	var sequence uint64
	if err := json.Unmarshal(raw, &sequence); err != nil || sequence == 0 {
		return errors.New("history log_seq must be a positive integer")
	}
	return nil
}

func (e *Entry) UnmarshalJSON(data []byte) error {
	// RawMessage.UnmarshalJSON already owns each field's bytes. Reuse those
	// buffers when moving fields into the entry; only Message needs a second
	// copy to keep its original spelling independent from caller mutations.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	if fields == nil {
		return errors.New("history entry must be a JSON object")
	}
	return e.unmarshalFields(fields)
}

func (e *Entry) unmarshalFields(fields map[string]json.RawMessage) error {
	if err := validateStoredLogSeq(fields["log_seq"]); err != nil {
		return err
	}
	*e = Entry{Extra: make(map[string]json.RawMessage), rawKnown: make(map[string]json.RawMessage)}
	known := func(name string, dst any) error {
		raw, ok := fields[name]
		if !ok {
			return nil
		}
		if name == "message" {
			e.Message = raw
			e.rawKnown[name] = bytes.Clone(raw)
			delete(fields, name)
			return nil
		}
		tmp := reflect.New(reflect.TypeOf(dst).Elem()).Interface()
		if err := json.Unmarshal(raw, tmp); err != nil {
			if name == "entry_ids" {
				var values []any
				if decodeMixedArray(raw, &values) == nil {
					for _, value := range values {
						if s, ok := value.(string); ok {
							e.EntryIDs = append(e.EntryIDs, s)
						}
					}
					e.Extra[name] = raw
					delete(fields, name)
					return nil
				}
			}
			e.Extra[name] = raw
			delete(fields, name)
			return nil
		}
		if name == "entry_ids" && !valueMatchesRaw(reflect.ValueOf(tmp).Elem().Interface(), raw) {
			var values []any
			if decodeMixedArray(raw, &values) == nil {
				for _, value := range values {
					if s, ok := value.(string); ok {
						e.EntryIDs = append(e.EntryIDs, s)
					}
				}
			}
			e.Extra[name] = raw
			delete(fields, name)
			return nil
		}
		reflect.ValueOf(dst).Elem().Set(reflect.ValueOf(tmp).Elem())
		e.rawKnown[name] = raw
		delete(fields, name)
		return nil
	}
	for name, dst := range map[string]any{"kind": &e.Kind, "log_seq": &e.LogSeq, "id": &e.ID, "timestamp": &e.Timestamp, "parent_id": &e.ParentID, "loop_name": &e.LoopName, "target_id": &e.TargetID, "model": &e.Model, "intent": &e.Intent, "activate_branch": &e.ActivateBranch, "enable_thinking": &e.EnableThinking, "message": &e.Message, "entry_ids": &e.EntryIDs} {
		if err := known(name, dst); err != nil {
			return err
		}
	}
	for key, raw := range fields {
		e.Extra[key] = raw
	}
	return nil
}

func decodeMixedArray(raw []byte, out *[]any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	return decoder.Decode(out)
}

func (e Entry) MarshalJSON() ([]byte, error) {
	if identifierRawPending(e) {
		return nil, ErrNonFinite
	}
	fields := make(map[string]json.RawMessage, len(e.Extra)+12)
	if e.Extra != nil {
		for k, v := range e.Extra {
			fields[k] = v
		}
	}
	put := func(k string, v any, present bool) error {
		if !present {
			return nil
		}
		b, err := json.Marshal(v)
		if err == nil {
			fields[k] = b
		}
		return err
	}
	putKnown := func(k string, v any, present bool, zero bool) error {
		if k == "entry_ids" && e.Extra != nil {
			if raw, ok := e.Extra[k]; ok {
				if reflect.DeepEqual(e.EntryIDs, extractStringIDs(raw)) {
					return nil
				}
				delete(fields, k)
			}
		}
		if raw, ok := e.rawKnown[k]; ok && (rawValueMatches(v, raw) || (zero && k != "message" && (bytes.Equal(bytes.TrimSpace(raw), []byte("null")) || bytes.Equal(bytes.TrimSpace(raw), []byte(`""`))))) {
			fields[k] = raw
			return nil
		}
		return put(k, v, present)
	}
	for _, item := range []struct {
		k string
		v any
		p bool
		z bool
	}{
		{"kind", e.Kind, e.Kind != "", e.Kind == ""}, {"log_seq", e.LogSeq, e.LogSeq != 0 && !e.syntheticLogSeq, e.LogSeq == 0 || e.syntheticLogSeq}, {"id", e.ID, e.ID != "", e.ID == ""}, {"timestamp", e.Timestamp, e.Timestamp != "", e.Timestamp == ""}, {"parent_id", e.ParentID, e.ParentID != "", e.ParentID == ""}, {"loop_name", e.LoopName, e.LoopName != "", e.LoopName == ""}, {"target_id", e.TargetID, e.TargetID != "", e.TargetID == ""}, {"model", e.Model, e.Model != "", e.Model == ""}, {"intent", e.Intent, e.Intent != "", e.Intent == ""}, {"activate_branch", e.ActivateBranch, e.ActivateBranch != nil, e.ActivateBranch == nil}, {"enable_thinking", e.EnableThinking, e.EnableThinking != nil, e.EnableThinking == nil}, {"message", e.Message, e.Message != nil, e.Message == nil}, {"entry_ids", e.EntryIDs, e.EntryIDs != nil, e.EntryIDs == nil},
	} {
		if err := putKnown(item.k, item.v, item.p, item.z); err != nil {
			return nil, err
		}
	}
	keys := make([]string, 0, len(fields))
	for key := range fields {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var out bytes.Buffer
	out.WriteByte('{')
	for i, key := range keys {
		if i > 0 {
			out.WriteByte(',')
		}
		encodedKey, _ := json.Marshal(key)
		out.Write(encodedKey)
		out.WriteByte(':')
		out.Write(normalizeNonFinite(fields[key]))
	}
	out.WriteByte('}')
	return out.Bytes(), nil
}

func identifierRawPending(e Entry) bool {
	for _, key := range typedStringFields() {
		if raw, ok := e.rawKnown[key]; ok && bareNonFinite(raw) && identifierValue(e, key) == "" {
			return true
		}
		if raw, ok := e.Extra[key]; ok && bareNonFinite(raw) && identifierValue(e, key) == "" {
			return true
		}
	}
	if raw, ok := e.Extra["entry_ids"]; ok && hasDirectNonFiniteArrayElement(raw) && reflect.DeepEqual(e.EntryIDs, extractStringIDs(raw)) {
		return true
	}
	return false
}

func hasDirectNonFiniteArrayElement(raw []byte) bool {
	trim := bytes.TrimSpace(raw)
	if len(trim) < 2 || trim[0] != '[' {
		return false
	}
	depth, i := 0, 0
	inString, escaped := false, false
	for i < len(trim) {
		c := trim[i]
		if inString {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
			i++
			continue
		}
		if c == '"' {
			inString = true
			i++
			continue
		}
		if c == '[' || c == '{' {
			depth++
		} else if c == ']' || c == '}' {
			depth--
		}
		if depth == 1 {
			for _, tok := range []string{"NaN", "Infinity", "-Infinity"} {
				if bytes.HasPrefix(trim[i:], []byte(tok)) {
					before := i == 0 || bytes.Contains([]byte{'[', ',', ' ', '\t', '\r', '\n'}, []byte{trim[i-1]})
					end := i + len(tok)
					after := end >= len(trim) || bytes.Contains([]byte{',', ']', ' ', '\t', '\r', '\n'}, []byte{trim[end]})
					if before && after {
						return true
					}
				}
			}
		}
		i++
	}
	return false
}

func bareNonFinite(raw []byte) bool {
	switch strings.TrimSpace(string(raw)) {
	case "NaN", "Infinity", "-Infinity":
		return true
	}
	return false
}

func typedStringFields() []string {
	return []string{"kind", "id", "timestamp", "parent_id", "loop_name", "target_id", "model", "intent"}
}

func identifierValue(e Entry, key string) string {
	switch key {
	case "id":
		return e.ID
	case "parent_id":
		return e.ParentID
	case "target_id":
		return e.TargetID
	case "kind":
		return e.Kind
	case "timestamp":
		return e.Timestamp
	case "loop_name":
		return e.LoopName
	case "model":
		return e.Model
	case "intent":
		return e.Intent
	}
	return ""
}

func rawValueMatches(value any, raw json.RawMessage) bool {
	// Known scalar fields need no generic JSON tree roundtrip. Keep numeric
	// spelling equality (1 differs from 1e0), matching json.Number below.
	switch current := value.(type) {
	case string:
		var decoded string
		return json.Unmarshal(raw, &decoded) == nil && decoded == current && !bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
	case uint64:
		return bytes.Equal(bytes.TrimSpace(raw), strconv.AppendUint(nil, current, 10))
	}
	if current, ok := value.(json.RawMessage); ok {
		return bytes.Equal(bytes.TrimSpace(current), bytes.TrimSpace(raw))
	}
	if containsNonFinite(raw) {
		return valueMatchesRaw(value, normalizeNonFinite(raw))
	}
	return valueMatchesRaw(value, raw)
}

func valueMatchesRaw(value any, raw json.RawMessage) bool {
	encoded, err := json.Marshal(value)
	if err != nil {
		return false
	}
	decode := func(data []byte) (any, error) {
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		var value any
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		return value, nil
	}
	a, errA := decode(encoded)
	b, errB := decode(raw)
	return errA == nil && errB == nil && reflect.DeepEqual(a, b)
}

// Read reads JSONL entries. Empty lines and malformed JSON lines are skipped,
// matching Python's JsonlHistoryStore; invalid UTF-8 and non-object JSON are errors.
func Read(path string) ([]Entry, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return ReadFrom(f)
}

// ReadHistory reads session.jsonl below historyRoot and directly-associated
// subagent logs below subagents/agent-<id>.jsonl. Externalized message content
// is materialized from tool-results when the referenced file is present.
// Missing results remain the original __FILE__ placeholder, matching Python.
func ReadHistory(historyRoot string) (History, error) {
	return readHistoryWithOpeners(
		func(relative string) (*os.File, error) {
			return openHistoryNoFollow(historyRoot, relative)
		},
		func() ([]string, error) {
			dir, err := openHistoryDirectory(historyRoot, subagentsDir)
			if err != nil {
				return nil, err
			}
			defer dir.Close()
			return dir.Readdirnames(-1)
		},
	)
}

// ReadHistoryAt reads a modern session below workspace without resolving a
// user-controlled session path through the process working directory. Unix
// implementations walk each component with openat(O_NOFOLLOW); Windows uses
// the platform's handle/path checks. A missing session is os.ErrNotExist,
// while a present session missing either the workspace or .blade directory is
// ErrLegacySessionLayout (the HTTP layer maps that to 410).
func ReadHistoryAt(workspace, sessionID string) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	return readHistoryAtWithOptions(workspace, sessionID, true, nil)
}

// ReadHistoryWithRootAt reuses materialized root entries from the same session's
// incremental read. Child logs still use the normal safe open and materialization.
func ReadHistoryWithRootAt(workspace, sessionID string, entries []Entry) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	return readHistoryAtWithOptions(workspace, sessionID, true, &entries)
}

// ReadRootHistoryAt reads and materializes only the root session log below a
// workspace.  REST endpoints that return root entries (messages/history) must
// not fail because an unrelated subagent log is corrupt or inaccessible; the
// projection and command paths use ReadHistoryAt when child logs are needed.
// It performs the same descriptor/junction-safe layout walk as ReadHistoryAt.
func ReadRootHistoryAt(workspace, sessionID string) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	return readHistoryAtWithOptions(workspace, sessionID, false, nil)
}

func readRootEntriesAfterWithOptions(open historyOpenFunc, offset int64, line uint64, identity string, materialize bool) ([]Entry, int64, uint64, string, error) {
	f, err := open("session.jsonl")
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, 0, "", nil
	}
	if err != nil {
		return nil, 0, 0, "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, 0, "", err
	}
	fileIdentity, err := historyFileIdentity(f, info)
	if err != nil {
		return nil, 0, 0, "", err
	}
	reset := identity != "" && (identity != fileIdentity || offset > info.Size())
	if reset {
		offset, line = 0, 0
	}
	if offset == info.Size() {
		return nil, offset, line, fileIdentity, nil
	}
	if _, err = f.Seek(offset, io.SeekStart); err != nil {
		return nil, 0, 0, "", err
	}
	data, err := readSized(f, max(0, info.Size()-offset))
	if err != nil {
		return nil, 0, 0, "", err
	}
	end := bytes.LastIndexByte(data, '\n') + 1
	if end == 0 {
		return nil, offset, line, fileIdentity, nil
	}
	entries, err := decodeHistoryBytes(data[:end], false)
	if err != nil {
		return nil, 0, 0, "", err
	}
	if len(entries) == 0 {
		return nil, offset, line, fileIdentity, nil
	}
	lastLine := entries[len(entries)-1].physicalLine
	lastEnd := 0
	for i := uint64(0); i < lastLine; i++ {
		lastEnd += bytes.IndexByte(data[lastEnd:], '\n') + 1
	}
	for i := range entries {
		if entries[i].syntheticLogSeq {
			entries[i].LogSeq += line
		}
	}
	if materialize {
		if err := materializeExternalEntriesWithOpener(open, entries); err != nil {
			return nil, 0, 0, "", err
		}
	}
	return entries, offset + int64(lastEnd), line + lastLine, fileIdentity, nil
}

func validateHistorySessionID(sessionID string) error {
	if sessionID == "" || sessionID == "." || sessionID == ".." ||
		filepath.Base(sessionID) != sessionID || strings.ContainsAny(sessionID, `/\\`) {
		return ErrPathOutsideRoot
	}
	for _, r := range sessionID {
		if r < 0x20 || r == 0x7f {
			return ErrPathOutsideRoot
		}
	}
	return nil
}

type historyOpenFunc func(string) (*os.File, error)
type historyListFunc func() ([]string, error)

func subagentLogID(name string) string {
	name, ok := strings.CutPrefix(name, "agent-")
	if !ok {
		return ""
	}
	id, ok := strings.CutSuffix(name, ".jsonl")
	if !ok {
		return ""
	}
	return id
}

func readHistoryWithOpeners(open historyOpenFunc, listSubagents historyListFunc) (History, error) {
	return readHistoryWithOpenersWithOptions(open, listSubagents, true, nil)
}

func readHistoryWithOpenersWithOptions(open historyOpenFunc, listSubagents historyListFunc, includeSubagents bool, rootEntries *[]Entry, userOnly ...bool) (History, error) {
	var entries []Entry
	if rootEntries != nil {
		entries = *rootEntries
	} else {
		file, err := open("session.jsonl")
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return History{Subagents: map[string][]Entry{}}, nil
			}
			return History{}, err
		}
		var readErr error
		entries, readErr = readFrom(file, true)
		closeErr := file.Close()
		if readErr != nil {
			return History{}, readErr
		}
		if closeErr != nil {
			return History{}, closeErr
		}
		if err := materializeExternalEntriesWithOpener(open, entries, userOnly...); err != nil {
			return History{}, err
		}
	}
	history := HistoryFromEntries(entries)
	if !includeSubagents {
		return history, nil
	}
	names, err := listSubagents()
	if errors.Is(err, os.ErrNotExist) {
		return history, nil
	}
	if err != nil {
		return History{}, err
	}
	sort.Strings(names)
	for _, name := range names {
		id := subagentLogID(name)
		if id == "" {
			continue
		}
		childFile, err := open(filepath.Join(subagentsDir, name))
		if err != nil {
			return History{}, err
		}
		child, readErr := ReadFrom(childFile)
		closeErr := childFile.Close()
		if readErr != nil {
			return History{}, readErr
		}
		if closeErr != nil {
			return History{}, closeErr
		}
		if err := materializeExternalEntriesWithOpener(open, child, userOnly...); err != nil {
			return History{}, err
		}
		history.Subagents[id] = child
	}
	return history, nil
}

// ReadRootHistory reads and materializes only the root session log. Checkpoint
// listing does not depend on subagent logs and must not fail because an
// unrelated child history is large or unreadable.
func ReadRootHistory(historyRoot string) (History, error) {
	return readHistoryWithOpenersWithOptions(
		func(relative string) (*os.File, error) {
			return openHistoryNoFollow(historyRoot, relative)
		},
		func() ([]string, error) { return nil, os.ErrNotExist },
		false, nil,
	)
}

func materializeExternalEntriesWithOpener(open historyOpenFunc, entries []Entry, userOnly ...bool) error {
	return materializeExternalEntriesWithContext(context.Background(), open, entries, userOnly...)
}

func materializeExternalEntriesWithContext(ctx context.Context, open historyOpenFunc, entries []Entry, userOnly ...bool) error {
	for i := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !externalizedKind(entries[i].Kind) || len(entries[i].Message) == 0 {
			continue
		}
		if len(userOnly) > 0 && userOnly[0] {
			var message struct {
				Role string `json:"role"`
			}
			if json.Unmarshal(entries[i].Message, &message) != nil || message.Role != "user" {
				continue
			}
		}
		var content string
		contentStart, contentEnd, ok := objectFieldRange(entries[i].Message, "content")
		if !ok || contentEnd-contentStart < len(fileRefPrefix)+2 {
			continue
		}
		raw := entries[i].Message[contentStart:contentEnd]
		if !bytes.HasPrefix(raw, []byte("\""+fileRefPrefix)) && !bytes.ContainsRune(raw[:len(fileRefPrefix)+1], '\\') {
			continue
		}
		if json.Unmarshal(raw, &content) != nil || !strings.HasPrefix(content, fileRefPrefix) {
			continue
		}
		name := strings.TrimPrefix(content, fileRefPrefix)
		if name == "" || strings.ContainsAny(name, `/\\`) || filepath.Base(name) != name {
			if len(userOnly) > 0 && userOnly[0] {
				replaceEntryMessageContent(&entries[i], contentStart, contentEnd, []byte(`""`))
			}
			continue
		}
		f, err := open(filepath.Join(toolResultDir, name))
		if errors.Is(err, os.ErrNotExist) {
			if len(userOnly) > 0 && userOnly[0] {
				replaceEntryMessageContent(&entries[i], contentStart, contentEnd, []byte(`""`))
			}
			continue
		}
		if err != nil {
			return err
		}
		data, readErr := io.ReadAll(historyContextReader{ctx, f})
		closeErr := f.Close()
		if readErr != nil {
			return readErr
		}
		if closeErr != nil {
			return closeErr
		}
		if !utf8.Valid(data) {
			return errors.New("tool result is not valid UTF-8")
		}
		text := strings.ReplaceAll(string(data), "\r\n", "\n")
		text = strings.ReplaceAll(text, "\r", "\n")
		b, err := json.Marshal(text)
		if err != nil {
			return err
		}
		replaceEntryMessageContent(&entries[i], contentStart, contentEnd, b)
	}
	return nil
}

func replaceEntryMessageContent(entry *Entry, contentStart, contentEnd int, b []byte) {
	updated := make([]byte, 0, len(entry.Message)-contentEnd+contentStart+len(b))
	updated = append(updated, entry.Message[:contentStart]...)
	updated = append(updated, b...)
	updated = append(updated, entry.Message[contentEnd:]...)
	entry.Message = updated
	if entry.rawKnown == nil {
		entry.rawKnown = make(map[string]json.RawMessage)
	}
	entry.rawKnown["message"] = append(json.RawMessage(nil), updated...)
}

func externalizedKind(kind string) bool {
	switch kind {
	case "message", "context", "planning_summary", "compaction":
		return true
	default:
		return false
	}
}

// ReadSafe validates and opens a relative path as one operation. The opened
// descriptor is checked against the pre-open inode, so a concurrent rename to
// a symlink cannot silently redirect the read outside root.
func ReadSafe(root, relative string) ([]Entry, error) {
	f, err := openHistoryNoFollow(root, relative)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return ReadFrom(f)
}

func ReadFrom(r io.Reader) ([]Entry, error) {
	return readFrom(r, false)
}

func trimValidHistoryBytes(b []byte, liveRoot bool) ([]byte, error) {
	if !utf8.Valid(b) {
		// A killed append can leave half a multibyte character after the last
		// complete line. Let live readers reach the durable prefix; the writer
		// repairs that suffix under its file lock. Committed corruption is fatal.
		cut := bytes.LastIndexByte(b, '\n') + 1
		if !liveRoot || cut == len(b) || !utf8.Valid(b[:cut]) {
			return nil, errors.New("session history is not valid UTF-8")
		}
		b = b[:cut]
	}
	return b, nil
}

func decodeHistoryLine(rawLine []byte, line int) (Entry, bool, error) {
	lineBytes := bytes.TrimSpace(rawLine)
	if len(lineBytes) == 0 {
		return Entry{}, false, nil
	}
	var entry Entry
	if err := entry.UnmarshalJSON(lineBytes); err != nil {
		text := string(lineBytes)
		if normalized := normalizeNonFinite(lineBytes); string(normalized) != text {
			if entry.UnmarshalJSON(normalized) != nil {
				if isTopLevelNonFinite(text) {
					return Entry{}, false, fmt.Errorf("history line %d: %w", line+1, ErrNonFinite)
				}
				if len(bytes.TrimSpace(normalized)) > 0 && bytes.TrimSpace(normalized)[0] == '[' {
					return Entry{}, false, fmt.Errorf("history line %d: history entry must be a JSON object", line+1)
				}
				return Entry{}, false, nil
			}
			for key, raw := range objectFieldsRaw(lineBytes) {
				if containsNonFinite(raw) {
					if key == "message" {
						entry.Message = append(json.RawMessage(nil), raw...)
					}
					if isTypedStringField(key) {
						clearTypedStringField(&entry, key)
						delete(entry.rawKnown, key)
						if entry.Extra == nil {
							entry.Extra = make(map[string]json.RawMessage)
						}
						entry.Extra[key] = append(json.RawMessage(nil), raw...)
						continue
					}
					if entry.rawKnown == nil {
						entry.rawKnown = make(map[string]json.RawMessage)
					}
					if key == "entry_ids" {
						delete(entry.rawKnown, key)
						entry.EntryIDs = extractStringIDs(raw)
						if entry.Extra == nil {
							entry.Extra = make(map[string]json.RawMessage)
						}
						entry.Extra[key] = append(json.RawMessage(nil), raw...)
					} else if _, known := entry.rawKnown[key]; known {
						entry.rawKnown[key] = append(json.RawMessage(nil), raw...)
					} else {
						if entry.Extra == nil {
							entry.Extra = make(map[string]json.RawMessage)
						}
						entry.Extra[key] = append(json.RawMessage(nil), raw...)
					}
				}
			}
			return entry, true, nil
		}
		var syntaxErr *json.SyntaxError
		if errors.As(err, &syntaxErr) {
			return Entry{}, false, nil
		}
		return Entry{}, false, fmt.Errorf("history line %d: %w", line+1, err)
	}
	return entry, true, nil
}

func readFrom(r io.Reader, liveRoot bool) ([]Entry, error) {
	var data []byte
	var err error
	if file, ok := r.(*os.File); ok {
		data, err = readAll(file)
	} else {
		data, err = io.ReadAll(r)
	}
	if err != nil {
		return nil, err
	}
	return decodeHistoryBytes(data, liveRoot)
}

func decodeHistoryBytes(b []byte, liveRoot bool) ([]Entry, error) {
	b, err := trimValidHistoryBytes(b, liveRoot)
	if err != nil {
		return nil, err
	}
	entries := make([]Entry, 0)
	var skipped uint64
	lines := bytes.Split(b, []byte{'\n'})
	for line, rawLine := range lines {
		if line == len(lines)-1 && len(rawLine) == 0 {
			break
		}
		entry, ok, err := decodeHistoryLine(rawLine, line)
		if err != nil {
			return nil, err
		}
		if !ok {
			skipped++
			continue
		}
		if entry.LogSeq == 0 {
			entry.LogSeq = uint64(line + 1)
			entry.syntheticLogSeq = true
		}
		entry.skippedLinesBefore = skipped
		entry.physicalLine = uint64(line + 1)
		skipped = 0
		entries = append(entries, entry)
	}
	return entries, nil
}

func extractStringIDs(raw []byte) []string {
	if len(bytes.TrimSpace(raw)) == 0 || bytes.TrimSpace(raw)[0] != '[' {
		return nil
	}
	ids := make([]string, 0)
	inString, escaped := false, false
	depth := 0
	stringDepth := 0
	var token bytes.Buffer
	for _, c := range raw {
		if inString {
			token.WriteByte(c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				var s string
				if stringDepth == 1 && json.Unmarshal(token.Bytes(), &s) == nil {
					ids = append(ids, s)
				}
				token.Reset()
				inString = false
			}
		} else if c == '"' {
			inString = true
			stringDepth = depth
			token.WriteByte(c)
		} else if c == '[' || c == '{' {
			depth++
		} else if (c == ']' || c == '}') && depth > 0 {
			depth--
		}
	}
	if len(ids) == 0 {
		return nil
	}
	return ids
}

func isTopLevelNonFinite(text string) bool {
	switch strings.TrimSpace(text) {
	case "NaN", "Infinity", "-Infinity":
		return true
	}
	return false
}

func isTypedStringField(key string) bool {
	switch key {
	case "kind", "id", "timestamp", "parent_id", "loop_name", "target_id", "model", "intent":
		return true
	default:
		return false
	}
}

func clearTypedStringField(entry *Entry, key string) {
	switch key {
	case "kind":
		entry.Kind = ""
	case "id":
		entry.ID = ""
	case "timestamp":
		entry.Timestamp = ""
	case "parent_id":
		entry.ParentID = ""
	case "loop_name":
		entry.LoopName = ""
	case "target_id":
		entry.TargetID = ""
	case "model":
		entry.Model = ""
	case "intent":
		entry.Intent = ""
	}
}

func containsNonFinite(data []byte) bool {
	return string(normalizeNonFinite(data)) != string(data)
}

func objectFieldsRaw(data []byte) map[string]json.RawMessage {
	fields, _ := objectFieldViews(data)
	for key, raw := range fields {
		fields[key] = bytes.Clone(raw)
	}
	return fields
}

// objectFieldViews borrows field bytes until the input buffer is reused.
func objectFieldViews(data []byte) (map[string]json.RawMessage, bool) {
	result := make(map[string]json.RawMessage)
	duplicate := false
	i := 0
	if i >= len(data) || data[i] != '{' {
		return result, duplicate
	}
	i++
	for i < len(data) {
		for i < len(data) && (data[i] == ' ' || data[i] == '\t' || data[i] == '\r' || data[i] == '\n' || data[i] == ',') {
			i++
		}
		if i >= len(data) || data[i] == '}' {
			break
		}
		if data[i] != '"' {
			return result, duplicate
		}
		start := i
		i++
		for i < len(data) {
			if data[i] == '\\' {
				i += 2
				continue
			}
			if data[i] == '"' {
				i++
				break
			}
			i++
		}
		var key string
		if i > len(data) || json.Unmarshal(data[start:i], &key) != nil {
			return result, duplicate
		}
		for i < len(data) && (data[i] == ' ' || data[i] == '\t' || data[i] == '\r' || data[i] == '\n') {
			i++
		}
		if i >= len(data) || data[i] != ':' {
			return result, duplicate
		}
		i++
		for i < len(data) && (data[i] == ' ' || data[i] == '\t' || data[i] == '\r' || data[i] == '\n') {
			i++
		}
		valueStart := i
		depth := 0
		for i < len(data) {
			c := data[i]
			if c == '"' {
				// Large message values are usually strings. Skip each run
				// between quotes without walking ordinary content byte by byte.
				i++
				for i < len(data) {
					quote := bytes.IndexByte(data[i:], '"')
					if quote < 0 {
						i = len(data)
						break
					}
					end := i + quote
					backslashes := 0
					for j := end - 1; j >= i && data[j] == '\\'; j-- {
						backslashes++
					}
					i = end + 1
					if backslashes%2 == 0 {
						break
					}
				}
				continue
			}
			switch c {
			case '{', '[':
				depth++
			case '}', ']':
				if depth == 0 {
					goto valueDone
				}
				depth--
			case ',':
				if depth == 0 {
					goto valueDone
				}
			}
			i++
		}
	valueDone:
		valueEnd := i
		for valueEnd > valueStart && (data[valueEnd-1] == ' ' || data[valueEnd-1] == '\t' || data[valueEnd-1] == '\r' || data[valueEnd-1] == '\n') {
			valueEnd--
		}
		if _, found := result[key]; found {
			duplicate = true
		}
		result[key] = data[valueStart:valueEnd]
	}
	return result, duplicate
}

func hasFieldAlias(fields map[string]json.RawMessage, names ...string) bool {
	for key := range fields {
		for _, name := range names {
			if key != name && strings.EqualFold(key, name) {
				return true
			}
		}
	}
	return false
}

func objectFieldRange(data []byte, wanted string) (int, int, bool) {
	i := 0
	lastStart, lastEnd := 0, 0
	lastOK := false
	for i < len(data) && bytes.Contains([]byte{' ', '\t', '\r', '\n'}, []byte{data[i]}) {
		i++
	}
	if i >= len(data) || data[i] != '{' {
		return 0, 0, false
	}
	i++
	for i < len(data) {
		for i < len(data) && bytes.Contains([]byte{' ', '\t', '\r', '\n', ','}, []byte{data[i]}) {
			i++
		}
		if i >= len(data) || data[i] == '}' || data[i] != '"' {
			return 0, 0, false
		}
		keyStart := i
		i++
		for i < len(data) {
			if data[i] == '\\' {
				i += 2
				continue
			}
			if data[i] == '"' {
				i++
				break
			}
			i++
		}
		var key string
		if json.Unmarshal(data[keyStart:i], &key) != nil {
			return 0, 0, false
		}
		for i < len(data) && bytes.Contains([]byte{' ', '\t', '\r', '\n'}, []byte{data[i]}) {
			i++
		}
		if i >= len(data) || data[i] != ':' {
			return 0, 0, false
		}
		i++
		for i < len(data) && bytes.Contains([]byte{' ', '\t', '\r', '\n'}, []byte{data[i]}) {
			i++
		}
		start := i
		depth, inString, escaped := 0, false, false
		for i < len(data) {
			c := data[i]
			if inString {
				if escaped {
					escaped = false
				} else if c == '\\' {
					escaped = true
				} else if c == '"' {
					inString = false
				}
				i++
				continue
			}
			switch c {
			case '"':
				inString = true
			case '{', '[':
				depth++
			case '}', ']':
				if depth == 0 {
					if key == wanted {
						lastStart, lastEnd, lastOK = start, i, true
					}
					return lastStart, lastEnd, lastOK
				}
				depth--
			case ',':
				if depth == 0 {
					if key == wanted {
						end := i
						for end > start && bytes.Contains([]byte{' ', '\t', '\r', '\n'}, []byte{data[end-1]}) {
							end--
						}
						lastStart, lastEnd, lastOK = start, end, true
					}
					i++
					goto nextField
				}
			}
			i++
		}
		return lastStart, lastEnd, lastOK
	nextField:
	}
	return 0, 0, false
}

func normalizeNonFinite(data []byte) []byte {
	if !bytes.Contains(data, []byte("NaN")) && !bytes.Contains(data, []byte("Infinity")) {
		return data
	}
	var out bytes.Buffer
	inString, escaped := false, false
	for i := 0; i < len(data); {
		if inString {
			out.WriteByte(data[i])
			if escaped {
				escaped = false
			} else if data[i] == '\\' {
				escaped = true
			} else if data[i] == '"' {
				inString = false
			}
			i++
			continue
		}
		if data[i] == '"' {
			inString = true
			out.WriteByte(data[i])
			i++
			continue
		}
		matched := ""
		for _, token := range []string{"-Infinity", "Infinity", "NaN"} {
			if bytes.HasPrefix(data[i:], []byte(token)) {
				if i > 0 && !bytes.Contains([]byte{'{', '[', ',', ':'}, []byte{data[i-1]}) && !bytes.Contains([]byte{' ', '\t', '\r', '\n'}, []byte{data[i-1]}) {
					continue
				}
				// A token followed by ':' is an object key, not a value. Python
				// rejects that form, so do not make it valid accidentally. Also
				// require a JSON value delimiter after the token.
				next := i + len(token)
				for next < len(data) && (data[next] == ' ' || data[next] == '\t' || data[next] == '\r' || data[next] == '\n') {
					next++
				}
				if next < len(data) && data[next] == ':' {
					continue
				}
				if next >= len(data) || bytes.Contains([]byte{',', '}', ']', ' ', '\t', '\r', '\n'}, []byte{data[next]}) {
					matched = token
				}
				break
			}
		}
		if matched != "" {
			out.WriteByte('"')
			out.WriteString(matched)
			out.WriteByte('"')
			i += len(matched)
			continue
		}
		out.WriteByte(data[i])
		i++
	}
	return out.Bytes()
}

func HistoryStatSignature(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "missing", nil
		}
		return "", fmt.Errorf("stat history: %w", err)
	}
	return fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixNano()), nil
}

// SafePath joins a root and a relative history path, rejecting traversal and
// symlinks in every existing path component.
func SafePath(root, relative string) (string, error) {
	if filepath.IsAbs(relative) {
		return "", ErrPathOutsideRoot
	}
	clean := filepath.Clean(relative)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", ErrPathOutsideRoot
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	rootAbs = filepath.Clean(rootAbs)
	candidate := filepath.Join(rootAbs, clean)
	rel, err := filepath.Rel(rootAbs, candidate)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", ErrPathOutsideRoot
	}
	current := rootAbs
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				break
			}
			return "", statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", ErrSymlink
		}
	}
	return candidate, nil
}

// HistoryFromEntries builds a root History and its active branch from already
// read entries, using the same branch rules as the history reader.
func HistoryFromEntries(entries []Entry) History {
	history := History{Entries: entries, Subagents: make(map[string][]Entry)}
	for _, entry := range entries {
		history.ActiveBranch = historyBranchTip(history.ActiveBranch, entry.Kind, entry.ID, entry.TargetID, entry.ActivateBranch != nil && !*entry.ActivateBranch)
	}
	return history
}

func historyBranchTip(tip, kind, id, target string, inactive bool) string {
	if IsDetachedAnnotation(kind) {
		return tip
	}
	switch kind {
	case "session_header", "run_start", "step_start", "step_end", "loop_started", "loop_ended", "run_end", "truncate":
	case "rewind_marker":
		return target
	default:
		if id != "" && !inactive {
			return id
		}
	}
	return tip
}

// ReadTurnIndexHistoryAt materializes only user speech; tool results and long
// assistant answers cannot enter the navigation index and need no disk IO.
func ReadTurnIndexHistoryAt(workspace, sessionID string) (History, error) {
	if err := validateHistorySessionID(sessionID); err != nil {
		return History{}, err
	}
	return readHistoryAtWithOptions(workspace, sessionID, true, nil, true)
}
