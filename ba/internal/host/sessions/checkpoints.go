package sessions

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// CheckpointGranularity matches the Python history API.
type CheckpointGranularity string

const (
	CheckpointUserMessage CheckpointGranularity = "user_message"
	CheckpointToolCall    CheckpointGranularity = "tool_call"
	CheckpointAny         CheckpointGranularity = "any"
)

type Checkpoint struct {
	ID             string  `json:"id"`
	ParentID       *string `json:"parent_id"`
	Timestamp      string  `json:"timestamp"`
	ContentPreview string  `json:"content_preview"`
	Content        string  `json:"content"`
}

type CheckpointList struct {
	Nodes  []Checkpoint `json:"nodes"`
	LeafID *string      `json:"leaf_id"`
}

// ListCheckpoints implements the read-only checkpoint projection. A nil tip
// deliberately includes every root history entry (including sibling branches),
// matching JsonlHistoryStore; a non-nil tip follows only that branch chain.
func (h History) ListCheckpoints(granularity CheckpointGranularity, branchTip *string) CheckpointList {
	entries := h.Entries
	if branchTip != nil {
		entries = historyBranch(h.Entries, *branchTip)
	}
	ids := make(map[string]struct{})
	byID := make(map[string]Entry, len(h.Entries))
	for _, e := range h.Entries {
		if e.ID != "" {
			byID[e.ID] = e
		}
	}
	for _, e := range entries {
		if checkpointEntry(e, granularity) && e.ID != "" {
			ids[e.ID] = struct{}{}
		}
	}
	nodes := make([]Checkpoint, 0, len(entries))
	for _, e := range entries {
		if !checkpointEntry(e, granularity) {
			continue
		}
		msg := decodeMessage(e.Message)
		parentID := nearestCheckpoint(e.ParentID, ids, h.Entries, byID)
		var parent *string
		if parentID != "" {
			parent = &parentID
		}
		nodes = append(nodes, Checkpoint{ID: e.ID, ParentID: parent, Timestamp: e.Timestamp,
			ContentPreview: checkpointPreview(e, msg),
			Content:        messageContent(msg)})
	}
	var target string
	if branchTip != nil {
		target = *branchTip
	} else {
		target = h.ActiveBranch
	}
	leaf := nearestCheckpoint(target, ids, h.Entries, byID)
	var leafPtr *string
	if leaf != "" {
		leafPtr = &leaf
	}
	return CheckpointList{Nodes: nodes, LeafID: leafPtr}
}

