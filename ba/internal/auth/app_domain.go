package auth

import (
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

var appDomainHostPattern = regexp.MustCompile(`^[a-z0-9.-]+$`)

var shortIDPattern = regexp.MustCompile(`^[0-9a-z]{8}$`)

var sandboxLabelPattern = regexp.MustCompile(`^([0-9]{1,5})-.+-test$`)

// WithoutAppDomainCookies returns a request suitable for the internal
// identity check.  A page served from a user-created app subdomain can be
// same-site with the platform and therefore send the platform cookie.  Such a
// request must authenticate with its explicit Bearer token (if any), not with
// the ambient platform cookie.  The original request is never mutated.
//
// The same applies to any cross-site or same-site browser subresource request
// (fetch, WebSocket, image): first-party pages are same-origin, and every
// cross-origin client (SDK embed, extension) sends a Bearer token.  Without
// this, a sandboxed MCP App page or another site could ride the cookie when a
// deployment sets SameSite=None, since CORS reflects the request Origin.
// Only GET/HEAD navigations keep the cookie so login callbacks still work; a
// cross-site form POST is a navigation too and must not carry it.
func WithoutAppDomainCookies(r *http.Request) *http.Request {
	if r == nil || !(isAppOriginToPlatform(r.Header.Get("Origin"), requestHost(r)) || isCrossSiteSubresource(r)) {
		return r
	}
	if r.Header.Get("Cookie") == "" {
		return r
	}
	clone := r.Clone(r.Context())
	clone.Header = r.Header.Clone()
	clone.Header.Del("Cookie")
	return clone
}

// isCrossSiteSubresource reads the browser-set Fetch Metadata headers.  Requests
// without them (non-browser clients, old browsers) are left unchanged.
//
// Chrome sends no Fetch Metadata on WebSocket handshakes, so an opaque origin
// ("null", e.g. a sandboxed MCP App iframe) is checked there instead.  A real
// first-party page never has a null Origin.  Comparing Origin with Host would
// also cover other sites, but proxies that rewrite Host would then break the
// platform's own WebSockets.
func isCrossSiteSubresource(r *http.Request) bool {
	if isWebSocketUpgrade(r) && r.Header.Get("Origin") == "null" {
		return true
	}
	site := strings.ToLower(r.Header.Get("Sec-Fetch-Site"))
	if site != "cross-site" && site != "same-site" {
		return false
	}
	navigate := strings.EqualFold(r.Header.Get("Sec-Fetch-Mode"), "navigate")
	return !navigate || (r.Method != http.MethodGet && r.Method != http.MethodHead)
}

// isWebSocketUpgrade matches the upgrader's token-list parsing, so a request
// that is upgraded is never missed here.
func isWebSocketUpgrade(r *http.Request) bool {
	for _, value := range r.Header.Values("Upgrade") {
		for _, token := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "websocket") {
				return true
			}
		}
	}
	return false
}

func requestHost(r *http.Request) string {
	if r == nil {
		return ""
	}
	if r.Host != "" {
		return r.Host
	}
	return r.Header.Get("Host")
}

func isAppOriginToPlatform(origin, targetHost string) bool {
	if !isAppAddress(origin) {
		return false
	}
	return !isAppAddress(targetHost)
}

func hostFromHeader(value string) string {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		raw = "//" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" {
		return ""
	}
	return strings.ToLower(parsed.Hostname())
}

// IsAppHostRequest reports whether the request arrived on a user-created
// application page (sandbox preview or published app) rather than on one of
// the platform's own hosts.
func IsAppHostRequest(r *http.Request) bool {
	return isAppAddress(r.Host)
}

func isAppAddress(value string) bool {
	if isAppHost(hostFromHeader(value)) {
		return true
	}
	if !strings.Contains(value, "://") {
		value = "//" + value
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Hostname() == "" {
		return false
	}
	port, err := strconv.Atoi(parsed.Port())
	return err == nil && port >= 21000 && port <= 25000
}

func isAppHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" {
		return false
	}
	label := host
	if index := strings.Index(label, "."); index >= 0 {
		label = label[:index]
	}
	if !isAppLabel(label) {
		return false
	}
	for _, domain := range configuredAppDomainHosts() {
		if strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
}

func isAppLabel(label string) bool {
	if match := sandboxLabelPattern.FindStringSubmatch(label); match != nil {
		if port, err := strconv.Atoi(match[1]); err == nil && port >= 1 && port <= 65535 {
			return true
		}
	}
	if index := strings.LastIndex(label, "-"); index >= 0 {
		label = label[index+1:]
	}
	return shortIDPattern.MatchString(label)
}

// HasPreviewDomain uses the same domain parser as application-origin checks.
func HasPreviewDomain() bool { return configuredDomainHost(os.Getenv("BLADE_APP_DOMAIN")) != "" }

func configuredAppDomainHosts() []string {
	primary := configuredDomainHost(os.Getenv("BLADE_APP_DOMAIN"))
	publishedRaw := strings.TrimSpace(os.Getenv("BLADE_PUBLISHED_APP_DOMAIN"))
	domains := make([]string, 0, 2)
	appendDomain := func(domain string) {
		if domain == "" {
			return
		}
		for _, existing := range domains {
			if existing == domain {
				return
			}
		}
		domains = append(domains, domain)
	}
	appendDomain(primary)
	if publishedRaw != "" {
		appendDomain(configuredDomainHost(publishedRaw))
	}
	return domains
}

func configuredDomainHost(raw string) string {
	raw = strings.ToLower(strings.TrimRight(strings.TrimSpace(raw), "/"))
	if raw == "" {
		return ""
	}
	parseValue := raw
	if !strings.Contains(parseValue, "://") {
		parseValue = "//" + parseValue
	}
	parsed, err := url.Parse(parseValue)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	if parsed.Scheme != "" && parsed.Scheme != "http" && parsed.Scheme != "https" {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" || !appDomainHostPattern.MatchString(host) {
		return ""
	}
	if port := parsed.Port(); port != "" {
		value, err := strconv.Atoi(port)
		if err != nil || value < 1 || value > 65535 {
			return ""
		}
	}
	host = strings.Trim(host, ".")
	if host == "" {
		return ""
	}
	return host
}
