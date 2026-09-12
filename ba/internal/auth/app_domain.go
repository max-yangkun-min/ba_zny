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

// isAppHost is the Go counterpart of host.app_domain.is_app_host.  The
// configured domain itself is not an app host; only a real subdomain is.
// IsAppHostRequest reports whether the request arrived on a published
// application subdomain rather than the platform's own host.
func IsAppHostRequest(r *http.Request) bool {
	return isAppHost(hostFromHeader(r.Host))
}

func isAppHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" {
		return false
	}
	for _, domain := range configuredAppDomainHosts() {
		if strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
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
