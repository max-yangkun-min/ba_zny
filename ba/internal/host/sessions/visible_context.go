package sessions

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"
)

// VisibleContextEntries folds successful compactions into the model-visible
// branch. A compaction record is appended after the latest turn, while its
// summary covers only the closed range ending at summary_range.end_entry_id.
// Keep the newer suffix after the summary rather than discarding the current
// user request merely because it precedes the compaction record in the log.
func VisibleContextEntries(entries []Entry) []Entry {
	visible := make([]Entry, 0, len(entries))
	for _, entry := range entries {
		if entry.Kind != "compaction" || len(entry.Message) == 0 {
			visible = append(visible, entry)
			continue
		}
		var data struct {
			SummaryRange struct {
				EndEntryID string `json:"end_entry_id"`
			} `json:"summary_range"`
		}
		_ = json.Unmarshal(entry.Extra["data"], &data)
		end := -1
		for index := len(visible) - 1; index >= 0; index-- {
			if data.SummaryRange.EndEntryID != "" && visible[index].ID == data.SummaryRange.EndEntryID {
				end = index
				break
			}
		}
		if end < 0 {
			visible = []Entry{entry}
			continue
		}
		start := end
		for start >= 0 && visible[start].Kind == "context" {
			start--
		}
		suffix := append([]Entry(nil), visible[end+1:]...)
		visible = append([]Entry{entry}, append(visible[start+1:end+1], suffix...)...)
	}
	if len(visible) > 1 && visible[0].Kind == "compaction" {
		user := -1
		for i := 1; i < len(visible); i++ {
			if visible[i].Kind == "message" && isUserMessage(visible[i]) {
				user = i
				break
			}
		}
		if user >= 0 {
			parent := visible[0].ID
			for i := user + 1; i < len(visible); i++ {
				if visible[i].Kind != "context" || visible[i].ParentID != parent {
					continue
				}
				parent = visible[i].ID
				contextEntry := visible[i]
				copy(visible[user+1:i+1], visible[user:i])
				visible[user] = contextEntry
				user++
			}
		}
	}
	return visible
}

func isUserMessage(entry Entry) bool {
	var message struct {
		Role string `json:"role"`
	}
	return json.Unmarshal(entry.Message, &message) == nil && message.Role == "user"
}

var snapshotXMLAttrEscaper = strings.NewReplacer(
	"&", "&amp;",
	"<", "&lt;",
	">", "&gt;",
	`"`, "&quot;",
	"'", "&#x27;",
)

type trackedCutState struct {
	kind, key   string
	inRange     bool
	latest      Entry
	source      map[string]any
	data        map[string]any
	rangeLegacy []Entry
}

func contextIdentityFromSource(source map[string]any, fallbackID string) (string, string, string) {
	kind, _ := source["kind"].(string)
	if kind == "" && source["kind"] != nil {
		kind = fmt.Sprint(source["kind"])
	}
	key, _ := source["key"].(string)
	if key == "" && source["key"] != nil {
		key = fmt.Sprint(source["key"])
	}
	if kind == "" && key == "" {
		return "", "", "\x00" + fallbackID
	}
	return kind, key, kind + "\x00" + key
}

func formatBaselineSnapshot(source map[string]any, display any, value any) any {
	kind, key, _ := contextIdentityFromSource(source, "")
	titleAttr := ""
	if displayMap, ok := display.(map[string]any); ok {
		if title, ok := displayMap["title"].(string); ok && title != "" {
			titleAttr = fmt.Sprintf(` title="%s"`, snapshotXMLAttrEscaper.Replace(title))
		}
	}
	openTag := fmt.Sprintf(`<context_snapshot key="%s"%s>`, snapshotXMLAttrEscaper.Replace(kind+"/"+key), titleAttr)
	const closeTag = "</context_snapshot>"
	if parts, ok := value.([]any); ok {
		out := make([]any, 0, len(parts)+2)
		out = append(out, map[string]any{"type": "text", "text": openTag})
		out = append(out, parts...)
		out = append(out, map[string]any{"type": "text", "text": closeTag})
		return out
	}
	return openTag + "\n" + fmt.Sprint(value) + "\n" + closeTag
}

