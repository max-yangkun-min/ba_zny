package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/gorilla/websocket"
)

func browserStreamURL(base string, request *url.URL) string {
	query := request.Query()
	query.Del("session")
	query.Del("token")
	for key, values := range query {
		kept := values[:0]
		for _, value := range values {
			if value != "" {
				kept = append(kept, value)
			}
		}
		if len(kept) == 0 {
			delete(query, key)
		} else {
			query[key] = kept
		}
	}
	base = strings.TrimPrefix(base, "http://")
	scheme := "ws://"
	if strings.HasPrefix(base, "https://") {
		base = strings.TrimPrefix(base, "https://")
		scheme = "wss://"
	}
	tail := query.Encode()
	if tail != "" {
		tail += "&"
	}
	return scheme + base + "/stream?" + tail
}
func (h *sessionBrowser) stream(w http.ResponseWriter, r *http.Request, lookup serverapi.Lookup) {
	target, err := h.resolve(r.Context(), lookup.UserID)
	upgrader := websocket.Upgrader{HandshakeTimeout: 10 * time.Second, CheckOrigin: func(*http.Request) bool { return true }}
	if err != nil {
		var disabled *browserDisabledError
		if errors.As(err, &disabled) {
			writeBrowserDisabled(w, disabled)
			return
		}
		var probe *browserProbeError
		if errors.As(err, &probe) && probe.status != 410 {
			h.resolveFailure(w, err)
			return
		}
		outcome := h.recover(r.Context(), lookup)
		if !outcome.Healed {
			if outcome.TimedOut {
				if conn, upgradeErr := upgrader.Upgrade(w, r, nil); upgradeErr == nil {
					closeBrowserStream(conn, 1013, browserHealPending)
				}
			} else {
				h.probe(w, 403, err.Error())
			}
			return
		}
		target, err = h.resolve(r.Context(), lookup.UserID)
		if err != nil {
			h.probe(w, 403, err.Error())
			return
		}
	}
	client, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer client.Close()
	connect := func(target browserTarget) (*websocket.Conn, error) {
		address := browserStreamURL(target.base, r.URL) + url.Values{"session": {lookup.SessionID}}.Encode()
		upstream, response, err := h.dialer.DialContext(r.Context(), address, target.headers)
		var rejection []byte
		if response != nil && response.Body != nil {
			rejection, _ = io.ReadAll(io.LimitReader(response.Body, 4096))
			response.Body.Close()
		}
		if response != nil && (strings.Contains(string(rejection), "browser_use_denied") || strings.Contains(string(rejection), "browser_authorization_unavailable") || strings.Contains(string(rejection), "browser_runtime_binding_unavailable")) {
			return nil, &browserProbeError{response.StatusCode, "平台浏览器未开通或资格暂时无法确认，请稍后重试；无需重建沙盒"}
		}
		return upstream, err
	}
	upstream, err := connect(target)
	if err != nil {
		var probe *browserProbeError
		if errors.As(err, &probe) {
			code := 1013
			if probe.status == 403 {
				code = 1008
			}
			closeBrowserStream(client, code, probe.detail)
			return
		}
		outcome := h.recover(r.Context(), lookup)
		if outcome.TimedOut {
			closeBrowserStream(client, 1013, browserHealPending)
			return
		}
		if outcome.Healed {
			target, err = h.resolve(r.Context(), lookup.UserID)
			if err == nil {
				upstream, err = connect(target)
			}
		}
		if err != nil {
			closeBrowserStream(client, 1011, "browserd 连接失败")
			return
		}
	}
	pumpBrowserStream(r.Context(), client, upstream)
}
func closeBrowserStream(conn *websocket.Conn, code int, reason string) {
	_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = conn.Close()
}
func pumpBrowserStream(ctx context.Context, client, upstream *websocket.Conn) {
	defer client.Close()
	defer upstream.Close()
	done := make(chan struct{}, 2)
	copyMessages := func(to, from *websocket.Conn) {
		defer func() { done <- struct{}{} }()
		for {
			kind, message, err := from.ReadMessage()
			if err != nil {
				if closed, ok := err.(*websocket.CloseError); ok && closed.Code != 1006 && closed.Code != 1005 {
					_ = to.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(closed.Code, closed.Text), time.Now().Add(time.Second))
				}
				return
			}
			if err = to.WriteMessage(kind, message); err != nil {
				return
			}
		}
	}
	go copyMessages(upstream, client)
	go copyMessages(client, upstream)
	select {
	case <-done:
		client.Close()
		upstream.Close()
		<-done
	case <-ctx.Done():
		client.Close()
		upstream.Close()
		<-done
		<-done
	}
}