func historyBranch(entries []Entry, tip string) []Entry {
	byID := make(map[string]Entry, len(entries))
	for _, e := range entries {
		if e.ID != "" {
			byID[e.ID] = e
		}
	}
	var chain []Entry
	seen := map[string]bool{}
	for tip != "" && !seen[tip] {
		seen[tip] = true
		e, ok := byID[tip]
		if !ok {
			break
		}
		chain = append(chain, e)
		tip = e.ParentID
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	return chain
}

func checkpointEntry(e Entry, g CheckpointGranularity) bool {
	if e.Kind == "post_chat_followup" || e.Kind == "turn_timing" || e.Kind == "run_timing" || e.Kind == "session_header" || e.Kind == "rewind_marker" {
		return false
	}
	if g == CheckpointAny {
		return true
	}
	if e.Kind != "message" {
		return false
	}
	msg := decodeMessage(e.Message)
	role := stringValue(msg["role"])
	switch g {
	case CheckpointUserMessage:
		return role == "user" && !systemReminder(messageContent(msg))
	case CheckpointToolCall:
		calls, ok := msg["tool_calls"].([]any)
		return role == "assistant" && ok && len(calls) > 0
	default:
		return false
	}
}

func checkpointPreview(e Entry, msg map[string]any) string {
	if e.Kind != "message" {
		return e.Kind
	}
	if calls, ok := msg["tool_calls"].([]any); ok && len(calls) > 0 {
		var names []string
		for _, raw := range calls {
			if call, ok := raw.(map[string]any); ok {
				if fn, ok := call["function"].(map[string]any); ok {
					if rawName, exists := fn["name"]; exists {
						n := checkpointTextValue(rawName)
						if n != "" {
							names = append(names, n)
						}
					}
				}
			}
		}
		return strings.Join(names, ", ")
	}
	content := messageContent(msg)
	if utf8.RuneCountInString(content) > 80 {
		runes := []rune(content)
		return string(runes[:80])
	}
	return content
}

func nearestCheckpoint(id string, checkpoints map[string]struct{}, entries []Entry, byID map[string]Entry) string {
	seen := map[string]bool{}
	for id != "" && !seen[id] {
		if _, ok := checkpoints[id]; ok {
			return id
		}
		seen[id] = true
		e, ok := byID[id]
		if !ok {
			return ""
		}
		id = e.ParentID
	}
	return ""
}

func decodeMessage(raw json.RawMessage) map[string]any {
	var m map[string]any
	n := normalizeCheckpointNonFinite(raw)
	decoder := json.NewDecoder(strings.NewReader(string(n)))
	decoder.UseNumber()
	_ = decoder.Decode(&m)
	// Python's history reader keeps non-finite values in message.content and
	// _extract_text renders them as ``nan``/``inf`` text. Normalize unrelated
	// fields to null for safe decoding, but retain that user-visible content.
	if start, end, ok := objectFieldRange(raw, "content"); ok {
		var content any
		if json.Unmarshal(normalizeCheckpointContentNonFinite(raw[start:end]), &content) == nil {
			m["content"] = content
		}
	}
	return m
}

func normalizeCheckpointContentNonFinite(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	inString, esc := false, false
	for i := 0; i < len(raw); {
		c := raw[i]
		if inString {
			out = append(out, c)
			if esc {
				esc = false
			} else if c == '\\' {
				esc = true
			} else if c == '"' {
				inString = false
			}
			i++
			continue
		}
		if c == '"' {
			inString = true
			out = append(out, c)
			i++
			continue
		}
		matched := false
		for _, tok := range []struct{ raw, text string }{{"-Infinity", "-inf"}, {"Infinity", "inf"}, {"NaN", "nan"}} {
			if i+len(tok.raw) <= len(raw) && string(raw[i:i+len(tok.raw)]) == tok.raw {
				out = append(out, ('"'))
				out = append(out, tok.text...)
				out = append(out, ('"'))
				i += len(tok.raw)
				matched = true
				break
			}
		}
		if !matched {
			out = append(out, c)
			i++
		}
	}
	return out
}
func normalizeCheckpointNonFinite(raw []byte) []byte {
	out := make([]byte, 0, len(raw))
	inString, esc := false, false
	for i := 0; i < len(raw); {
		c := raw[i]
		if inString {
			out = append(out, c)
			if esc {
				esc = false
			} else if c == '\\' {
				esc = true
			} else if c == '"' {
				inString = false
			}
			i++
			continue
		}
		if c == '"' {
			inString = true
			out = append(out, c)
			i++
			continue
		}
		matched := false
		for _, tok := range []string{"-Infinity", "Infinity", "NaN"} {
			if i+len(tok) <= len(raw) && string(raw[i:i+len(tok)]) == tok {
				out = append(out, "null"...)
				i += len(tok)
				matched = true
				break
			}
		}
		if !matched {
			out = append(out, c)
			i++
		}
	}
	return out
}
func stringValue(v any) string { s, _ := v.(string); return s }
func extractMessageText(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if parts, ok := v.([]any); ok {
		var b strings.Builder
		for _, p := range parts {
			if m, ok := p.(map[string]any); ok && m["type"] == "text" {
				text, present := m["text"]
				if present {
					b.WriteString(checkpointTextValue(text))
				} else {
					// Python's part.get("text", "") uses an empty string when
					// the field is absent, but renders an explicit null as
					// ``None``. Keep that distinction for malformed/newer
					// content parts too.
					b.WriteString("")
				}
			}
		}
		return b.String()
	}
	return checkpointTextValue(v)
}

// checkpointTextValue mirrors Python's str() for the scalar values that can
// occur in a message content part.  History is intentionally schema-free, so
// accepting a non-string “text“ value here is important: Python renders it
// into the checkpoint preview instead of silently dropping the part.
func checkpointTextValue(v any) string {
	switch value := v.(type) {
	case nil:
		return "None"
	case string:
		return value
	case bool:
		if value {
			return "True"
		}
		return "False"
	case json.Number:
		raw := value.String()
		if !strings.ContainsAny(raw, ".eE") {
			return raw
		}
		if parsed, err := strconv.ParseFloat(raw, 64); err == nil {
			return pythonFloatString(parsed)
		}
		return raw
	case float64:
		return pythonFloatString(value)
	case float32:
		return pythonFloatString(float64(value))
	default:
		// Objects/lists are not valid ordinary message text. JSON is a
		// stable, lossless fallback for newer malformed payloads; scalar
		// values above use Python spellings where JSON differs (bool/null).
		b, err := json.Marshal(v)
		if err == nil {
			return string(b)
		}
		return ""
	}
}

func pythonFloatString(value float64) string {
	if math.IsNaN(value) {
		return "nan"
	}
	if math.IsInf(value, 1) {
		return "inf"
	}
	if math.IsInf(value, -1) {
		return "-inf"
	}
	if value == 0 && math.Signbit(value) {
		return "-0.0"
	}
	// Python keeps a trailing .0 for integral floats below the point at
	// which repr switches to exponential notation.
	if value == math.Trunc(value) && math.Abs(value) < 1e16 {
		return strconv.FormatFloat(value, 'f', 1, 64)
	}
	return strconv.FormatFloat(value, 'g', -1, 64)
}
func messageContent(msg map[string]any) string {
	v, ok := msg["content"]
	if !ok {
		return ""
	}
	return extractMessageText(v)
}
func systemReminder(s string) bool {
	t := strings.TrimSpace(strings.ToLower(s))
	return strings.HasPrefix(t, "<system-reminder>") && strings.HasSuffix(t, "</system-reminder>")
}

// SnapshotManifest is the normalized read representation of a file snapshot.
type SnapshotManifest struct {
	Files map[string]string `json:"files"`
	Dirs  []string          `json:"dirs"`
	Modes map[string]int    `json:"modes"`
	Stats map[string][]int  `json:"stats"`
}
type FileSnapshotStore struct{ Root, Blobs, Manifests string }

func NewFileSnapshotStore(root string) FileSnapshotStore {
	return FileSnapshotStore{Root: root, Blobs: filepath.Join(root, "blobs"), Manifests: filepath.Join(root, "manifests")}
}

var unsafeSnapshotKey = regexp.MustCompile(`[^A-Za-z0-9._-]`)

func snapshotKey(key string) string { return unsafeSnapshotKey.ReplaceAllString(key, "_") }

// Load resolves the first existing manifest in keys, which is the ancestor
// reuse rule used by restore. Invalid manifests are treated as absent.
func (s FileSnapshotStore) Load(keys ...string) (*SnapshotManifest, string, error) {
	for _, key := range keys {
		path := filepath.Join(s.Manifests, snapshotKey(key)+".json")
		info, err := os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, "", err
		}
		if !info.Mode().IsRegular() {
			continue
		}
		data, err := os.ReadFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, "", err
		}
		m := normalizeSnapshotManifest(data)
		if m != nil {
			return m, key, nil
		}
	}
	return nil, "", nil
}
func normalizeSnapshotManifest(data []byte) *SnapshotManifest {
	if !utf8.Valid(data) {
		return nil
	}
	var raw map[string]any
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	if dec.Decode(&raw) != nil || raw == nil {
		return nil
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil
	}
	m := &SnapshotManifest{Files: map[string]string{}, Dirs: []string{}, Modes: map[string]int{}, Stats: map[string][]int{}}
	if files, ok := raw["files"].(map[string]any); ok {
		for k, v := range files {
			if s, ok := v.(string); ok {
				m.Files[k] = s
			}
		}
		if dirs, ok := raw["dirs"].([]any); ok {
			for _, d := range dirs {
				if s, ok := d.(string); ok {
					m.Dirs = append(m.Dirs, s)
				}
			}
		}
		if modes, ok := raw["modes"].(map[string]any); ok {
			for k, v := range modes {
				if n, ok := v.(json.Number); ok {
					if i, err := n.Int64(); err == nil {
						m.Modes[k] = int(i)
					}
				}
			}
		}
		if stats, ok := raw["stats"].(map[string]any); ok {
			for rel, value := range stats {
				if a, ok := value.([]any); ok && len(a) == 3 {
					sig := make([]int, 0, 3)
					for _, n := range a {
						if num, ok := n.(json.Number); ok {
							if i, err := num.Int64(); err == nil {
								sig = append(sig, int(i))
							}
						}
					}
					if len(sig) == 3 {
						m.Stats[rel] = sig
					}
				}
			}
		} else if stats, ok := raw["stats"].([]any); ok {
			keys := make([]string, 0, len(m.Files))
			for k := range m.Files {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for i, v := range stats {
				if i >= len(keys) {
					break
				}
				if a, ok := v.([]any); ok && len(a) == 3 {
					sig := []int{}
					for _, n := range a {
						if num, ok := n.(json.Number); ok {
							if i, err := num.Int64(); err == nil {
								sig = append(sig, int(i))
							}
						}
					}
					if len(sig) == 3 {
						m.Stats[keys[i]] = sig
					}
				}
			}
		}
		sort.Strings(m.Dirs)
		return m
	}
	for k, v := range raw {
		if s, ok := v.(string); ok {
			m.Files[k] = s
		}
	}
	return m
}
