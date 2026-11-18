package server

import (
	"net/http"
	"net/url"
)

const (
	feedbackUserTokenHeader = "X-Blade-User-Token"
	// Mirrors the Python feedback limits: five images of at most 10MB each,
	// plus multipart framing. The runner also checks each image before upload.
	feedbackUploadLimit = int64(5*(10<<20) + (1 << 20))
)

// feedbackRunnerHandler is the one runner bridge that accepts a binary body.
// Platform API calls are JSON-only, but feedback attaches screenshots; the
// gateway verifies the run's session owner and user token, then forwards the
// untouched multipart body so the feedback API has a single upload path.
func feedbackRunnerHandler(next http.Handler, identity consoleIdentity, owner func(*http.Request, string, string) bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sessionID := r.URL.Query().Get("session_id")
		userID := r.URL.Query().Get("user_id")
		token := r.Header.Get(feedbackUserTokenHeader)
		if sessionID == "" || userID == "" || token == "" {
			writeJSONError(w, http.StatusBadRequest, "反馈请求无效")
			return
		}
		if r.ContentLength > feedbackUploadLimit {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "反馈内容过大")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, feedbackUploadLimit)

		request := r.Clone(r.Context())
		request.URL = &url.URL{Path: "/api/feedback"}
		request.RequestURI = ""
		request.Header = r.Header.Clone()
		request.Header.Set("Authorization", "Bearer "+token)
		request.Header.Del(feedbackUserTokenHeader)
		if identity == nil || !owner(r, sessionID, userID) {
			writeJSONError(w, http.StatusForbidden, "无权使用此会话的平台能力")
			return
		}
		user, _, err := identity(r.Context(), request)
		if err != nil || user != userID {
			writeJSONError(w, http.StatusForbidden, "平台凭据与会话身份不一致")
			return
		}

		response := &platformResponseWriter{header: http.Header{}}
		next.ServeHTTP(response, request)
		writePlatformResult(w, response)
	})
}
