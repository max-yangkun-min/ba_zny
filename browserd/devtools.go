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
	if err := ensureChrome(r.Context()); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	devtoolsProxy.ServeHTTP(w, r)
}
