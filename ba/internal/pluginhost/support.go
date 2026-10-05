package pluginhost

import (
	_ "embed"
	"net/http"
)

//go:embed plugin_auth.py
var pythonAuth []byte

// ProbeTransport is a per-generation readiness capability. It never enters user sessions.
type ProbeTransport struct{ Token string }

func (t ProbeTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	copy := r.Clone(r.Context())
	copy.Header.Set("X-Blade-Plugin-Probe", t.Token)
	return http.DefaultTransport.RoundTrip(copy)
}
