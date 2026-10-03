package llm

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTransportPolicyHealthyBodyProgressHasNoTotalDeadline(t *testing.T) {
	const timeout = 400 * time.Millisecond
	content := strings.Repeat("progress ", 30)
	for _, mode := range []string{"SSE", "JSON", "JSON-fallback"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			body := fmt.Sprintf("data: {\"choices\":[{\"delta\":{\"content\":%q}}]}\n\ndata: [DONE]\n\n", content)
			if mode != "SSE" {
				body = fmt.Sprintf(`{"choices":[{"message":{"role":"assistant","content":%q},"finish_reason":"stop"}]}`, content)
			}
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				// The first complete SSE frame or JSON document arrives after
				// the budget. Only raw body reads can keep the request alive.
				ticker := time.NewTicker(50 * time.Millisecond)
				defer ticker.Stop()
				chunk := (len(body) + 11) / 12
				for offset := 0; offset < len(body); offset += chunk {
					end := min(offset+chunk, len(body))
					fmt.Fprint(w, body[offset:end])
					w.(http.Flusher).Flush()
					if end < len(body) {
						select {
						case <-ticker.C:
						case <-r.Context().Done():
							return
						}
					}
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			req := Request{URL: server.URL, Model: "m", RequestTimeout: timeout}
			if mode == "JSON" {
				req.ExtraBody = map[string]any{"stream": false}
			}
			started := time.Now()
			message, err := New().Complete(ctx, req, nil)
			wantAttempts := int32(1)
			if mode == "JSON-fallback" {
				wantAttempts = 2 // Existing explicit non-stream fallback.
			}
			if err != nil || message.Content != content || attempts.Load() != wantAttempts || time.Since(started) <= timeout {
				t.Fatalf("healthy %s stream was limited: message=%+v err=%v attempts=%d elapsed=%v", mode, message, err, attempts.Load(), time.Since(started))
			}
		})
	}
}

func TestTransportPolicyInactivityTimeoutSelection(t *testing.T) {
	for _, test := range []struct {
		name          string
		request, idle time.Duration
		want          time.Duration
		wantErr       error
	}{
		{"defaults", 0, 0, 300 * time.Second, context.DeadlineExceeded},
		{"negative-defaults", -1, -1, 300 * time.Second, context.DeadlineExceeded},
		{"profile", time.Second, 0, time.Second, context.DeadlineExceeded},
		{"idle", time.Second, 100 * time.Millisecond, 100 * time.Millisecond, ErrIdle},
		{"equal", time.Second, time.Second, time.Second, context.DeadlineExceeded},
	} {
		t.Run(test.name, func(t *testing.T) {
			timeout, err := (&Client{IdleTimeout: test.idle}).inactivityTimeout(test.request)
			if timeout != test.want || !errors.Is(err, test.wantErr) {
				t.Fatalf("timeout=%v error=%v", timeout, err)
			}
		})
	}
}

func TestTransportPolicyInactivityBoundsHeaderAndBodyStalls(t *testing.T) {
	for _, phase := range []string{"headers", "body", "partial-SSE", "partial-JSON", "error-body", "shorter-idle"} {
		t.Run(phase, func(t *testing.T) {
			t.Parallel()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				if phase != "headers" {
					switch phase {
					case "partial-SSE":
						fmt.Fprint(w, "data: {")
					case "partial-JSON":
						fmt.Fprint(w, `{"choices":[`)
					case "error-body":
						w.WriteHeader(http.StatusBadRequest)
						fmt.Fprint(w, "invalid")
					}
					w.(http.Flusher).Flush()
				}
				<-r.Context().Done()
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			client := New()
			requestTimeout := 100 * time.Millisecond
			wantErr := context.DeadlineExceeded
			if phase == "shorter-idle" {
				requestTimeout = time.Second
				client.IdleTimeout = 100 * time.Millisecond
				wantErr = ErrIdle
			}
			_, err := client.completeOnce(ctx, Request{URL: server.URL, Model: "m", RequestTimeout: requestTimeout}, nil, time.Now(), &attemptRequest{}, false)
			if !errors.Is(err, wantErr) || ctx.Err() != nil {
				t.Fatalf("%s stall escaped its inactivity budget: err=%v parent=%v", phase, err, ctx.Err())
			}
		})
	}
}

