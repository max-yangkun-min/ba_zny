package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"github.com/gorilla/websocket"
)

const browserPath = "/api/sessions/{session_id}/browser/"
const browserHealPending = "浏览器 token 自愈进行中，请重试"

type browserTarget struct {
	base    string
	headers http.Header
}
type browserProbeError struct {
	status int
	detail string
}

func (e *browserProbeError) Error() string { return e.detail }

type sessionBrowser struct {
	capability func(context.Context, string) (browserCapability, error)
	resolve    func(context.Context, string) (browserTarget, error)
	heal       func(context.Context, serverapi.Lookup) (serverapi.BrowserHealResult, error)
	http       *http.Client
	dialer     websocket.Dialer
}

// Allow browserd readiness plus the subsequent CDP operation during a cold start.
func newSessionBrowser() *sessionBrowser {
	return &sessionBrowser{http: &http.Client{Transport: sandboxcluster.NewHTTPTransport(), Timeout: 30 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, dialer: websocket.Dialer{HandshakeTimeout: 10 * time.Second}}
}

func (h *sessionBrowser) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	sid := r.PathValue("session_id")
	user, _ := auth.UserIDFromContext(r.Context())
	lookup := serverapi.Lookup{SessionID: sid, UserID: user}
	if strings.HasSuffix(r.URL.Path, "/browser/capability") {
		h.writeCapability(w, r, user)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/browser/stream") {
		h.stream(w, r, lookup)
		return
	}
	path := "/health"
	healDormant := false
	switch {
	case strings.HasSuffix(r.URL.Path, "/browser/health"):
	case strings.Contains(r.URL.Path, "/browser/manual-control/"):
		op := r.PathValue("op")
		if op != "start" && op != "stop" {
			h.probe(w, 404, "未知接管操作")
			return
		}
		q := url.Values{"session": {sid}}
		if controller, _ := queryValue(r, "controller"); controller != "" {
			q.Set("controller", controller)
		}
		path = "/manual-control/" + op + "?" + q.Encode()
	default:
		path = "/tabs"
		if tab := r.PathValue("tab_id"); tab != "" {
			path += "/" + url.PathEscape(tab)
		}
		if op := r.PathValue("op"); op != "" {
			switch op {
			case "activate", "reload", "back", "forward", "navigate":
			default:
				h.probe(w, 404, "未知标签页操作")
				return
			}
			path += "/" + op
		}
		path += "?" + url.Values{"session": {sid}}.Encode()
		healDormant = r.Method == http.MethodGet
	}
	var body []byte
	if r.Body != nil && r.Method == http.MethodPost && !strings.Contains(path, "/manual-control/") {
		var err error
		body, err = io.ReadAll(r.Body)
		if err != nil {
			h.probe(w, 400, "无法读取浏览器请求")
			return
		}
	}
	target, err := h.resolve(r.Context(), user)
	if err != nil {
		var probe *browserProbeError
		if healDormant && errors.As(err, &probe) && probe.status == 410 {
			outcome := h.recover(r.Context(), lookup)
			if outcome.TimedOut {
				h.probe(w, 503, browserHealPending)
				return
			}
			if outcome.Healed {
				target, err = h.resolve(r.Context(), user)
			}
		}
		if err != nil {
			h.resolveFailure(w, err)
			return
		}
	}
	response, err := h.request(r.Context(), target, r.Method, path, body)
	if err != nil {
		h.probe(w, 502, "browserd 不可达")
		return
	}
	if response.status == 403 {
		if disabled := browserResponseDisabled(response.body); disabled != nil {
			writeBrowserDisabled(w, disabled)
			return
		}
	}
	if (response.status == 401 || response.status == 403) && browserTokenRejected(response.body) {
		outcome := h.recover(r.Context(), lookup)
		if outcome.TimedOut {
			h.probe(w, 503, browserHealPending)
			return
		}
		if outcome.Healed {
			target, err = h.resolve(r.Context(), user)
			if err != nil {
				h.resolveFailure(w, err)
				return
			}
			response, err = h.request(r.Context(), target, r.Method, path, body)
			if err != nil {
				h.probe(w, 502, "browserd 不可达")
				return
			}
		}
	}
	if response.status == 403 && strings.Contains(string(response.body), "browser_use_denied") {
		h.probe(w, 403, "当前账号未开通平台浏览器，请联系管理员开通")
		return
	}
	if response.status == 503 && (strings.Contains(string(response.body), "browser_authorization_unavailable") || strings.Contains(string(response.body), "browser_runtime_binding_unavailable")) {
		h.probe(w, 503, "平台浏览器资格暂时无法确认，请稍后重试；无需重建沙盒")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", response.media)
	w.WriteHeader(response.status)
	_, _ = w.Write(response.body)
}

type browserResponse struct {
	status int
	media  string
	body   []byte
}

func (h *sessionBrowser) request(ctx context.Context, target browserTarget, method, path string, body []byte) (browserResponse, error) {
	req, err := http.NewRequestWithContext(ctx, method, target.base+path, bytes.NewReader(body))
	if err != nil {
		return browserResponse{}, err
	}
	req.Header = target.headers.Clone()
	response, err := h.http.Do(req)
	if err != nil {
		return browserResponse{}, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	media := response.Header.Get("Content-Type")
	if media == "" {
		media = "application/json"
	}
	return browserResponse{response.StatusCode, media, data}, err
}
func browserTokenRejected(body []byte) bool {
	var envelope map[string]json.RawMessage
	if json.Unmarshal(body, &envelope) != nil {
		return true
	}
	_, business := envelope["error"]
	return !business
}
func (h *sessionBrowser) recover(ctx context.Context, lookup serverapi.Lookup) serverapi.BrowserHealResult {
	if h.capability != nil {
		policy, err := h.capability(ctx, lookup.UserID)
		if err != nil || !policy.Enabled {
			return serverapi.BrowserHealResult{}
		}
	}
	outcome, err := h.heal(ctx, lookup)
	if errors.Is(err, context.DeadlineExceeded) {
		outcome.TimedOut = true
	}
	return outcome
}
func (h *sessionBrowser) resolveFailure(w http.ResponseWriter, err error) {
	var disabled *browserDisabledError
	if errors.As(err, &disabled) {
		writeBrowserDisabled(w, disabled)
		return
	}
	var probe *browserProbeError
	if errors.As(err, &probe) {
		h.probe(w, probe.status, probe.detail)
		return
	}
	h.probe(w, 503, "无法查询沙盒容器")
}
func (h *sessionBrowser) probe(w http.ResponseWriter, status int, detail string) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSONError(w, status, detail)
}

func browserResponseDisabled(body []byte) *browserDisabledError {
	var wire struct {
		Code   string `json:"code"`
		Source string `json:"source"`
		Error  struct {
			Code   string `json:"code"`
			Source string `json:"source"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &wire) != nil {
		return nil
	}
	if wire.Code == "BROWSER_DISABLED" {
		return &browserDisabledError{Source: wire.Source}
	}
	if wire.Error.Code == "BROWSER_DISABLED" {
		return &browserDisabledError{Source: wire.Error.Source}
	}
	return nil
}
