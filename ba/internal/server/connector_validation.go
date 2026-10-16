package server

import (
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"net/http"
)

const connectorPackageValidationPath = "/api/connectors:validate-package"

func (h *connectorHandler) validatePackage(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity) {
	var input struct {
		Directory string `json:"directory"`
		Name      string `json:"name"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || h.store.Local == nil {
		writeJSONError(w, 422, "连接器暂存信息无效")
		return
	}
	item, err := h.store.Local.ValidateStaged(r.Context(), id.UserID, input.Directory, input.Name)
	if err != nil {
		writeJSONError(w, 422, "连接器声明不能用于当前运行时，请检查格式")
		return
	}
	contract, err := pluginconfig.LoadConnectorContract(item.Root)
	if err != nil || contract.HasScope("global") {
		writeJSONError(w, 422, "连接器需要有效的个人配置声明")
		return
	}
	writeUserJSON(w, 200, map[string]any{"valid": true})
}
