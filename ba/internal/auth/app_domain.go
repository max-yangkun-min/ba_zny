package auth

import (
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// appDomainHostPattern intentionally follows the Python app-domain parser.
// Invalid configuration must not broaden the set of hosts treated as an app.
var appDomainHostPattern = regexp.MustCompile(`^[a-z0-9.-]+$`)

// shortIDPattern mirrors host.app_domain.SHORT_ID_LENGTH / SHORT_ID_ALPHABET:
// the 8-char base36 id that published application hostnames end with.
var shortIDPattern = regexp.MustCompile(`^[0-9a-z]{8}$`)

// sandboxLabelPattern matches the leftmost label of a sandbox preview hostname
// ({port}-{session_id}-test).  Matching the port too keeps a platform staging
// host such as agent-test out; it mirrors the nginx server_name regex and
// host.app_domain.sandbox_port_from_host.
var sandboxLabelPattern = regexp.MustCompile(`^([0-9]{1,5})-.+-test$`)

// WithoutAppDomainCookies returns a request suitable for the internal
// identity check.  A page served from a user-created app subdomain can be
// same-site with the platform and therefore send the platform cookie.  Such a
// request must authenticate with its explicit Bearer token (if any), not with
// the ambient platform cookie.  The original request is never mutated.
func WithoutAppDomainCookies(r *http.Request) *http.Request {
	if r == nil || !isAppOriginToPlatform(r.Header.Get("Origin"), requestHost(r)) {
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
	originHost := hostFromHeader(origin)
	if !isAppHost(originHost) {
		return false
	}
	return !isAppHost(hostFromHeader(targetHost))
}

// hostFromHeader accepts either an Origin URL or a Host header and returns
// only its hostname.  Parse failures are deliberately fail-closed.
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
	return isAppHost(hostFromHeader(r.Host))
}

// isAppHost is the Go counterpart of host.app_domain.is_app_host.  The
// configured domain itself is not an app host; only a real subdomain whose
// leftmost label has the shape the platform generates for an application is.
// Platform services (agent, hub, os, oauth, ...) may share the app domain:
// their labels do not have that shape, so they keep working as platform hosts.
func isAppHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" {
		return false
	}
	// nginx routes to the app proxies by the leftmost label; match on the same.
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

// isAppLabel reports whether the leftmost label could have been produced by
// sandbox_port_url ({port}-{session_id}-test) or published_app_url
// ({product_name}-{short_id} / {short_id}).  A published app is routed by the
// last "-" segment only, so that is the segment checked here.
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
		// An explicitly malformed published domain is disabled; it must not
		// hide a valid primary preview domain.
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
