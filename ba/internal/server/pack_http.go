package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

const packHTTPPath = "/api/packs/{name}/http"
const miniappSecretsPath = "/api/admin/miniapps/{name}/secrets"
const maxHTTPBody = 256 << 10
const maxHTTPResponse = 2 << 20

type packHTTPHandler struct {
	transport   http.RoundTripper
	store       *pack.Store
	secrets     *pluginconfig.Store
	auth        *auth.Client
	mu          sync.Mutex
	limits      map[[2]string]httpLimit
	lastCleanup time.Time
}
type httpLimit struct {
	start time.Time
	count int
}

func (h *packHTTPHandler) quota(user, name string, consume bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	// Sweep expired members at most once a minute, never for every request.
	if now.Sub(h.lastCleanup) >= time.Minute {
		for key, v := range h.limits {
			if now.Sub(v.start) >= time.Minute {
				delete(h.limits, key)
			}
		}
		h.lastCleanup = now
	}
	key := [2]string{user, name}
	v := h.limits[key]
	if now.Sub(v.start) >= time.Minute {
		v = httpLimit{}
	}
	if v.count >= 60 {
		return false
	}
	if consume {
		if h.limits == nil {
			h.limits = map[[2]string]httpLimit{}
		}
		if v.count == 0 {
			v.start = now
		}
		v.count++
		h.limits[key] = v
	}
	return true
}
func (h *packHTTPHandler) admit(user, name string) bool { return h.quota(user, name, true) }
func blockedHTTPIP(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if addr.IsLoopback() || addr.IsUnspecified() {
		return true
	}
	// IPv4-compatible IPv6 addresses are not covered by Addr.Unmap.
	if addr.Is6() {
		b := addr.As16()
		if bytes.Equal(b[:12], make([]byte, 12)) {
			addr = netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
		}
	}
	return addr.IsLoopback() || addr.IsUnspecified() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr == netip.MustParseAddr("100.100.100.200") || addr == netip.MustParseAddr("fd00:ec2::254")
}
func safeHTTPDial(lookup func(context.Context, string) ([]net.IPAddr, error), dial func(context.Context, string, string) (net.Conn, error)) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if strings.EqualFold(strings.TrimSuffix(host, "."), "localhost") {
			return nil, fmt.Errorf("不能请求回环地址")
		}
		ips, err := lookup(ctx, host)
		if err != nil {
			return nil, fmt.Errorf("无法解析外部地址")
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("无法解析外部地址")
		}
		for _, ip := range ips {
			if blockedHTTPIP(ip.IP) {
				return nil, fmt.Errorf("不能请求回环、未指定或链路本地地址")
			}
		}
		var last error
		for _, ip := range ips {
			var conn net.Conn
			conn, last = dial(ctx, network, net.JoinHostPort(ip.IP.String(), port))
			if last == nil {
				return conn, nil
			}
		}
		return nil, last
	}
}
func (h *packHTTPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(h.auth, http.HandlerFunc(h.serve)).ServeHTTP(w, r)
}
func (h *packHTTPHandler) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	user, _ := auth.UserIDFromContext(r.Context())
	name := r.PathValue("name")
	if !h.quota(user, name, false) {
		writeSearchProblem(w, 429, "调用太频繁，请稍后再试")
		return
	}
	p, active, err := h.store.MiniappHTTPActivation(r.Context(), h.store.DB, user, name)
	if err != nil {
		writeSearchProblem(w, 500, "小程序暂时无法使用")
		return
	}
	if !active || !slices.Contains(p.Manifest.Permissions, "http") {
		writeSearchProblem(w, 403, "这个小程序没有使用该接口的权限或当前不可用")
		return
	}
	if !h.admit(user, name) {
		writeSearchProblem(w, 429, "调用太频繁，请稍后再试")
		return
	}

	var in struct {
		Method  string            `json:"method"`
		URL     string            `json:"url"`
		Query   map[string]any    `json:"query"`
		Headers map[string]string `json:"headers"`
		Body    json.RawMessage   `json:"body"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxHTTPBody))
	dec.DisallowUnknownFields()
	if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
		writeSearchProblem(w, 400, "外部请求内容无效或超过 256 KiB")
		return
	}
	u, err := pack.ParseHTTPURL(in.URL)
	if err != nil {
		writeSearchProblem(w, 400, err.Error())
		return
	}
	var rule *pack.HTTPRule
	for _, candidate := range p.Manifest.HTTP {
		if candidate.Matches(in.Method, u) {
			rule = &candidate
			break
		}
	}
	if rule == nil {
		writeSearchProblem(w, 403, "外部地址或方法未在小程序中声明")
		return
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		writeSearchProblem(w, 400, "查询参数无效")
		return
	}
	for k, v := range in.Query {
		switch v := v.(type) {
		case string:
			query.Set(k, v)
		case bool:
			query.Set(k, strconv.FormatBool(v))
		case float64:
			query.Set(k, strconv.FormatFloat(v, 'g', -1, 64))
		default:
			writeSearchProblem(w, 400, "查询参数无效")
			return
		}
	}
	u.RawQuery = query.Encode()
	body := ""
	if len(in.Body) > 0 {
		if json.Unmarshal(in.Body, &body) != nil {
			body = string(in.Body)
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, in.Method, u.String(), strings.NewReader(body))
	if err != nil {
		writeSearchProblem(w, 400, "外部请求无效")
		return
	}
	for k, v := range in.Headers {
		reserved := false
		for fixed := range rule.Headers {
			reserved = reserved || strings.EqualFold(k, fixed)
		}
		if !pack.AllowedHTTPHeader(k) || reserved || strings.ContainsAny(v, "\r\n") {
			writeSearchProblem(w, 403, "页面不能设置此请求头")
			return
		}
		req.Header.Set(k, v)
	}
	secrets := map[string]string{}
	for _, key := range pack.SecretNames([]pack.HTTPRule{*rule}) {
		if h.secrets == nil {
			writeSearchProblem(w, 503, "密钥服务暂时不可用")
			return
		}
		credential, readErr := h.secrets.MiniappSecret(ctx, name, key)
		err = readErr
		if err == nil && credential.Status([]string{pack.HTTPOrigin(u)}) == "changed" {
			writeSearchProblem(w, 400, "小程序的访问地址变了，需要管理员重新填写 "+key)
			return
		}
		secrets[key] = credential.Value
		if err != nil {
			writeSearchProblem(w, 503, "密钥服务暂时不可用")
			return
		}
	}
	for k, v := range rule.Headers {
		value, e := pack.ResolveHTTPHeader(v, secrets)
		if e != nil {
			writeSearchProblem(w, 400, e.Error())
			return
		}
		req.Header.Set(k, value)
	}
	transport := &http.Transport{DialContext: safeHTTPDial(net.DefaultResolver.LookupIPAddr, (&net.Dialer{Timeout: 10 * time.Second}).DialContext), TLSHandshakeTimeout: 10 * time.Second, DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if h.transport != nil {
		client.Transport = h.transport
	}
	response, err := client.Do(req)
	if err != nil {
		writeSearchProblem(w, 502, "外部请求失败：地址被拒绝、连接失败或超时")
		return
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxHTTPResponse+1))
	if err != nil {
		writeSearchProblem(w, 502, "无法读取外部响应")
		return
	}
	if len(raw) > maxHTTPResponse {
		writeSearchProblem(w, 502, "外部响应超过 2 MiB")
		return
	}

	contentType := response.Header.Get("Content-Type")
	for _, value := range secrets {
		if value != "" && (bytes.Contains(raw, []byte(value)) || strings.Contains(contentType, value)) {
			writeSearchProblem(w, 502, "上游返回内容包含密钥，已拦截")
			return
		}
	}
	var data any
	if json.Unmarshal(raw, &data) != nil {
		data = string(raw)
	} else {
		// Compare the standard JSON representation so escaped input cannot become
		// an exposed credential after decoding. Do not rewrite any business fields.
		canonical, _ := json.Marshal(data)
		for _, value := range secrets {
			if value == "" {
				continue
			}
			quoted, _ := json.Marshal(value)
			if bytes.Contains(canonical, quoted[1:len(quoted)-1]) {
				writeSearchProblem(w, 502, "上游返回内容包含密钥，已拦截")
				return
			}
		}
	}
	writeSearchJSON(w, 200, map[string]any{"status": response.StatusCode, "headers": map[string]string{"content-type": contentType}, "data": data})
}
