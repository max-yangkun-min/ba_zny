package server

import (
	"encoding/json"
	"io"
	"net/http"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const approvalCancelPath = approvalsPath + "/cancel-execution"

func (h *actionApprovalHandler) cancelExecution(w http.ResponseWriter, r *http.Request) {
	owner, _, e := h.identity(r.Context(), r)
	if e != nil {
		auth.WriteAuthFailure(w, e)
		return
	}
	if !backendCredential(r, h.key) {
		writeJSONError(w, 403, "沙盒凭证不能取消确认动作")
		return
	}
	var input struct {
		Session   string `json:"session"`
		Execution string `json:"execution"`
	}

	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(new(any)) != io.EOF {
		writeJSONError(w, 422, "确认参数无效")
		return
	}
	if r.URL.Path == approvalCancelPath {
		var actual string
		if e = h.store.DB.QueryRowContext(r.Context(), "SELECT user_id FROM sessions WHERE id="+sqlBind(h.store.Postgres, 1), input.Session).Scan(&actual); e != nil || actual != owner {
			writeJSONError(w, 403, "只能取消本人的任务动作")
			return
		}
		if e = h.store.CancelExecution(r.Context(), owner, input.Session, input.Execution); e != nil {
			writeJSONError(w, 409, "取消确认动作失败")
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
}
