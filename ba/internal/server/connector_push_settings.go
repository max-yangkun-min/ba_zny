package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

const connectorPushSettingsPath = "/api/connectors/{name}/push-settings"

func pushSettingsUnavailable(w http.ResponseWriter) {
	writeUserJSON(w, http.StatusOK, map[string]any{"available": false, "reason": managedconnectors.ErrPushSettingsUnavailable.Error()})
}

func (h *connectorHandler) pushSettings(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, subject string) {
	if r.Method != http.MethodGet && r.Method != http.MethodPut {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	name := r.PathValue("name")
	broker := h.managed[name]
	if broker == nil || !broker.SuperWork.Configured() {
		pushSettingsUnavailable(w)
		return
	}
	_, _, pkg, err := h.packageFor(r, id, name)
	if err != nil || !h.managedPackage(pkg, name) {
		pushSettingsUnavailable(w)
		return
	}
	var changes map[string]any
	if r.Method == http.MethodPut {
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		if decoder.Decode(&changes) != nil || changes == nil || decoder.Decode(new(any)) != io.EOF {
			writeJSONError(w, 400, "推送频率设置无效，请重新选择")
			return
		}
	}
	view, err := broker.PushSettings(r.Context(), id, func() (string, error) { return h.managedPAT(r, subject) }, r.Method, changes, r.URL.Query().Get("expected_connection_id"))
	if errors.Is(err, managedconnectors.ErrPushSettingsUnavailable) {
		pushSettingsUnavailable(w)
		return
	}
	if err != nil {
		managedFailure(w, err)
		return
	}
	writeUserJSON(w, 200, view)
}
