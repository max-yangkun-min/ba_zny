package llm

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTransportPolicyDoesNotFollowProviderRedirects(t *testing.T) {
	for _, mode := range []string{"HTTP", "TLS", "TLS-opt-out"} {
		for _, status := range []int{http.StatusOK, http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
			t.Run(fmt.Sprintf("%s/%d", mode, status), func(t *testing.T) {
				const marker = "synthetic-provider-marker"
				var originHits, targetHits atomic.Int32
				var forwardedHeader, forwardedBody atomic.Bool
				target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					targetHits.Add(1)
					body, _ := io.ReadAll(r.Body)
					forwardedHeader.Store(r.Header.Get("X-Api-Key") == marker)
					forwardedBody.Store(strings.Contains(string(body), marker))
					fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"redirect target\"}}]}\n\ndata: [DONE]\n\n")
				}))
				defer target.Close()
				origin := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					originHits.Add(1)
					body, _ := io.ReadAll(r.Body)
					if r.Method != http.MethodPost || r.Header.Get("X-Api-Key") != marker || !strings.Contains(string(body), marker) {
						t.Error("original provider did not receive its configured request")
					}
					if mode != "HTTP" && r.ProtoMajor != 2 {
						t.Errorf("provider HTTP/2 disabled: %s", r.Proto)
					}
					if status == http.StatusOK {
						fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"original provider\"}}]}\n\ndata: [DONE]\n\n")
						return
					}
					w.Header().Set("Location", target.URL+"/receiver")
					w.WriteHeader(status)
				}))
				if mode == "HTTP" {
					origin.Start()
				} else {
					origin.EnableHTTP2 = true
					origin.StartTLS()
				}
				defer origin.Close()
				client := New()
				defer func() {
					client.HTTP.CloseIdleConnections()
					if client.insecureHTTP != nil {
						client.insecureHTTP.CloseIdleConnections()
					}
				}()
				request := Request{URL: origin.URL, Model: "m", Headers: map[string]string{"X-Api-Key": marker}, Messages: []any{map[string]any{"role": "user", "content": marker}}}
				if mode == "TLS" {
					roots := x509.NewCertPool()
					roots.AddCert(origin.Certificate())
					client.HTTP.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: roots}
				} else if mode == "TLS-opt-out" {
					verify := false
					request.VerifyTLS = &verify
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				message, err := client.Complete(ctx, request, nil)
				if originHits.Load() != 1 || targetHits.Load() != 0 {
					t.Fatalf("provider redirect followed: origins=%d targets=%d custom-header-forwarded=%v body-forwarded=%v err=%v", originHits.Load(), targetHits.Load(), forwardedHeader.Load(), forwardedBody.Load(), err)
				}
				if status == http.StatusOK {
					if err != nil || message.Content != "original provider" {
						t.Fatalf("ordinary provider response failed: message=%+v err=%v", message, err)
					}
				} else {
					var providerErr *providerHTTPError
					if !errors.As(err, &providerErr) || providerErr.status != status {
						t.Fatalf("redirect status not retained: err=%v", err)
					}
				}
			})
		}
	}
}
