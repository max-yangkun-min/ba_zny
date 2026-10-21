package llm

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSSEKeepaliveDoesNotCountAsModelProgress(t *testing.T) {
	for _, frame := range []string{": keep-alive\n\n", "data: {\"choices\":[]}\n\n", "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1}}\n\n"} {
		t.Run(fmt.Sprintf("frame-%d", len(frame)), func(t *testing.T) {
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				ticker := time.NewTicker(10 * time.Millisecond)
				defer ticker.Stop()
				for {
					select {
					case <-r.Context().Done():
						return
					case <-ticker.C:
						fmt.Fprint(w, frame)
						w.(http.Flusher).Flush()
					}
				}
			}))
			defer s.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			client := New()
			client.ProgressTimeout = 100 * time.Millisecond
			_, err := client.completeOnce(ctx, Request{URL: s.URL, Model: "m", RequestTimeout: 100 * time.Millisecond}, nil, time.Now(), &attemptRequest{}, false)
			if !errors.Is(err, ErrIdle) || ctx.Err() != nil {
				t.Fatalf("keepalive escaped progress deadline: %v parent=%v", err, ctx.Err())
			}
		})
	}
}

func TestSSEFinishReasonBoundsTrailingKeepaliveAndKeepsUsage(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":42}}\n\n")
		w.(http.Flusher).Flush()
		ticker := time.NewTicker(5 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case <-ticker.C:
				fmt.Fprint(w, ": ping\n\n")
				w.(http.Flusher).Flush()
			}
		}
	}))
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	c := New()
	c.FinishGrace = 30 * time.Millisecond
	msg, err := c.Complete(ctx, Request{URL: s.URL, Model: "m"}, nil)
	if err != nil || ctx.Err() != nil || msg.Content != "done" || msg.Usage["prompt_tokens"] != float64(42) {
		t.Fatalf("completed stream did not settle: %+v %v parent=%v", msg, err, ctx.Err())
	}
}
