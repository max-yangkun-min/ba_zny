package llm

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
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
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("fe80::/10"),
}

// PrivateModelHost reports whether a host name or address points at this machine
// or its immediate network, which a user's service must never reach.
func PrivateModelHost(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		return blockedModelAddress(ip)
	}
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
	CheckRedirect: func(request *http.Request, via []*http.Request) error {
		if len(via) > 5 {
			return http.ErrUseLastResponse
		}
		previous := via[len(via)-1].URL
		destination := request.URL
		if !strings.EqualFold(destination.Hostname(), previous.Hostname()) ||
			destination.User != nil {
			return http.ErrUseLastResponse
		}
		sourcePort, targetPort := personalModelPort(previous), personalModelPort(destination)
		if previous.Scheme == "http" && destination.Scheme == "https" &&
			(sourcePort == targetPort || (sourcePort == "80" && targetPort == "443")) {
			return nil
		}
		if destination.Scheme != previous.Scheme || sourcePort != targetPort {
			return http.ErrUseLastResponse
		}
		return nil
	},
	Transport: newPersonalTransport(nil, true),
}

type personalTransport struct {
	guarded *http.Transport
	trusted *http.Transport
}

func newPersonalTransport(proxy *url.URL, verifyTLS bool) *personalTransport {
	guarded := &http.Transport{
		Proxy:               http.ProxyURL(proxy),
		DialContext:         dialPersonalModel,
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: !verifyTLS},
		TLSHandshakeTimeout: 10 * time.Second,
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        100,
		IdleConnTimeout:     90 * time.Second,
	}
	transport := &personalTransport{guarded: guarded}
	if proxy == nil {
		transport.trusted = guarded.Clone()
		transport.trusted.Proxy = http.ProxyFromEnvironment
		transport.trusted.DialContext = (&net.Dialer{Timeout: 10 * time.Second}).DialContext
	}
	return transport
}

func (t *personalTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if PrivateModelHost(request.URL.Hostname()) {
		return nil, errors.New("不能把模型服务指向本机或平台内部地址")
	}
	if t.trusted != nil {
		proxy, err := t.trusted.Proxy(request)
		if err != nil {
			return nil, err
		}
		if proxy != nil {
			return t.trusted.RoundTrip(request)
		}
	}
	return t.guarded.RoundTrip(request)
}

func (t *personalTransport) CloseIdleConnections() {
	t.guarded.CloseIdleConnections()
	if t.trusted != nil {
		t.trusted.CloseIdleConnections()
	}
}

func personalModelPort(address *url.URL) string {
	if port := address.Port(); port != "" {
		return port
	}
	if address.Scheme == "https" {
		return "443"
	}
	return "80"
}

func personalClient(proxyURL string, verifyTLS bool) (*http.Client, func(), error) {
	if proxyURL == "" && verifyTLS {
		return personalModelHTTP, func() {}, nil
	}
	var proxy *url.URL
	if proxyURL != "" {
		var err error
		proxy, err = url.Parse(proxyURL)
		if err != nil || proxy.Hostname() == "" || (proxy.Scheme != "http" && proxy.Scheme != "https") {
			return nil, nil, fmt.Errorf("%w: 模型代理地址必须是有效的 HTTP 或 HTTPS URL", errInvalidURL)
		}
		if PrivateModelHost(proxy.Hostname()) {
			return nil, nil, errors.New("不能把模型代理指向本机或平台内部地址")
		}
	}
	transport := newPersonalTransport(proxy, verifyTLS)
	client := *personalModelHTTP
	client.Transport = transport
	return &client, transport.CloseIdleConnections, nil
}
