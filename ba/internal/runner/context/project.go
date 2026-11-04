package context

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/pmezard/go-difflib/difflib"
)

const snapshotPrefix = "Current context snapshot. This snapshot supersedes earlier snapshots with the same context key."
const diffPrefix = "The following is a context delta for the same context key. Apply additions and removals to the previous value; unchanged items remain valid. If no +/- markers are present, this is a complete baseline: reconcile the key set exactly, including removing keys not listed."
const removedTemplate = "This context (%s / %s) has been removed. Earlier snapshots with the same context key no longer apply."

var reasonLines = map[string]string{
	"initial":    "this context key is provided for the first time",
	"changed":    "the previous snapshot for this context key no longer applies",
	"rehydrated": "the previous snapshot is no longer in the visible history",
	"restored":   "the source was explicitly removed earlier and is provided again",
}

type visible struct {
	entry  sessions.Entry
	source map[string]any
	data   map[string]any
}

// Project returns only new records. The caller appends each one before the
// direct user message, preserving Context -> user ordering in the branch.
func Project(atoms []serverapi.Atom, history sessions.History) ([]sessions.Entry, error) {
	current := map[string]visible{}
	identities := map[string]bool{}
	usable := map[string]string{}
	retaining := map[string]bool{}
	baselines := map[string]visible{}
	latest := map[string]visible{}
	latestPosition := map[string]int{}
	requestPosition := map[string]int{}
	applicationSources := map[string]bool{}
	for _, atom := range atoms {
		if atom.Value != nil && atom.Value.Source["kind"] == "application-text" {
			applicationSources[identity(atom.Value.Source)] = true
		}
		if atom.Status == "unavailable" && atom.RetainedValue == nil && atom.UnavailableRetention == "baseline" {
			retaining[atom.Name] = true
		}
	}
	for position, entry := range history.ActiveBranchEntries() {
		var requestID string
		if len(applicationSources) > 0 {
			_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
		}
		if requestID != "" {
			if _, seen := requestPosition[requestID]; !seen {
				requestPosition[requestID] = position
			}
		}
		if entry.Kind != "context" {
			continue
		}
		var source map[string]any
		if json.Unmarshal(entry.Extra["source"], &source) != nil {
			continue
		}
		identities[identity(source)] = true
		if applicationSources[identity(source)] {
			var data map[string]any
			if json.Unmarshal(entry.Extra["data"], &data) == nil {
				name, _ := data["contribution_name"].(string)
				latest[name] = visible{entry, source, data}
				latestPosition[name] = position
				if requestID := applicationRequest(source); requestID != "" {
					if _, seen := requestPosition[requestID]; !seen {
						requestPosition[requestID] = position
					}
				}
			}
		}
		if len(retaining) > 0 {
			var data map[string]any
			if json.Unmarshal(entry.Extra["data"], &data) == nil {
				name, _ := data["contribution_name"].(string)
				if retaining[name] {
					baselines[name] = visible{entry, source, data}
				}
			}
		}
	}
	for _, entry := range sessions.FoldCompactionEntries(history.ActiveBranchEntries()) {
		if entry.Kind != "context" {
			continue
		}
		var source, data map[string]any
		if json.Unmarshal(entry.Extra["source"], &source) != nil || json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		key := identity(source)
		if data["action"] == "removed" || (data["update_format"] == "diff" && data["baseline_revision"] != usable[key]) {
			delete(usable, key)
		} else if revision, ok := data["revision"].(string); ok {
			usable[key] = revision
		}
		if name, _ := data["contribution_name"].(string); name != "" {
			current[name] = visible{entry, source, data}
		}
	}
	slices.SortFunc(atoms, func(a, b serverapi.Atom) int {
		if a.Order != b.Order {
			if a.Order < b.Order {
				return -1
			}
			return 1
		}
		if a.Name < b.Name {
			return -1
		}
		if a.Name > b.Name {
			return 1
		}
		return 0
	})
	records := make([]sessions.Entry, 0)
	published := map[string]bool{}
	for _, atom := range atoms {
		prior, hasPrior := current[atom.Name]
		application := atom.Value != nil && atom.Value.Source["kind"] == "application-text"
		if application {
			stored, exists := latest[atom.Name]
			requestID := applicationRequest(atom.Value.Source)
			position, replayed := requestPosition[requestID]
			// A frozen input can predate a later update/removal from a supplement.
			// Keep the latest durable state, even when compaction hid both records.
			stale := exists && replayed && position < latestPosition[atom.Name] && requestID != applicationRequest(stored.source)
			inputData, _ := atom.Value.Source["data"].(map[string]any)
			// Ordinary updates, including old queued snapshots, cannot reactivate
			// a retired source. Re-enabling it requires explicit action:restore.
			retired := stored.data["action"] == "removed" && atom.Status == "present" && inputData["restore"] != true
			if exists && (stale || retired) {
				atom.Value = &serverapi.ContextValue{Source: stored.source, Content: stored.data["full_content"]}
				atom.Value.Display, _ = stored.data["display"].(map[string]any)
				atom.Status = "present"
				if stored.data["action"] == "removed" {
					atom.Status = "absent"
				}
			}
			if !hasPrior && (atom.Status == "absent" || exists && stored.data["action"] == "removed") {
				// Removal is durable even if there is no model-visible baseline.
				prior, hasPrior = stored, exists
				if !hasPrior {
					prior = visible{source: atom.Value.Source, data: map[string]any{"display": atom.Value.Display}}
					hasPrior = true
				}
			}
		}
		value := atom.Value
		if atom.Status == "unavailable" {
			if hasPrior {
				continue
			}
			value = atom.RetainedValue
			if value == nil && atom.UnavailableRetention == "baseline" {
				baseline := baselines[atom.Name]
				if baseline.data["action"] != "removed" && baseline.data["full_content"] != nil {
					display, _ := baseline.data["display"].(map[string]any)
					value = &serverapi.ContextValue{Content: baseline.data["full_content"], Source: baseline.source, Display: display}
				}
			}
		}
		if atom.Status == "absent" {
			if !hasPrior || prior.data["action"] == "removed" {
				continue
			}
			source := prior.source
			display := prior.data["display"]
			if application {
				source, display = atom.Value.Source, atom.Value.Display
			}
			content := fmt.Sprintf(removedTemplate, source["kind"], source["key"])
			revision, err := Revision(source, content)
			if err != nil {
				return nil, err
			}
			record, err := newRecord(atom, source, display, "removed", "removed", revision, content, prior.entry.ID, nil, "snapshot", "")
			if err != nil {
				return nil, err
			}
			records = append(records, record)
			current[atom.Name] = visible{record, source, map[string]any{"action": "removed", "revision": revision}}
			continue
		}
		if value == nil {
			continue
		}
		source := value.Source
		revision, err := Revision(source, value.Content)
		if err != nil {
			return nil, err
		}
		sameIdentity := hasPrior && identity(prior.source) == identity(source)
		if hasPrior && prior.data["action"] != "removed" && sameIdentity {
			if (prior.data["revision"] == revision && usable[identity(source)] == revision) || atom.InjectionPolicy == "once" {
				continue
			}
		}
		if !hasPrior && atom.InjectionPolicy == "once" && published[identity(source)] {
			continue
		}
		reason := "initial"
		if hasPrior {
			if prior.data["action"] == "removed" {
				reason = "restored"
			} else {
				reason = "changed"
			}
		} else if identities[identity(source)] {
			reason = "rehydrated"
		}
		format := "snapshot"
		baseline := ""
		content := publishedContent(value.Content, reason, false)
		if atom.UpdateFormat == "diff" && hasPrior && sameIdentity && usable[identity(source)] == prior.data["revision"] {
			oldText, oldOK := prior.data["full_content"].(string)
			newText, newOK := value.Content.(string)
			if oldOK && newOK {
				patch, diffErr := unifiedDiff(oldText, newText, source, fmt.Sprint(prior.data["revision"]), revision)
				if diffErr != nil {
					return nil, diffErr
				}
				if patch != "" {
					format = "diff"
					baseline = fmt.Sprint(prior.data["revision"])
					content = publishedContent(patch, reason, true)
				}
			}
		}
		oldID := ""
		if hasPrior {
			oldID = prior.entry.ID
		}
		record, err := newRecord(atom, source, value.Display, "published", reason, revision, content, oldID, value.Content, format, baseline)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
		current[atom.Name] = visible{record, source, map[string]any{"action": "published", "revision": revision, "full_content": value.Content, "update_format": format, "baseline_revision": baseline}}
		identities[identity(source)] = true
		usable[identity(source)] = revision
		published[identity(source)] = true
	}
	return records, nil
}

