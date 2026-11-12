package server

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func registerRunnerApplicationContext(mux *http.ServeMux, store *sessionmcp.Store, gateway *apprpc.Gateway) {
	mux.HandleFunc("POST /api/internal/runner/application-context", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			SessionID   string          `json:"session_id"`
			UserID      string          `json:"user_id"`
			ExecutionID string          `json:"execution_id"`
			Input       json.RawMessage `json:"input"`
		}
		if !decodeRunnerRequest(w, r, &request) {
			return
		}
		sources, err := serverapi.InputContextSources(request.Input)
		if err != nil || len(sources) > 20 {
			writeJSONError(w, 422, "Invalid Context sources")
			return
		}
		var input struct {
			RequestID  string `json:"client_request_id"`
			ReceivedAt string `json:"received_at"`
			TimeZone   string `json:"time_zone"`
		}
		_ = json.Unmarshal(request.Input, &input)
		atoms := []serverapi.Atom{}
		var history *sessions.History
		for _, source := range sources {
			unavailable := serverapi.ContextSourceUnavailable(source.Source)
			if !strings.HasPrefix(source.Source, "session:") {
				atoms = append(atoms, unavailable)
				continue
			}
			admitted, err := store.Admit(r.Context(), sessionmcp.Identity{UserID: request.UserID, SessionID: request.SessionID}, source.Source, sessionmcp.AgentPurpose)
			if err != nil {
				atoms = append(atoms, unavailable)
				continue
			}
			endpoint, err := url.Parse(admitted.URL)
			if err != nil || endpoint.Scheme != "blade-rpc" || !apprpc.ValidProvider(endpoint.Host) || endpoint.Path != "" || endpoint.User != nil || endpoint.RawQuery != "" || endpoint.Fragment != "" || admitted.BearerToken == "" {
				atoms = append(atoms, unavailable)
				continue
			}
			var value struct {
				Attachments []map[string]any `json:"attachments"`
			}
			if history == nil {
				snapshot, _ := sessions.ReadRootHistoryAt(store.Workspace, request.SessionID)
				history = &snapshot
			}
			err = gateway.Call(r.Context(), request.UserID, endpoint.Host, admitted.BearerToken, "context/read", map[string]any{"sessionId": request.SessionID, "executionId": request.ExecutionID, "requestId": input.RequestID, "receivedAt": input.ReceivedAt, "timeZone": input.TimeZone, "arguments": source.Arguments, "previous": applicationContextState(*history, source.Source)}, &value)
			if err != nil {
				atoms = append(atoms, unavailable)
				continue
			}
			for _, attachment := range value.Attachments {
				if attachment["action"] != "remove" && attachment["update_format"] == nil {
					attachment["update_format"] = "diff"
				}
			}
			raw, err := json.Marshal(map[string]any{"context_attachments": value.Attachments})
			if err == nil {
				raw, err = normalizeSendOptions(raw)
			}
			if err != nil {
				atoms = append(atoms, unavailable)
				continue
			}
			var fields map[string]json.RawMessage
			_ = json.Unmarshal(raw, &fields)
			fields["client_request_id"], _ = json.Marshal(input.RequestID)
			raw, _ = json.Marshal(fields)
			var normalized struct {
				Attachments []struct {
					ID   string         `json:"id"`
					Data map[string]any `json:"data"`
				} `json:"context_attachments"`
			}
			_ = json.Unmarshal(raw, &normalized)
			states := map[string]map[string]any{}
			for _, attachment := range normalized.Attachments {
				states[attachment.ID] = attachment.Data
			}
			current := serverapi.ApplicationAttachmentAtoms(raw)
			for index := range current {
				atom := &current[index]
				if atom.Value != nil {
					data, _ := atom.Value.Source["data"].(map[string]any)
					if data == nil {
						data = map[string]any{}
						atom.Value.Source["data"] = data
					}
					data["context_source"] = source.Source
					key, _ := atom.Value.Source["key"].(string)
					data["state"] = states[key]
					data["contribution_id"] = key
					// A provider-local contribution ID cannot replace another source.
					atom.Value.Source["key"] = source.Source + "/" + key
					atom.Name = "application-text:" + source.Source + "/" + key
				}
			}
			atoms = append(atoms, current...)
		}
		writeUserJSON(w, 200, map[string]any{"atoms": atoms})
	})
}

// Source cursors come from the same consumed Context records as the model
// prompt. Failed reads and Context writes preceding a missing user append do
// not acknowledge business changes.
func applicationContextState(history sessions.History, sourceID string) map[string]map[string]any {
	result := map[string]map[string]any{}
	consumed := map[string]bool{}
	for _, entry := range history.Entries {
		if entry.Kind != "message" || len(entry.Extra["client_request_id"]) == 0 || len(entry.Extra["input_run_id"]) == 0 {
			continue
		}
		var id, run string
		var message struct {
			Role string `json:"role"`
		}
		_ = json.Unmarshal(entry.Message, &message)
		_ = json.Unmarshal(entry.Extra["client_request_id"], &id)
		_ = json.Unmarshal(entry.Extra["input_run_id"], &run)
		if entry.Kind == "message" && message.Role == "user" && id != "" && run != "" {
			consumed[id] = true
		}
	}
	for _, entry := range history.ActiveBranchEntries() {
		if entry.Kind != "context" {
			continue
		}
		var source struct {
			Key  string `json:"key"`
			Data struct {
				Origin         string         `json:"context_source"`
				ContributionID string         `json:"contribution_id"`
				RequestID      string         `json:"input_request_id"`
				State          map[string]any `json:"state"`
			} `json:"data"`
		}
		if json.Unmarshal(entry.Extra["source"], &source) != nil || source.Data.Origin != sourceID || !consumed[source.Data.RequestID] {
			continue
		}
		var data struct {
			Action string `json:"action"`
		}
		_ = json.Unmarshal(entry.Extra["data"], &data)
		if data.Action == "removed" {
			delete(result, source.Data.ContributionID)
		} else if source.Data.State != nil {
			result[source.Data.ContributionID] = source.Data.State
		}
	}
	return result
}
