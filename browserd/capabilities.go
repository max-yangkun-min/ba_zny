package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"time"
)

// BSS owns the broker and binds its credential to the runtime's verified owner.
// No request parameter can select a different capability subject.
func requireBrowserCapability(socket, token string, next http.Handler) http.Handler {
	if socket == "" {
		return next
	} // Standalone browserd, outside a BSS runtime.
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(filepath.Dir(socket), "browser-auth.sock"))
	}}
	client := &http.Client{Transport: transport, Timeout: 3 * time.Second}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		allowed := false
		var expires time.Time
		failure := http.StatusServiceUnavailable
		if !allowed {
			start := time.Now()
			req, _ := http.NewRequestWithContext(r.Context(), "GET", "http://browser-authority/authorize", nil)
			req.Header.Set("X-Browserd-Token", token)
			response, err := client.Do(req)
			if err == nil {
				var snapshot struct {
					ExpiresAt time.Time `json:"expires_at"`
				}
				if response.StatusCode == http.StatusForbidden {
					failure = http.StatusForbidden
				}
				if response.StatusCode == http.StatusOK && json.NewDecoder(http.MaxBytesReader(w, response.Body, 4096)).Decode(&snapshot) == nil {
					expires = snapshot.ExpiresAt
					if cap := start.Add(30 * time.Second); expires.After(cap) {
						expires = cap
					}
					allowed = time.Now().Before(expires)
				}
				response.Body.Close()
			}
		}
		if !allowed {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(failure)
			code := "browser_authorization_unavailable"
			if failure == http.StatusForbidden {
				code = "browser_use_denied"
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
			return
		}
		next.ServeHTTP(w, r)
	})
}