func identity(source map[string]any) string {
	return fmt.Sprint(source["kind"]) + "\x00" + fmt.Sprint(source["key"])
}

// Revision matches ContextProjector's sha256 over canonical source identity
// and complete content. Source data is intentionally excluded.
func Revision(source map[string]any, content any) (string, error) {
	version := source["version"]
	if version == nil {
		version = 1
	}
	payload := map[string]any{"source": map[string]any{"kind": source["kind"], "form": source["form"], "key": source["key"], "version": version}, "content": content}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(payload); err != nil {
		return "", err
	}
	encoded := bytes.TrimSuffix(buf.Bytes(), []byte{'\n'})
	hash := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(hash[:]), nil
}

func publishedContent(value any, reason string, isDiff bool) any {
	prefix := snapshotPrefix
	if isDiff {
		prefix = diffPrefix
	}
	prefix = "Refresh reason: " + reasonLines[reason] + ".\n" + prefix
	if parts, ok := value.([]any); ok {
		return append([]any{map[string]any{"type": "text", "text": prefix}}, parts...)
	}
	return prefix + "\n\n" + fmt.Sprint(value)
}

func newRecord(atom serverapi.Atom, source map[string]any, display any, action, reason, revision string, content any, oldID string, full any, format, baseline string) (sessions.Entry, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return sessions.Entry{}, err
	}
	id := "ctx:" + hex.EncodeToString(random[:])
	data := map[string]any{"contribution_name": atom.Name, "order": atom.Order, "revision": revision, "action": action, "reason": reason, "supersedes_entry_id": nil, "display": display}
	if oldID != "" {
		data["supersedes_entry_id"] = oldID
	}
	if full != nil {
		data["full_content"] = full
		data["update_format"] = format
		if baseline != "" {
			data["baseline_revision"] = baseline
		}
	}
	message, err := json.Marshal(map[string]any{"role": "user", "content": content})
	if err != nil {
		return sessions.Entry{}, err
	}
	rawSource, err := json.Marshal(source)
	if err != nil {
		return sessions.Entry{}, err
	}
	rawData, err := json.Marshal(data)
	if err != nil {
		return sessions.Entry{}, err
	}
	return sessions.Entry{Kind: "context", ID: id, LoopName: "root", Timestamp: time.Now().UTC().Format(time.RFC3339Nano), Message: message,
		Extra: map[string]json.RawMessage{"source": rawSource, "data": rawData}}, nil
}

func unifiedDiff(previous, current string, source map[string]any, fromRevision, toRevision string) (string, error) {
	if previous == current {
		return "", nil
	}
	lines := func(value string) []string {
		value = strings.ReplaceAll(value, "\r\n", "\n")
		value = strings.TrimSuffix(value, "\n")
		if value == "" {
			return nil
		}
		parts := strings.Split(value, "\n")
		for i := range parts {
			parts[i] += "\n"
		}
		return parts
	}
	label := fmt.Sprint(source["kind"]) + "/" + fmt.Sprint(source["key"])
	if len(fromRevision) > 19 {
		fromRevision = fromRevision[:19]
	}
	if len(toRevision) > 19 {
		toRevision = toRevision[:19]
	}
	patch, err := difflib.GetUnifiedDiffString(difflib.UnifiedDiff{A: lines(previous), B: lines(current), FromFile: label + "@" + fromRevision, ToFile: label + "@" + toRevision, Context: 2})
	return strings.TrimSuffix(patch, "\n"), err
}

// Application input identity is metadata, excluded from the content revision.
func applicationRequest(source map[string]any) string {
	data, _ := source["data"].(map[string]any)
	request, _ := data["input_request_id"].(string)
	return request
}
