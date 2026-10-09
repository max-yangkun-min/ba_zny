package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCompletionExposesFinishReasonWithoutChangingHistory(t *testing.T) {
	for _, streaming := range []bool{true, false} {
		t.Run(fmt.Sprint(streaming), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if streaming {
					fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"unfinished\"},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n")
				} else {
					fmt.Fprint(w, `{"choices":[{"message":{"content":"unfinished"},"finish_reason":"length"}]}`)
				}
			}))
			defer server.Close()
			message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m", ExtraBody: map[string]any{"stream": streaming}}, nil)
			if err != nil || message.FinishReason != "length" || message.Content != "unfinished" {
				t.Fatalf("message=%+v err=%v", message, err)
			}
			raw, _ := json.Marshal(message)
			if strings.Contains(string(raw), "finish_reason") || strings.Contains(string(raw), "FinishReason") {
				t.Fatalf("finish reason leaked into history: %s", raw)
			}
		})
	}
}
