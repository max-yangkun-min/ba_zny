package sessions

import (
	"bytes"
	"encoding/json"
	"slices"
)

// displayRecord describes what a row can contribute to the root display.
// Payloads stay in the journal, including assistant text and tool results.
type displayRecord struct {
	kind, id, compactionID, compactionPhase, annotationKey, control, runStatus, mode string
	assistant, boundary, unsafe, indexUnsafe, indexNode, pageNode                    bool
	emits, sequence                                                                  int
	contextStub                                                                      string
	callIDs, uses                                                                    []string
}

func displayObject(raw []byte) (map[string]json.RawMessage, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return nil, false
	}
	return objectFieldViews(raw)
}

func displayJSONString(value json.RawMessage) bool {
	return len(value) == 0 || value[0] == '"' || bytes.Equal(value, []byte("null"))
}

func inspectDisplayRecord(fields, message map[string]json.RawMessage, duplicate, legacy bool, r messageRecord) displayRecord {
	var d displayRecord
	if legacy {
		d.unsafe, d.indexUnsafe = true, true
		return d
	}
	if hasFieldAlias(fields, "kind", "id", "message", "data", "loop_name", "log_seq", "entry_ids", "parent_id", "activate_branch", "target_id") {
		d.unsafe, d.indexUnsafe = true, true
		return d
	}
	d.kind = r.kind
	for _, name := range []string{"kind", "id", "parent_id", "loop_name", "target_id"} {
		if value := fields[name]; !displayJSONString(value) {
			d.unsafe, d.indexUnsafe = true, true
			return d
		}
	}
	var seq uint64
	_ = json.Unmarshal(fields["log_seq"], &seq)
	if seq != 0 && seq != uint64(r.line+1) {
		d.unsafe = true
	}
	d.unsafe = d.unsafe || (r.childLoop && !IsDetachedAnnotation(r.kind))
	d.indexUnsafe = r.childLoop && !IsDetachedAnnotation(r.kind)

	data, duplicateData := displayObject(fields["data"])
	d.unsafe, d.indexUnsafe = d.unsafe || duplicateData, d.indexUnsafe || duplicateData
	stringField := func(fields map[string]json.RawMessage, name string) string {
		var value string
		_ = json.Unmarshal(fields[name], &value)
		return value
	}
	emits := func(id string) {
		d.id, d.emits, d.sequence, d.pageNode = id, 1, 1, true
		if id == "" {
			d.unsafe = true // The reducer generates a request-local ID.
		}
	}
	switch r.kind {
	case "", "message", "planning_summary":
		if raw := bytes.TrimSpace(fields["message"]); len(raw) == 0 || raw[0] != '{' {
			break
		}
		d.unsafe = d.unsafe || duplicate
		d.indexUnsafe = d.indexUnsafe || duplicate
		switch r.role {
		case "user":
			emits(r.id)
			d.indexNode = true
			content := message["_display_content"]
			if len(content) == 0 || bytes.Equal(content, []byte("null")) {
				content = message["content"]
			}
			_, _, _, external := toolResultReference(r.kind, fields["message"])
			d.boundary = len(fields["input_source"]) == 0 && !external && !IsInternalExchangeInput(content)
		case "system":
			emits(r.id)
			d.indexNode = true
		case "", "assistant":
			if !displayJSONString(message["role"]) {
				d.unsafe, d.indexUnsafe = true, true
				break
			}
			emits(r.id)
			d.assistant = true
			if raw := bytes.TrimSpace(message["tool_calls"]); len(raw) > 0 && raw[0] == '[' {
				var calls []struct {
					ID string `json:"id"`
				}
				if json.Unmarshal(raw, &calls) != nil {
					d.unsafe = true
				}
				for _, call := range calls {
					if call.ID == "" {
						d.unsafe = true
					} else {
						d.callIDs = append(d.callIDs, call.ID)
					}
				}
			}
		case "tool":
			d.pageNode = true
			if id := stringField(message, "tool_call_id"); id != "" {
				d.uses = []string{id}
			} else if !displayJSONString(message["tool_call_id"]) {
				d.unsafe = true
			}
			if r.kind == "message" && bytes.Equal(message["_workspace_changed"], []byte("true")) &&
				!bytes.Equal(message["_error"], []byte("true")) {
				if !displayJSONString(message["_workspace_change_entry_id"]) {
					d.unsafe, d.indexUnsafe = true, true
				}
				if id := stringField(message, "_workspace_change_entry_id"); id != "" {
					if change, _ := displayObject(message["_workspace_change"]); change != nil {
						emits(id)
						d.indexNode = true
					}
				}
			}
		}
	case "context":
		if stringField(data, "contribution_name") == "session:plan" {
			break
		}
		// Keep the fields that determine whether a context marker is rendered.
		// The navigation reducer can validate the stub without loading the body.
		stubData := make(map[string]json.RawMessage)
		for _, name := range []string{"contribution_name", "revision", "order", "action"} {
			if value := data[name]; len(value) > 0 {
				stubData[name] = value
			}
		}
		stub := map[string]any{"data": stubData}
		if source, _ := displayObject(fields["source"]); source != nil {
			identity := make(map[string]json.RawMessage)
			for _, name := range []string{"kind", "key"} {
				if value := source[name]; len(value) > 0 {
					identity[name] = value
				}
			}
			stub["source"] = identity
		}
		encoded, _ := json.Marshal(stub)
		d.contextStub = string(encoded)
		d.id, d.pageNode, d.sequence = r.id, true, 1
		d.unsafe = d.unsafe || r.id == ""
		// Context may allocate a sequence without emitting a turn. It is
		// read with the page but isn't counted when choosing its lower bound.
	case "ask_user_answer":
		emits(r.id)
		d.indexNode = true
		if r.dataTool != "" {
			d.uses = []string{r.dataTool}
		} else if !displayJSONString(data["tool_call_id"]) {
			d.unsafe = true
		}
	case "mode_change", "planning_enter", "planning_exit", "plan_status", "plan_update":
		emits(r.id)
		d.indexNode = true
		d.mode = HistoryModeChange(Entry{Kind: r.kind, Extra: map[string]json.RawMessage{"data": fields["data"]}})
	case "workspace_change":
		if !bytes.Equal(fields["requires_confirmation"], []byte("true")) {
			emits(r.id)
			d.indexNode = true
		}
	case "compaction", "tool_result_archive":
		d.compactionID = stringField(data, "compaction_id")
		if !displayJSONString(data["compaction_id"]) {
			d.unsafe, d.indexUnsafe = true, true
		}
		if d.compactionID == "" {
			d.compactionID = r.id
		}
		message, _ := displayObject(fields["message"])
		status := stringField(data, "status")
		if d.compactionID != "" && (r.kind == "tool_result_archive" || message != nil ||
			status == "failed" || status == "interrupted" || status == "streaming" ||
			bytes.Equal(data["fallback_applied"], []byte("true"))) {
			d.compactionPhase = "finish"
			if status == "streaming" {
				d.compactionPhase = "start"
			}
		}
	case "post_chat_followup":
		d.annotationKey = stringField(data, "assistant_entry_id")
		if !displayJSONString(data["assistant_entry_id"]) {
			d.unsafe, d.indexUnsafe = true, true
		}
	case "turn_timing", "turn_error":
		d.annotationKey = stringField(data, "turn_id")
		if !displayJSONString(data["turn_id"]) {
			d.unsafe = true
		}
	case "run_timing":
		if stringField(data, "scope") == "subagent" {
			d.annotationKey = stringField(data, "parent_fork_tool_call_id")
			d.unsafe = d.unsafe || !displayJSONString(data["parent_fork_tool_call_id"])
		}
	case "memory_inject", "tool_result":
		d.pageNode = true
	case "tool_ui":
		d.unsafe, d.indexUnsafe = true, true
	case "child_pause", "loop_started", "loop_ended", "workflow_run_started", "workflow_run_ended", "workflow_step":
		d.unsafe = true
	case "run_start", "run_end":
		compaction := bytes.Equal(fields["compaction_run"], []byte("true")) || bytes.Equal(fields["economical_compaction"], []byte("true"))
		if compaction {
			d.compactionID = r.run
			d.unsafe, d.indexUnsafe = d.unsafe || r.run == "", d.indexUnsafe || r.run == ""
			d.compactionPhase = "start"
			if r.kind == "run_end" {
				d.compactionPhase = "maintenance_end"
			}
		}
		if r.kind == "run_end" {
			status := stringField(fields, "status")
			d.runStatus = status
			if !compaction && (status == "waiting_for_input" || status == "interrupted") {
				d.pageNode = r.id != ""
				pause, duplicate := displayObject(fields["pause_tool_data"])
				d.unsafe = d.unsafe || duplicate || !displayJSONString(pause["tool_call_id"])
				if id := stringField(pause, "tool_call_id"); status == "waiting_for_input" && id != "" {
					d.uses = []string{id}
				}
			}
			d.control = "close"
			if !bytes.Equal(fields["compaction_run"], []byte("true")) {
				d.control = "terminal"
			}
		}
	case "step_end":
		d.control = "close"
	case "truncate":
		d.unsafe = true
	}
	return d
}

