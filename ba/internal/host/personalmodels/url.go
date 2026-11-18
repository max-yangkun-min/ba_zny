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

// NormalizeURL accepts any HTTP(S) model service address the user chooses.
//
// The address is their own configuration, so a wrong or hostile destination is
// their own risk: plain HTTP, private ranges and non-standard ports are allowed.
// The one thing refused is an address that points at this machine, because that
// would turn a form field into a way to reach the platform's own services.
func NormalizeURL(value string) (string, error) {
	invalid := errors.New("请输入有效的模型服务地址")
	if len(value) > 2048 || strings.ContainsAny(value, `\?#`) {
		return "", invalid
	}
	for _, r := range value {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", invalid
		}
	}
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil {
		return "", invalid
	}
	host := strings.ToLower(u.Hostname())
	if llm.PrivateModelHost(host) {
		return "", errors.New("不能把模型服务指向本机或平台内部地址")
	}
	if ip, e := netip.ParseAddr(host); e == nil && ip.Is6() {
		host = "[" + host + "]"
	}
	if port := u.Port(); port != "" {
		host += ":" + port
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
