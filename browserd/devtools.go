// devtools.go：把 Chrome 自带的 DevTools 前端（F12 那套调试界面）反向代理出去。
// 移植自 Roam(ttmux) backend/browser/devtools.go。
//
//	/cdp/*  →  http://127.0.0.1:9222/*
//
// httputil.ReverseProxy 自 Go 1.12 起原生支持 WebSocket 升级，HTTP 资源与
// CDP 帧通道一把代理即可。
package main

import (
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

const cdpPrefix = "/cdp"

var devtoolsProxy = newDevtoolsProxy()

func newDevtoolsProxy() *httputil.ReverseProxy {
	u, _ := url.Parse(CDPBase)
	p := httputil.NewSingleHostReverseProxy(u)
	base := p.Director
	p.Director = func(req *http.Request) {
		base(req)
		// Chrome 调试端口有 DNS-rebind 防护：Host 必须是 IP/localhost，否则 500。
		req.Host = u.Host
		// 去 Origin：Chrome 的 remote-allow-origins 校验仅在带 Origin 时生效；
		// 删掉它即按「非浏览器请求」放行。
		req.Header.Del("Origin")
		// 剥掉本代理前缀：/cdp/devtools/... → /devtools/...
		req.URL.Path = strings.TrimPrefix(req.URL.Path, cdpPrefix)
		if req.URL.Path == "" {
			req.URL.Path = "/"
		}
		req.URL.RawPath = ""
	}
	return p
}

// DevToolsProxy 把 /cdp/* 透传给 Chrome 调试端口（含 DevTools 前端与 CDP ws）。
func DevToolsProxy(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	if err := ensureChrome(); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	devtoolsProxy.ServeHTTP(w, r)
}