func displayHistoryRefs(index *messageIndex, display []displayRecord) []historyProjectionRef {
	var refs []historyProjectionRef
	ids := make(map[string]bool, len(index.nodes))
	lastLine := -1
	for _, i := range index.nodes {
		r := index.records[i]
		if r.line < lastLine {
			display[i].unsafe = true
		}
		lastLine = r.line
	}
	for i, r := range index.records {
		d := display[i]
		add := func(kind, key string) {
			refs = append(refs, historyProjectionRef{messagePosition: r.messagePosition, kind: kind, key: key})
		}
		if r.id != "" && !IsDetachedAnnotation(r.kind) {
			if ids[r.id] {
				d.unsafe, d.indexUnsafe = true, true
			}
			ids[r.id] = true
		}
		if d.unsafe {
			add("turn_page_unsafe", "")
		}
		if d.indexUnsafe {
			add("turn_index_unsafe", "")
		}
		if d.control != "" {
			add("turn_cursor", d.control)
		}
		if d.annotationKey != "" {
			add("turn_annotation", d.annotationKey)
			refs[len(refs)-1].run = d.kind
		}
		_, active := index.rank[i]
		if d.compactionPhase != "" && (active || r.id == "" || r.kind == "run_start" || r.kind == "run_end") {
			add("turn_compaction", d.compactionID)
			ref := &refs[len(refs)-1]
			ref.run, ref.inputRun = d.compactionPhase, r.parent
			switch r.kind {
			case "tool_result_archive":
				ref.group = 1
			case "run_start":
				ref.group = 2
			case "run_end":
				ref.group = 3
			}
			if !active {
				ref.answer = 1
			}
		}
		if d.kind == "run_start" && r.run != "" && d.compactionPhase == "" {
			add("turn_run_start", r.run)
		}
		if !active && d.compactionPhase == "" && r.run != "" && (d.runStatus == "waiting_for_input" || d.runStatus == "interrupted") {
			add("turn_wait_end", r.run)
			if len(d.uses) > 0 {
				add("turn_tool_use", d.uses[0])
				add("turn_pause_tool", d.uses[0])
			}
		}
		if !active {
			continue
		}
		if r.id != "" {
			add("turn_active_id", r.id)
		}
		if d.indexNode {
			if r.kind == "message" && r.role == "tool" {
				add("turn_index_workspace", d.id)
			} else {
				add("turn_index_node", r.id)
			}
		}
		if d.mode != "" {
			add("turn_mode", d.mode)
		}
		if d.assistant {
			add("turn_index_assistant", r.id)
		}
		if d.contextStub != "" {
			add("turn_index_context", r.id)
			refs[len(refs)-1].run = d.contextStub
		}
		if d.pageNode || d.kind == "message" {
			add("turn_page_node", d.id)
			ref := &refs[len(refs)-1]
			ref.group, ref.order, ref.run = d.emits, d.sequence, d.kind
			if d.boundary {
				ref.answer = 1
			}
		}
		for j, key := range d.callIDs {
			if key != "" && slices.Index(d.callIDs, key) == j {
				add("turn_tool_call", key)
			}
		}
		for _, key := range d.uses {
			add("turn_tool_use", key)
			if d.kind == "run_end" {
				add("turn_pause_tool", key)
			}
		}
	}
	return refs
}
