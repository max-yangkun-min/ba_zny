package personalmodels

import (
	"errors"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
)

var hostname = regexp.MustCompile(`^[a-z0-9-]+(?:\.[a-z0-9-]+)+$`)

func NormalizeURL(value string) (string, error) {
	invalid := errors.New("请输入公网 HTTPS 模型服务地址")
	if len(value) > 2048 || strings.ContainsAny(value, `\?#`) {
		return "", invalid
	}
	for _, r := range value {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", invalid
		}
	}
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Port() != "" && u.Port() != "443") {
		return "", invalid
	}
	host := strings.ToLower(u.Hostname())
	if ip, e := netip.ParseAddr(host); e == nil {
		if !llm.PublicModelAddress(ip) {
			return "", invalid
		}
		if ip.Is6() {
			host = "[" + host + "]"
		}
	} else if !hostname.MatchString(host) || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return "", invalid
	}
	// A colon without a valid numeric port must not be silently normalized.
	if strings.Contains(u.Host, ":") && u.Port() == "" && net.ParseIP(u.Hostname()) == nil {
		return "", invalid
	}
	u.Host = host
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = strings.TrimRight(u.RawPath, "/")
	return u.String(), nil
}