func TestTransportPolicyParentCancelsHeaderAndBodyStalls(t *testing.T) {
	for _, bodyStarted := range []bool{false, true} {
		t.Run(fmt.Sprintf("body=%v", bodyStarted), func(t *testing.T) {
			ready := make(chan struct{})
			var attempts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				_, _ = io.Copy(io.Discard, r.Body)
				if bodyStarted {
					fmt.Fprint(w, "data: {")
					w.(http.Flusher).Flush()
				}
				close(ready)
				<-r.Context().Done()
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			go func() {
				select {
				case <-ready:
					cancel()
				case <-ctx.Done():
				}
			}()
			_, err := New().Complete(ctx, Request{URL: server.URL, Model: "m", RequestTimeout: time.Second}, nil)
			if !errors.Is(err, context.Canceled) || attempts.Load() != 1 {
				t.Fatalf("parent did not stop the request: err=%v attempts=%d", err, attempts.Load())
			}
		})
	}
}

func TestTransportPolicyBackpressuredUploadStops(t *testing.T) {
	for _, parentCancel := range []bool{false, true} {
		t.Run(fmt.Sprintf("parent-cancel=%v", parentCancel), func(t *testing.T) {
			clientConn, serverConn := net.Pipe()
			defer clientConn.Close()
			defer serverConn.Close()
			headers := make(chan error, 1)
			// The server reads headers only. A pipe has no OS socket buffer,
			// so the real HTTP transport must block writing the remaining body.
			go func() {
				_, err := http.ReadRequest(bufio.NewReader(serverConn))
				headers <- err
			}()
			client := New()
			var attempts atomic.Int32
			client.HTTP.Transport.(*http.Transport).DialContext = func(context.Context, string, string) (net.Conn, error) {
				attempts.Add(1)
				return clientConn, nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			headerRead := make(chan error, 1)
			go func() {
				select {
				case err := <-headers:
					headerRead <- err
					if parentCancel {
						cancel()
					}
				case <-ctx.Done():
					headerRead <- ctx.Err()
				}
			}()
			req := Request{URL: "http://127.0.0.1", Model: "m", RequestTimeout: 200 * time.Millisecond, ExtraBody: map[string]any{"padding": strings.Repeat("x", 256<<10)}}
			_, err := client.completeOnce(ctx, req, nil, time.Now(), &attemptRequest{}, false)
			wantErr := context.DeadlineExceeded
			if parentCancel {
				wantErr = context.Canceled
			}
			if headerErr := <-headerRead; headerErr != nil {
				t.Fatalf("upload never reached the server: %v", headerErr)
			}
			if !errors.Is(err, wantErr) || attempts.Load() != 1 || !parentCancel && ctx.Err() != nil {
				t.Fatalf("upload stall was not cancelled: err=%v parent=%v attempts=%d", err, ctx.Err(), attempts.Load())
			}
		})
	}
}

func TestTransportPolicyInactivityAlsoBoundsTLSHandshake(t *testing.T) {
	url, connections, _ := stalledTLSProvider(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err := New().completeOnce(ctx, Request{URL: url, Model: "m", RequestTimeout: 100 * time.Millisecond}, nil, time.Now(), &attemptRequest{}, false)
	if !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil || connections.Load() != 1 {
		t.Fatalf("shorter inactivity policy did not bound TLS: err=%v parent=%v connections=%d", err, ctx.Err(), connections.Load())
	}
}

func TestTransportPolicyParentCancellationWinsInactivity(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := New()
	attempts := 0
	client.HTTP.Transport = policyRoundTripper(func(r *http.Request) (*http.Response, error) {
		attempts++
		<-r.Context().Done() // Let the inactivity watchdog fire first.
		cancel()
		return nil, r.Context().Err()
	})
	_, err := client.Complete(ctx, Request{URL: "http://provider.invalid", Model: "m", RequestTimeout: 20 * time.Millisecond}, nil)
	if !errors.Is(err, context.Canceled) || attempts != 1 {
		t.Fatalf("inactivity overrode parent cancellation: err=%v attempts=%d", err, attempts)
	}
}
