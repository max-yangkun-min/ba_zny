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

const maxConsecutiveChanges = 8

var xmlAttrEscaper = strings.NewReplacer(
	"&", "&amp;",
	"<", "&lt;",
	">", "&gt;",
	"\"", "&quot;",
	"'", "&#x27;",
)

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
	consecutiveChanges := map[string]int{}
	retaining := map[string]bool{}
	baselines := map[string]visible{}
	rawLatestByName := map[string]visible{}
	rawLatestByIdentity := map[string]visible{}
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
	branch := history.ActiveBranchEntries()
	// Only the latest raw state of each source/contribution is needed. Walk
	// backwards so old full_content bodies are validated but not decoded into
	// maps and strings that the next record immediately replaces.
	for position := len(branch) - 1; position >= 0; position-- {
		entry := branch[position]
		var requestID string
		if len(applicationSources) > 0 {
			_ = json.Unmarshal(entry.Extra["client_request_id"], &requestID)
		}
		if requestID != "" {
			requestPosition[requestID] = position
		}
		if entry.Kind != "context" {
			continue
		}
		var source map[string]any
		if json.Unmarshal(entry.Extra["source"], &source) != nil {
			continue
		}
		sourceKey := identity(source)
		identities[sourceKey] = true
		var header struct {
			Name json.RawMessage `json:"contribution_name"`
		}
		if json.Unmarshal(entry.Extra["data"], &header) != nil {
			continue
		}
		var name string
		_ = json.Unmarshal(header.Name, &name)
		if applicationSources[sourceKey] {
			if requestID := applicationRequest(source); requestID != "" {
				requestPosition[requestID] = position
			}
		}
		_, haveIdentity := rawLatestByIdentity[sourceKey]
		_, haveName := rawLatestByName[name]
		_, haveApplication := latest[name]
		_, haveBaseline := baselines[name]
		needIdentity := !haveIdentity
		needName := name != "" && !haveName
		needApplication := applicationSources[sourceKey] && !haveApplication
		needBaseline := retaining[name] && !haveBaseline
		if !needIdentity && !needName && !needApplication && !needBaseline {
			continue
		}
		var data map[string]any
		if json.Unmarshal(entry.Extra["data"], &data) != nil {
			continue
		}
		value := visible{entry, source, data}
		if needIdentity {
			rawLatestByIdentity[sourceKey] = value
		}
		if needName {
			rawLatestByName[name] = value
		}
		if needApplication {
			latest[name] = value
			latestPosition[name] = position
		}
		if needBaseline {
			baselines[name] = value
		}
	}
	for _, entry := range sessions.FoldCompactionEntries(branch) {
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
			delete(consecutiveChanges, key)
		} else if revision, ok := data["revision"].(string); ok {
			usable[key] = revision
			if data["update_format"] == "diff" {
				consecutiveChanges[key]++
			} else {
				consecutiveChanges[key] = 0
			}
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
			inputData, _ := atom.Value.Source["data"].(map[string]any)
			// Dynamic application values were fetched at this consumption
			// boundary. Their request ID is attribution, not snapshot age.
			dynamic, _ := inputData["context_source"].(string)
			stale := dynamic == "" && exists && replayed && position < latestPosition[atom.Name] && requestID != applicationRequest(stored.source)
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
			if raw, ok := rawLatestByName[atom.Name]; ok && raw.data["action"] == "removed" {
				continue
			}
			value = atom.RetainedValue
			if value != nil {
				if raw, ok := rawLatestByIdentity[identity(value.Source)]; ok && raw.data["action"] == "removed" {
					continue
				}
			}
			if value == nil && atom.UnavailableRetention == "baseline" {
				baseline := baselines[atom.Name]
				if baseline.data["action"] != "removed" && baseline.data["full_content"] != nil {
					display, _ := baseline.data["display"].(map[string]any)
					value = &serverapi.ContextValue{Content: baseline.data["full_content"], Source: baseline.source, Display: display}
				}
			}
		}
		replaces := value != nil && sessions.ReplacesPreviousContext(value.Source)
		if atom.Status == "absent" {
			if replaces && !hasPrior {
				prior, hasPrior = rawLatestByName[atom.Name]
				if !hasPrior {
					prior, hasPrior = rawLatestByIdentity[identity(value.Source)]
				}
			}
			if !hasPrior || (prior.data["action"] == "removed" && (!replaces || sessions.ReplacesPreviousContext(prior.source))) {
				continue
			}
			source := prior.source
			display := prior.data["display"]
			if (application || replaces) && atom.Value != nil {
				source = atom.Value.Source
				if len(atom.Value.Display) > 0 {
					display = atom.Value.Display
				}
			}
			content := formatRemoved(source, display)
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
			delete(usable, identity(source))
			delete(consecutiveChanges, identity(source))
			continue
		}
		if value == nil {
			continue
		}
		source := value.Source
		sourceKey := identity(source)
		revision, err := Revision(source, value.Content)
		if err != nil {
			return nil, err
		}
		sameIdentity := hasPrior && identity(prior.source) == sourceKey
		if hasPrior && prior.data["action"] != "removed" && sameIdentity {
			if (prior.data["revision"] == revision && usable[sourceKey] == revision && (!replaces || sessions.ReplacesPreviousContext(prior.source))) || atom.InjectionPolicy == "once" {
				continue
			}
		}
		if !hasPrior && atom.InjectionPolicy == "once" && published[sourceKey] {
			continue
		}
		reason := "initial"
		if hasPrior {
			if prior.data["action"] == "removed" {
				reason = "restored"
			} else {
				reason = "changed"
			}
		} else if identities[sourceKey] {
			reason = "rehydrated"
		}
		format := "snapshot"
		baseline := ""
		content := formatSnapshot(source, value.Display, value.Content)
		if atom.UpdateFormat == "diff" &&
			hasPrior &&
			sameIdentity &&
			usable[sourceKey] == prior.data["revision"] &&
			consecutiveChanges[sourceKey] < maxConsecutiveChanges {
			oldText, oldOK := prior.data["full_content"].(string)
			newText, newOK := value.Content.(string)
			if oldOK && newOK {
				patch, diffErr := compactDiff(oldText, newText)
				if diffErr != nil {
					return nil, diffErr
				}
				if patch != "" {
					snapshotStr, _ := content.(string)
					changeStr := formatChange(source, value.Display, patch)
					if len(changeStr)*4 < len(snapshotStr)*3 {
						format = "diff"
						baseline = fmt.Sprint(prior.data["revision"])
						content = changeStr
					}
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
		identities[sourceKey] = true
		usable[sourceKey] = revision
		if format == "diff" {
			consecutiveChanges[sourceKey]++
		} else {
			consecutiveChanges[sourceKey] = 0
		}
		published[sourceKey] = true
	}
	return records, nil
}

func identity(source map[string]any) string {
	return fmt.Sprint(source["kind"]) + "\x00" + fmt.Sprint(source["key"])
}

func keyLabel(source map[string]any) string {
	return fmt.Sprint(source["kind"]) + "/" + fmt.Sprint(source["key"])
}

func displayTitleAttr(display any) string {
	displayMap, ok := display.(map[string]any)
	if !ok {
		return ""
	}
	title, ok := displayMap["title"].(string)
	if !ok || title == "" {
		return ""
	}
	return fmt.Sprintf(` title="%s"`, xmlAttrEscaper.Replace(title))
}

func formatSnapshot(source map[string]any, display any, value any) any {
	openTag := fmt.Sprintf(`<context_snapshot key="%s"%s>`, xmlAttrEscaper.Replace(keyLabel(source)), displayTitleAttr(display))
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

func formatChange(source map[string]any, display any, patch string) string {
	openTag := fmt.Sprintf(`<context_change key="%s"%s>`, xmlAttrEscaper.Replace(keyLabel(source)), displayTitleAttr(display))
	return openTag + "\n" + patch + "\n</context_change>"
}

func formatRemoved(source map[string]any, display any) string {
	return fmt.Sprintf(`<context_removed key="%s"%s />`, xmlAttrEscaper.Replace(keyLabel(source)), displayTitleAttr(display))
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
	var msgBuf bytes.Buffer
	msgEnc := json.NewEncoder(&msgBuf)
	msgEnc.SetEscapeHTML(false)
	if err := msgEnc.Encode(map[string]any{"role": "user", "content": content}); err != nil {
		return sessions.Entry{}, err
	}
	message := bytes.TrimSuffix(msgBuf.Bytes(), []byte{'\n'})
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

func compactDiff(previous, current string) (string, error) {
	if previous == current {
		return "", nil
	}
	normPrev := strings.ReplaceAll(previous, "\r\n", "\n")
	normCurr := strings.ReplaceAll(current, "\r\n", "\n")
	if !strings.Contains(normPrev, "\n") && !strings.Contains(normCurr, "\n") {
		return "", nil
	}
	lines := func(value string) []string {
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
	patch, err := difflib.GetUnifiedDiffString(difflib.UnifiedDiff{
		A:        lines(normPrev),
		B:        lines(normCurr),
		FromFile: "a",
		ToFile:   "b",
		Context:  1,
	})
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimSuffix(patch, "\n")
	if trimmed == "" {
		return "", nil
	}
	rawLines := strings.Split(trimmed, "\n")
	if len(rawLines) > 2 && strings.HasPrefix(rawLines[0], "--- ") && strings.HasPrefix(rawLines[1], "+++ ") {
		rawLines = rawLines[2:]
	}
	if len(rawLines) == 0 {
		return "", nil
	}
	return strings.Join(rawLines, "\n"), nil
}

// Application input identity is metadata, excluded from the content revision.
func applicationRequest(source map[string]any) string {
	data, _ := source["data"].(map[string]any)
	request, _ := data["input_request_id"].(string)
	return request
}
