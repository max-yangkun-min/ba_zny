package server

import (
	"encoding/json"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"net/http"
)

const fallbackEmailConfigPath = "/api/admin/fallback-email"

func (h *connectorHandler) emailConfiguration(w http.ResponseWriter, r *http.Request, user string, claims *bladeauth.Claims) {
	if h.config.admin == nil {
		writeJSONError(w, 403, "仅管理员可以配置平台邮箱")
		return
	}
	allowed, e := h.config.admin.admin(r.Context(), user, claims)
	if h.email == nil || h.config.admin == nil || e != nil || !allowed {
		writeJSONError(w, 403, "仅管理员可以配置平台邮箱")
		return
	}
	if r.Method == http.MethodPut {
		var input struct {
			Enabled bool    `json:"enabled"`
			APIKey  *string `json:"api_key"`
		}
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
		d.DisallowUnknownFields()
		if d.Decode(&input) != nil {
			writeJSONError(w, 422, "配置无效")
			return
		}
		c, e := h.email.Configure(r.Context(), input.Enabled, input.APIKey)
		if e != nil {
			writeJSONError(w, 422, e.Error())
			return
		}
		writeUserJSON(w, 200, c)
		return
	}
	c, e := h.email.Configuration(r.Context())
	if e != nil {
		configFailure(w, e)
		return
	}
	writeUserJSON(w, 200, c)
}
