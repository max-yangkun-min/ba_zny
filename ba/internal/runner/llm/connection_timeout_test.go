package llm

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTransportPolicyConnectionTimeoutDefaults(t *testing.T) {
	client := New()
	skip := false
	for _, verifyTLS := range []*bool{nil, &skip} {
		httpClient, err := client.httpClient(verifyTLS)
		if err != nil {
			t.Fatal(err)
		}
		defer httpClient.CloseIdleConnections()
		transport := httpClient.Transport.(*http.Transport)
		if transport.DialContext == nil || transport.TLSHandshakeTimeout != 10*time.Second {
			t.Fatalf("connection timeouts missing: dial=%v TLS=%v", transport.DialContext != nil, transport.TLSHandshakeTimeout)
		}
		if transport.Proxy == nil || !transport.ForceAttemptHTTP2 || transport.MaxIdleConns != 300 || transport.MaxIdleConnsPerHost != 300 || transport.IdleConnTimeout != 90*time.Second {
			t.Fatal("connection timeouts changed proxy, HTTP/2 or pool policy")
		}
		if httpClient.Timeout != 0 || transport.ResponseHeaderTimeout != 0 {
			t.Fatal("connection timeout must not limit the provider response")
		}
	}
}

// Accept and read ClientHello without sending a TLS response. Every connection
// stays local, and request cancellation closes it without a network blackhole.
func stalledTLSProvider(t *testing.T) (string, *atomic.Int32, <-chan struct{}) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var connections atomic.Int32
	var open []net.Conn
	var workers sync.WaitGroup
	handshakes := make(chan struct{}, 4)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			connections.Add(1)
			open = append(open, conn)
			workers.Add(1)
			go func() {
				defer workers.Done()
				defer conn.Close()
				var first [1]byte
				if _, err := conn.Read(first[:]); err == nil {
					select {
					case handshakes <- struct{}{}:
					default:
					}
				}
				_, _ = io.Copy(io.Discard, conn)
			}()
		}
	}()
	t.Cleanup(func() {
		listener.Close()
		<-done
		for _, conn := range open {
			conn.Close()
		}
		workers.Wait()
	})
	return "https://" + listener.Addr().String(), &connections, handshakes
}

func TestTransportPolicyTLSHandshakeTimeoutRetries(t *testing.T) {
	for _, verifyTLS := range []bool{true, false} {
		name := "verified"
		if !verifyTLS {
			name = "skip-verify"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			url, connections, _ := stalledTLSProvider(t)
			client := New()
			// Assert the production 10s policy above; scale only the transport
			// phase here so four real retries fit inside a bounded local test.
			client.HTTP.Transport.(*http.Transport).TLSHandshakeTimeout = 20 * time.Millisecond
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			resets := 0
			_, err := client.Complete(ctx, Request{URL: url, Model: "m", VerifyTLS: &verifyTLS}, func(delta DeltaEvent) {
				if delta.Reset {
					resets++
				}
			})
			var networkError net.Error
			if !errors.As(err, &networkError) || !networkError.Timeout() || !strings.Contains(err.Error(), "TLS handshake timeout") || ctx.Err() != nil {
				t.Fatalf("handshake did not time out independently: err=%v parent=%v", err, ctx.Err())
			}
			if connections.Load() != 4 || resets != 3 {
				t.Fatalf("handshake retry budget changed: connections=%d resets=%d", connections.Load(), resets)
			}
		})
	}
}

func TestTransportPolicyParentCancelsTLSHandshake(t *testing.T) {
	url, connections, handshakes := stalledTLSProvider(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() {
		select {
		case <-handshakes:
			cancel()
		case <-ctx.Done():
		}
	}()
	started := time.Now()
	_, err := New().Complete(ctx, Request{URL: url, Model: "m"}, func(delta DeltaEvent) {
		t.Errorf("parent cancellation emitted delta: %+v", delta)
	})
	if !errors.Is(err, context.Canceled) || connections.Load() != 1 || time.Since(started) > time.Second {
		t.Fatalf("parent cancellation did not stop the handshake: err=%v connections=%d", err, connections.Load())
	}
}

func TestTransportPolicyConnectionTimeoutAllowsLongResponse(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 2 {
			t.Errorf("provider HTTP/2 disabled: %s", r.Proto)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.(http.Flusher).Flush()
		timer := time.NewTimer(200 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-timer.C:
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n")
		case <-r.Context().Done():
		}
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client := New()
	defer client.HTTP.CloseIdleConnections()
	transport := client.HTTP.Transport.(*http.Transport)
	transport.TLSClientConfig = server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	transport.TLSHandshakeTimeout = 100 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	message, err := client.Complete(ctx, Request{URL: server.URL, Model: "m"}, nil)
	if err != nil || message.Content != "ok" {
		t.Fatalf("connection timeout limited the response: message=%+v err=%v", message, err)
	}
}
