package pack

import (
	"fmt"
	"net"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode"

	"golang.org/x/net/idna"
)

type HTTPRule struct {
	URL     string            `json:"url"`
	Methods []string          `json:"methods"`
	Headers map[string]string `json:"headers,omitempty"`
}

var secretPattern = regexp.MustCompile(`\{\{secret:([A-Za-z_][A-Za-z0-9_]{0,63})\}\}`)

func SecretNames(rules []HTTPRule) []string {
	names := []string{}
	for _, rule := range rules {
		for _, value := range rule.Headers {
			for _, match := range secretPattern.FindAllStringSubmatch(value, -1) {
				if !slices.Contains(names, match[1]) {
					names = append(names, match[1])
				}
			}
		}
	}
	sort.Strings(names)
	return names
}

// ParseHTTPURL excludes path aliases that upstream servers may normalize.
func ParseHTTPURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.Opaque != "" || strings.ContainsAny(u.Host, "*%\\") || strings.ContainsFunc(raw, unicode.IsControl) {
		return nil, fmt.Errorf("外部地址无效")
	}
	host := u.Hostname()
	if net.ParseIP(host) == nil {
		host, err = idna.Lookup.ToASCII(host)
	}
	if err != nil {
		return nil, fmt.Errorf("外部主机无效")
	}
	host = strings.ToLower(host)
	if u.Port() != "" {
		u.Host = net.JoinHostPort(host, u.Port())
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	p := u.Path
	if strings.ContainsAny(p, "\\*;") || strings.Contains(p, "//") {
		return nil, fmt.Errorf("外部地址路径无效")
	}
	for _, part := range strings.Split(p, "/") {
		if part == "." || part == ".." {
			return nil, fmt.Errorf("外部地址路径无效")
		}
	}
	// Reject encoded separators and nested escaping to avoid upstream decoding aliases.
	if strings.Contains(strings.ToLower(u.EscapedPath()), "%2e") || strings.Contains(strings.ToLower(u.EscapedPath()), "%2f") || strings.Contains(strings.ToLower(u.EscapedPath()), "%5c") || strings.Contains(strings.ToLower(u.EscapedPath()), "%25") {
		return nil, fmt.Errorf("外部地址路径无效")
	}
	return u, nil
}
func httpPort(u *url.URL) string {
	if u.Port() != "" {
		return u.Port()
	}
	if u.Scheme == "https" {
		return "443"
	}
	return "80"
}
func (r HTTPRule) Matches(method string, u *url.URL) bool {
	base, e := ParseHTTPURL(strings.TrimSuffix(r.URL, "*"))
	if e != nil {
		return false
	}
	if base.Scheme != u.Scheme || base.Hostname() != u.Hostname() || httpPort(base) != httpPort(u) || !slices.Contains(r.Methods, method) {
		return false
	}
	path, basePath := u.Path, base.Path
	if path == "" {
		path = "/"
	}
	if basePath == "" {
		basePath = "/"
	}
	if strings.HasSuffix(r.URL, "*") {
		return strings.HasPrefix(path, basePath)
	}
	return path == basePath
}

// Page headers are a small explicit list; fixed administrator headers may
// additionally carry authorization or an X-Api-Key secret.
func AllowedHTTPHeader(name string) bool {
	return slices.Contains([]string{"accept", "accept-language", "content-type"}, strings.ToLower(name))
}
func allowedFixedHTTPHeader(name string) bool {
	return AllowedHTTPHeader(name) || slices.Contains([]string{"authorization", "x-api-key"}, strings.ToLower(name))
}
func HTTPOrigin(u *url.URL) string {
	return u.Scheme + "://" + net.JoinHostPort(u.Hostname(), httpPort(u))
}
func SecretOrigins(rules []HTTPRule, name string) []string {
	origins := []string{}
	for _, r := range rules {
		if !slices.Contains(SecretNames([]HTTPRule{r}), name) {
			continue
		}
		u, err := ParseHTTPURL(strings.TrimSuffix(r.URL, "*"))
		if err != nil {
			continue
		}
		origin := HTTPOrigin(u)
		if !slices.Contains(origins, origin) {
			origins = append(origins, origin)
		}
	}
	sort.Strings(origins)
	return origins
}
func sensitiveHTTPHeader(name string) bool {
	name = strings.ToLower(name)
	return name == "cookie" || strings.Contains(name, "key") || strings.Contains(name, "token") || strings.Contains(name, "auth") || strings.Contains(name, "secret")
}
func secretHTTPHeaderValue(value string) bool {
	for _, prefix := range []string{"Bearer ", "Basic ", "Token "} {
		if strings.HasPrefix(strings.ToLower(value), strings.ToLower(prefix)) {
			value = value[len(prefix):]
			break
		}
	}
	return secretPattern.MatchString(value) && secretPattern.ReplaceAllString(value, "") == ""
}
func (m Manifest) validateHTTP() error {
	if len(m.HTTP) == 0 {
		return nil
	}
	if m.Kind != "miniapp" || !slices.Contains(m.Permissions, "http") {
		return fmt.Errorf("外部请求需要小程序声明 http 权限")
	}
	if len(m.HTTP) > 32 {
		return fmt.Errorf("外部地址最多声明 32 条")
	}
	for _, r := range m.HTTP {
		u, err := ParseHTTPURL(strings.TrimSuffix(r.URL, "*"))
		if err != nil || u.RawQuery != "" || strings.HasSuffix(r.URL, "*") && u.Path == "" || strings.Count(r.URL, "*") > 1 || strings.Contains(r.URL, "*") && !strings.HasSuffix(r.URL, "*") {
			return fmt.Errorf("外部地址规则无效: %s", r.URL)
		}
		if len(r.Methods) == 0 {
			return fmt.Errorf("请声明外部请求方法")
		}
		for _, method := range r.Methods {
			if !slices.Contains([]string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}, method) {
				return fmt.Errorf("外部请求方法无效: %s", method)
			}
		}
		seen := map[string]bool{}
		for name, value := range r.Headers {
			key := strings.ToLower(name)
			if sensitiveHTTPHeader(name) && !secretHTTPHeaderValue(value) {
				return fmt.Errorf("敏感请求头 %s 须只使用 {{secret:NAME}} 占位，可加 Bearer 等固定前缀", name)
			}
			if !allowedFixedHTTPHeader(name) || seen[key] || strings.ContainsAny(name, " \r\n:\t") || strings.ContainsAny(value, "\r\n") || len(value) > 8192 {
				return fmt.Errorf("外部请求头无效: %s", name)
			}
			seen[key] = true
			rest := secretPattern.ReplaceAllString(value, "")
			if strings.ContainsAny(rest, "{}") {
				return fmt.Errorf("请求头密钥须使用 {{secret:NAME}} 占位: %s", name)
			}
		}
	}
	return nil
}
func ResolveHTTPHeader(value string, secrets map[string]string) (string, error) {
	var missing string
	out := secretPattern.ReplaceAllStringFunc(value, func(s string) string {
		name := secretPattern.FindStringSubmatch(s)[1]
		if secrets[name] == "" {
			missing = name
		}
		return secrets[name]
	})
	if missing != "" {
		return "", fmt.Errorf("管理员还没填写 %s", missing)
	}
	return out, nil
}
