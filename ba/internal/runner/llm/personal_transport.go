package llm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

const PersonalModelAuthMode = "personal_key"

// blockedModelNetworks lists the destinations a user's model service may not
// reach.
//
// The service address is the user's own choice, so a wrong or hostile address is
// their own risk: private ranges, non-standard ports and plain HTTP are all
// allowed. What stays blocked is the machine this process runs on — loopback,
// link-local and the host aliases — because reaching those turns a user's form
// field into a way to probe the platform's own network and internal endpoints.
//
// 169.254.169.254 is the cloud metadata address, which would hand out instance
// credentials; it is link-local and therefore covered below.
var blockedModelNetworks = []netip.Prefix{
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("fe80::/10"),
}

// PrivateModelHost reports whether a host name or address points at this machine
// or its immediate network, which a user's service must never reach.
func PrivateModelHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return blockedModelAddress(ip)
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	return host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		host == "host.docker.internal" ||
		host == "gateway.docker.internal"
}

func blockedModelAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
		return true
	}
	for _, network := range blockedModelNetworks {
		if network.Contains(ip) {
			return true
		}
	}
	return false
}

func dialPersonalModel(ctx context.Context, network, target string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(target)
	if err != nil {
		return nil, err
	}
	if PrivateModelHost(host) {
		return nil, errors.New("不能把模型服务指向本机或平台内部地址")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	dialer := &net.Dialer{}
	// An IP literal is dialled as given; a name is resolved here so every address
	// it yields can be checked before connecting.
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for _, address := range addresses {
		if blockedModelAddress(address) {
			lastErr = errors.New("不能把模型服务指向本机或平台内部地址")
			continue
		}
		conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(address.Unmap().String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
	}
	if lastErr == nil {
		lastErr = errors.New("模型服务地址无法解析")
	}
	return nil, lastErr
}

var personalModelHTTP = &http.Client{
	// Redirects are still refused: following one would let a user's service move
	// the request to a destination the dial guard above never saw.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{
		DialContext:         dialPersonalModel,
		TLSHandshakeTimeout: 10 * time.Second,
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        100,
		IdleConnTimeout:     90 * time.Second,
	},
}

// PersonalModelHTTP shares the pinned public-address transport with internal completions.
func PersonalModelHTTP() *http.Client { return personalModelHTTP }
