package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
)

type runnerPlatformRequestKey struct{}

func newRunnerPlatformRouter(table []route, pythonBase string, sharingDisabled bool) (http.Handler, error) {
	target, err := url.Parse(pythonBase)
	if err != nil || target.Scheme == "" || target.Host == "" {
		return nil, errors.New("invalid runner platform upstream")
	}
	return routerWithSessionAdmission(table, newCORSStrippingReverseProxy(target), sharingDisabled), nil
}

func platformAPIHandler(next http.Handler, identity consoleIdentity, owner func(*http.Request, string, string) bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input platformtools.APIRequest
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
		dec.DisallowUnknownFields()
		if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF || !platformtools.AllowedAPI(input.Method, input.Path) || input.Token == "" {
			writeJSONError(w, 400, "平台请求无效")
			return
		}
		request, err := input.HTTPRequest()
		if err != nil {
			writeJSONError(w, 400, "平台请求无效")
			return
		}
		request = request.WithContext(r.Context())
		request.Header.Set("Authorization", "Bearer "+input.Token)
		request.Header.Set("Content-Type", "application/json")
		if identity == nil || !owner(r, input.SessionID, input.UserID) {
			writeJSONError(w, 403, "无权使用此会话的平台能力")
			return
		}
		user, _, err := identity(r.Context(), request)
		if err != nil || user != input.UserID {
			writeJSONError(w, 403, "平台凭据与会话身份不一致")
			return
		}
		response := &platformResponseWriter{header: http.Header{}}
		next.ServeHTTP(response, request.WithContext(context.WithValue(request.Context(), runnerPlatformRequestKey{}, true)))
		writePlatformResult(w, response)
	})
}

// writePlatformResult keeps the platform response shape consistent for every
// runner bridge: the runner receives the upstream status next to the body.
func writePlatformResult(w http.ResponseWriter, response *platformResponseWriter) {
	if response.overflow {
		writeJSONError(w, 502, "平台结果过大，请缩小查询范围")
		return
	}
	if response.status == 0 {
		response.status = 200
	}
	body := response.body.Bytes()
	if len(body) == 0 {
		body = []byte(`{}`)
	}
	if !json.Valid(body) {
		body, _ = json.Marshal(map[string]string{"detail": "平台返回非 JSON 结果"})
		if response.status < 400 {
			response.status = 502
		}
	}
	writeUserJSON(w, 200, platformtools.APIResponse{Status: response.status, Body: body})
}

type platformResponseWriter struct {
	header   http.Header
	status   int
	body     bytes.Buffer
	overflow bool
}

func (w *platformResponseWriter) Header() http.Header { return w.header }
func (w *platformResponseWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}
func (w *platformResponseWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	if w.body.Len()+len(data) > 2<<20 {
		w.overflow = true
		return 0, errors.New("platform output too large")
	}
	return w.body.Write(data)
}