func marshalNoEscape(value any) json.RawMessage {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if enc.Encode(value) != nil {
		return nil
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
}

// SynthesizeCompactionBaselines computes deterministic virtual context baseline
// entries at endIndex for active unremoved non-message root sources touched in
// [startIndex, endIndex]. Virtual entries are never persisted to disk.
func SynthesizeCompactionBaselines(entries []Entry, startIndex, endIndex int, compactionEntry Entry, suffixIdentities map[string]bool) ([]Entry, map[string]string) {
	if startIndex < 0 || endIndex < startIndex || endIndex >= len(entries) {
		return nil, nil
	}
	compactionID := compactionEntry.ID
	if compactionID == "" {
		if cData := compactionData(compactionEntry); cData != nil {
			if rawID, ok := cData["compaction_id"].(string); ok && rawID != "" {
				compactionID = "compact-" + rawID
			}
		}
	}
	if compactionID == "" {
		compactionID = "compact"
	}

	tracked := map[string]*trackedCutState{}
	var orderSeen []string
	for i := 0; i <= endIndex; i++ {
		entry := entries[i]
		if entry.Kind != "context" || IsMessageContext(entry) {
			continue
		}
		if entry.LoopName != "" && entry.LoopName != "root" {
			continue
		}
		var source map[string]any
		_ = json.Unmarshal(entry.Extra["source"], &source)
		kind, key, idKey := contextIdentityFromSource(source, entry.ID)
		if kind == "application-text" && key == "pa:input-time" {
			continue
		}
		var data map[string]any
		_ = json.Unmarshal(entry.Extra["data"], &data)
		state, exists := tracked[idKey]
		if !exists {
			state = &trackedCutState{kind: kind, key: key}
			tracked[idKey] = state
			orderSeen = append(orderSeen, idKey)
		}
		state.latest = entry
		state.source = source
		state.data = data
		if startIndex <= i && i <= endIndex {
			state.inRange = true
			state.rangeLegacy = append(state.rangeLegacy, entry)
		}
	}

	type modernCandidate struct {
		idKey    string
		hasOrder bool
		order    int
		kind     string
		key      string
		entry    Entry
		revision string
	}
	var modern []modernCandidate
	var legacy []Entry
	baselineRevisions := map[string]string{}

	for _, idKey := range orderSeen {
		state := tracked[idKey]
		if !state.inRange {
			continue
		}
		if state.data != nil && state.data["action"] == "removed" {
			// The tombstone also masks records before the summary range.
			if ReplacesPreviousContext(state.source) {
				removal := state.latest
				removal.ID = fmt.Sprintf("ctx:baseline:%s:%s/%s", compactionID, state.kind, state.key)
				removal.ParentID = compactionID
				legacy = append(legacy, removal)
			}
			continue
		}
		if state.data != nil && state.data["full_content"] != nil && state.source != nil {
			display := state.data["display"]
			if display == nil && len(state.latest.Extra["display"]) > 0 {
				_ = json.Unmarshal(state.latest.Extra["display"], &display)
			}
			content := formatBaselineSnapshot(state.source, display, state.data["full_content"])
			copiedData := make(map[string]any, len(state.data)+2)
			for k, v := range state.data {
				if k != "baseline_revision" {
					copiedData[k] = v
				}
			}
			copiedData["action"] = "published"
			copiedData["reason"] = "compaction_baseline"
			copiedData["update_format"] = "snapshot"
			hasOrder := false
			orderVal := math.MaxInt32
			switch rawOrder := state.data["order"].(type) {
			case float64:
				orderVal = int(rawOrder)
				hasOrder = true
			case int:
				orderVal = rawOrder
				hasOrder = true
			}
			synthetic := Entry{
				Kind:     "context",
				ID:       fmt.Sprintf("ctx:baseline:%s:%s/%s", compactionID, state.kind, state.key),
				ParentID: compactionEntry.ID,
				LoopName: "root",
				Message:  marshalNoEscape(map[string]any{"role": "user", "content": content}),
				Extra: map[string]json.RawMessage{
					"source": marshalNoEscape(state.source),
					"data":   marshalNoEscape(copiedData),
				},
			}
			rev, _ := state.data["revision"].(string)
			modern = append(modern, modernCandidate{
				idKey:    idKey,
				hasOrder: hasOrder,
				order:    orderVal,
				kind:     state.kind,
				key:      state.key,
				entry:    synthetic,
				revision: rev,
			})
			continue
		}
		if !suffixIdentities[idKey] {
			legacy = append(legacy, state.rangeLegacy...)
		}
	}

	slices.SortFunc(modern, func(a, b modernCandidate) int {
		if a.hasOrder != b.hasOrder {
			if a.hasOrder {
				return -1
			}
			return 1
		}
		if a.order != b.order {
			if a.order < b.order {
				return -1
			}
			return 1
		}
		if a.kind != b.kind {
			return strings.Compare(a.kind, b.kind)
		}
		return strings.Compare(a.key, b.key)
	})

	synthesized := make([]Entry, 0, len(modern)+len(legacy))
	for _, item := range modern {
		synthesized = append(synthesized, item.entry)
		if item.revision != "" {
			baselineRevisions[item.idKey] = item.revision
		}
	}
	synthesized = append(synthesized, legacy...)
	return synthesized, baselineRevisions
}

// FoldCompactionEntries follows Python ContextBuilder so model messages and
// Context projection agree on deterministic cut-point state baselines.
func FoldCompactionEntries(entries []Entry) []Entry {
	last := -1
	for i, entry := range entries {
		if entry.Kind == "compaction" && isFoldingCompaction(compactionData(entry)) {
			last = i
		}
	}
	if last < 0 {
		return entries
	}
	data := compactionData(entries[last])
	summary, _ := data["summary_range"].(map[string]any)
	startID, startOK := summary["start_entry_id"].(string)
	endID, endOK := summary["end_entry_id"].(string)
	if !startOK || !endOK {
		return entries[last:]
	}
	start, end := -1, -1
	for i, entry := range entries {
		if entry.ID == startID {
			start = i
		}
		if entry.ID == endID {
			end = i
		}
	}
	if start < 0 || end < start {
		return entries[last:]
	}

	suffixIdentities := map[string]bool{}
	for i := end + 1; i < len(entries); i++ {
		if i == last || entries[i].Kind != "context" || IsMessageContext(entries[i]) {
			continue
		}
		var source map[string]any
		_ = json.Unmarshal(entries[i].Extra["source"], &source)
		_, _, idKey := contextIdentityFromSource(source, entries[i].ID)
		suffixIdentities[idKey] = true
	}

	baselines, pendingRehydratedRev := SynthesizeCompactionBaselines(entries, start, end, entries[last], suffixIdentities)

	result := make([]Entry, 0, len(entries)+len(baselines))
	for i, entry := range entries {
		if i == start {
			result = append(result, entries[last])
			result = append(result, baselines...)
		}
		if i == last {
			continue
		}
		if start <= i && i <= end {
			continue
		}
		if i > end && entry.Kind == "context" && !IsMessageContext(entry) && len(pendingRehydratedRev) > 0 {
			var source, entryData map[string]any
			_ = json.Unmarshal(entry.Extra["source"], &source)
			_ = json.Unmarshal(entry.Extra["data"], &entryData)
			_, _, idKey := contextIdentityFromSource(source, entry.ID)
			if baseRev, ok := pendingRehydratedRev[idKey]; ok {
				delete(pendingRehydratedRev, idKey)
				if entryData["reason"] == "rehydrated" && entryData["revision"] == baseRev {
					continue
				}
			}
		}
		result = append(result, entry)
	}
	return result
}

func compactionData(entry Entry) map[string]any {
	var data map[string]any
	_ = json.Unmarshal(entry.Extra["data"], &data)
	return data
}

func isFoldingCompaction(data map[string]any) bool {
	switch data["status"] {
	case "failed", "interrupted", "skipped":
		return false
	}
	return true
}
