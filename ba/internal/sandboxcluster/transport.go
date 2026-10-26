package sandboxcluster

import (
	"net"
	"net/http"
	"time"
)

// NewHTTPTransport keeps private control-plane/panel traffic off outbound proxies.
// Default TLS verification remains enabled, including hostname and CA checks.
func NewHTTPTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	// Keep the preview path's existing pool and connect-timeout behavior.
	// A default transport would reduce per-host idle reuse to two connections.
	transport.DialContext = (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	transport.MaxIdleConns = 512
	transport.MaxIdleConnsPerHost = 128
	transport.MaxConnsPerHost = 512
	transport.ResponseHeaderTimeout = 0
	return transport
}
