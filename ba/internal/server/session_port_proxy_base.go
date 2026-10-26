package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type previewBaseMode struct {
	preserve bool
	until    time.Time
}
type previewBaseTransport struct {
	base                             http.RoundTripper
	owner                            *SandboxPortProxy
	key, prefix, nodePrefix, appPath string
}

func (p *SandboxPortProxy) preserveBase(key string) bool {
	p.baseMu.Lock()
	defer p.baseMu.Unlock()
	mode, ok := p.baseModes[key]
	if ok && time.Now().Before(mode.until) {
		return mode.preserve
	}
	delete(p.baseModes, key)
	return false
}
func (p *SandboxPortProxy) setPreserveBase(key string, preserve bool) {
	p.baseMu.Lock()
	defer p.baseMu.Unlock()
	if !preserve {
		delete(p.baseModes, key)
		return
	}
	if p.baseModes == nil || len(p.baseModes) >= 1024 {
		p.baseModes = map[string]previewBaseMode{}
	}
	p.baseModes[key] = previewBaseMode{preserve: true, until: time.Now().Add(10 * time.Minute)}
}
func (t *previewBaseTransport) send(r *http.Request, preserve bool) (*http.Response, error) {
	clone := r.Clone(r.Context())
	u := *r.URL
	clone.URL = &u
	clone.URL.Path = t.nodePrefix + t.appPath
	if preserve {
		clone.URL.Path = t.nodePrefix + t.prefix + t.appPath
	}
	clone.URL.RawPath = ""
	return t.base.RoundTrip(clone)
}
func (t *previewBaseTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	preserve := t.owner.preserveBase(t.key)
	response, err := t.send(r, preserve)
	if err != nil {
		return nil, err
	}
	if (r.Method != http.MethodGet && r.Method != http.MethodHead) || (r.Body != nil && r.Body != http.NoBody) {
		return response, nil
	}
	retry := false
	if preserve {
		retry = response.StatusCode == http.StatusNotFound
	} else {
		if response.StatusCode >= 300 && response.StatusCode < 400 {
			location, parseErr := url.Parse(response.Header.Get("Location"))
			retry = parseErr == nil && location.Scheme == "" && location.Host == "" && location.Path == t.prefix+t.appPath
		}
		// After a gateway restart or cache expiry, a live page may request a
		// module or HMR socket before requesting HTML again.
		if response.StatusCode == http.StatusNotFound {
			retry = true
		}
	}
	if !retry {
		return response, nil
	}
	alternate, err := t.send(r, !preserve)
	if err != nil {
		response.Body.Close()
		return nil, err
	}
	acceptable := alternate.StatusCode >= 100 && alternate.StatusCode < 400
	if preserve {
		acceptable = alternate.StatusCode == http.StatusSwitchingProtocols || (alternate.StatusCode >= 200 && alternate.StatusCode < 300)
	}
	if acceptable {
		response.Body.Close()
		t.owner.setPreserveBase(t.key, !preserve)
		return alternate, nil
	}
	alternate.Body.Close()
	return response, nil
}

// Keep application tokens (notably Vite's WebSocket token), while stripping
// credentials selected for platform authentication and reserved platform PATs.
// JWT claim inspection here only removes data; it never authenticates a caller.
func (p *SandboxPortProxy) applicationQuery(r *http.Request, v appVisitor) string {
	raw := r.URL.RawQuery
	if raw == "" {
		return raw
	}
	kept := []string{}
	for _, pair := range strings.Split(raw, "&") {
		name, value, _ := strings.Cut(pair, "=")
		decoded, err := url.QueryUnescape(name)
		if err == nil && decoded == "token" {
			token, _ := url.QueryUnescape(value)
			platform := token != "" && token == v.platformToken || strings.HasPrefix(token, platformKeyPrefix)
			for _, cookie := range r.Cookies() {
				if _, ok := p.cookieNames[cookie.Name]; ok && token == cookie.Value {
					platform = true
				}
			}
			pieces := strings.Split(token, ".")
			if len(pieces) == 3 && len(pieces[1]) < 16384 {
				if payload, err := base64.RawURLEncoding.DecodeString(pieces[1]); err == nil {
					var claims struct {
						Audience any    `json:"aud"`
						ClientID string `json:"client_id"`
						Issuer   string `json:"iss"`
					}
					if json.Unmarshal(payload, &claims) == nil {
						reserved := func(a string) bool {
							return a == "blade-os" || a == "blade-agent" || (p.platformClientID != "" && a == p.platformClientID)
						}
						platform = platform || (claims.Issuer != "" && p.platformIssuers[strings.TrimRight(claims.Issuer, "/")])
						platform = platform || reserved(claims.ClientID)
						switch audience := claims.Audience.(type) {
						case string:
							platform = platform || reserved(audience)
						case []any:
							for _, a := range audience {
								if s, ok := a.(string); ok {
									platform = platform || reserved(s)
								}
							}
						}
					}
				}
			}
			if platform {
				continue
			}
		}
		kept = append(kept, pair)
	}
	return strings.Join(kept, "&")
}
