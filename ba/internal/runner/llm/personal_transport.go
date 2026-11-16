package llm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"time"
)

const PersonalModelAuthMode = "personal_key"

var blockedModelNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

var publicModelIPv6 = netip.MustParsePrefix("2000::/3")

func PublicModelAddress(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return false
	}
	if ip.Is6() && !publicModelIPv6.Contains(ip) {
		return false
	}
	for _, network := range blockedModelNetworks {
		if network.Contains(ip) {
			return false
		}
	}
	return true
}

func dialPersonalModel(ctx context.Context, network, target string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(target)
	if err != nil || port != "443" {
		return nil, errors.New("personal model requires HTTPS on port 443")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	dialer := &net.Dialer{}
	return dialPublicModelAddresses(ctx, network, port, addresses, dialer.DialContext)
}

func dialPublicModelAddresses(ctx context.Context, network, port string, addresses []netip.Addr,
	dial func(context.Context, string, string) (net.Conn, error),
) (net.Conn, error) {
	var public []netip.Addr
	for _, ip := range addresses {
		if PublicModelAddress(ip) {
			public = append(public, ip)
		}
	}
	deadline, _ := ctx.Deadline()
	for i, ip := range public {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Leave a share of the remaining dial budget for each fallback.
		attempt, cancel := context.WithTimeout(ctx, time.Until(deadline)/time.Duration(len(public)-i))
		conn, err := dial(attempt, network, net.JoinHostPort(ip.String(), port))
		cancel()
		if err == nil {
			return conn, nil
		}
	}
	return nil, errors.New("cannot connect to a public model address")
}

var personalModelHTTP = &http.Client{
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
