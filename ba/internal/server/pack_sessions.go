package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

const packSessionCreatePath = "/api/packs/{name}/sessions"
const packSessionStatusPath = "/api/packs/{name}/sessions/{session_id}/status"

func (s *packEventService) createSession(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	var input *struct {
		Tag       *string `json:"tag"`
		Title     *string `json:"title"`
		RequestID *string `json:"request_id"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || input == nil || decoder.Decode(new(any)) != io.EOF {
		writeSearchProblem(w, http.StatusBadRequest, "新建对话的参数无效")
		return
	}
	var tag string
	if input.Tag != nil {
		tag = *input.Tag
		if strings.TrimSpace(tag) == "" || utf8.RuneCountInString(tag) > 256 || strings.ContainsRune(tag, 0) {
			writeSearchProblem(w, http.StatusBadRequest, "对话标签无效")
			return
		}
	}
	var requestID string
	if input.RequestID != nil {
		requestID = *input.RequestID
		if strings.TrimSpace(requestID) == "" || utf8.RuneCountInString(requestID) > 128 || strings.ContainsRune(requestID, 0) {
			writeSearchProblem(w, http.StatusBadRequest, "请求标记无效")
			return
		}
	}
	title := "新建对话"
	if input.Title != nil {
		title = strings.TrimSpace(*input.Title)
		if title == "" || utf8.RuneCountInString(title) > 512 || strings.ContainsRune(title, 0) {
			writeSearchProblem(w, http.StatusBadRequest, "对话名称无效")
			return
		}
	}
	sid, err := s.store.CreateSession(r.Context(), user, r.PathValue("name"), tag, title, requestID, s.create)
	if err != nil {
		writePackSessionError(w, err)
		return
	}
	writeSearchJSON(w, http.StatusOK, map[string]string{"session_id": sid})
}

func (s *packEventService) sessionStatus(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	sid := r.PathValue("session_id")
	session, err := s.store.OwnedSession(r.Context(), user, r.PathValue("name"), sid)
	if err != nil {
		writePackSessionError(w, err)
		return
	}
	history, err := s.history(r.Context(), sid)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		writePackSessionError(w, err)
		return
	}
	status := session.Status
	if control := sessions.ActiveBusinessRun(history); control != nil {
		status = sessions.BusinessRunStatus(*control)
	}
	state := "idle"
	switch status {
	case "running", "streaming":
		state = "running"
	case "waiting_for_input":
		state = "waiting_input"
	}
	reply, err := sessions.LatestReplyAt(s.workspace, sid, history, 500)
	if err != nil {
		writePackSessionError(w, err)
		return
	}
	tag := session.Tag
	if strings.HasPrefix(tag, "private:") {
		tag = ""
	}
	writeSearchJSON(w, http.StatusOK, struct {
		Tag       string                 `json:"tag,omitempty"`
		State     string                 `json:"state"`
		Title     string                 `json:"title"`
		LastReply *sessions.ReplySummary `json:"last_reply,omitempty"`
	}{tag, state, session.Title, reply})
}
