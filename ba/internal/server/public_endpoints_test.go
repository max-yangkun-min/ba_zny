package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublicEndpointsReadOnEachRequest(t *testing.T) {
	path := filepath.Join(t.TempDir(), "endpoints.json")
	t.Setenv("BLADE_ENV", " Production ")
	t.Setenv("BLADE_SERVICE_AGENT_URL", "https://internal.example")
	handler := publicEndpointsHandler(path)
	for _, tc := range []struct {
		name     string
		document string
		status   int
	}{
		{"missing", "", 500},
		{"public", `{"services":{"agent":" HTTPS://public.example/// ","hub":"https://你好.example/path/","os":"http://[::1]:65535/","extraService":"https://example.com/%ZZ"},"extra":{"revision":9007199254740993}}`, 200},
		{"damaged", `{"services":`, 500},
		{"credential", `{"services":{"hub":"https://user:private@internal.example"}}`, 500},
		{"agent-path", `{"services":{"agent":"https://public.example/path"}}`, 500},
		{"invalid-host", `{"services":{"hub":"http://127.1"}}`, 500},
		{"escaped-host", `{"services":{"hub":"https://%E4%BE%8B.com"}}`, 500},
		{"noncanonical-idna", `{"services":{"hub":"https://xn--fa-hia.com"}}`, 500},
		{"invalid-idna", `{"services":{"hub":"https://\u0300a.com"}}`, 500},
		{"invalid-port", `{"services":{"hub":"http://example.com:65536"}}`, 500},
		{"not-object", `{"services":null}`, 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.document != "" {
				if err := os.WriteFile(path, []byte(tc.document), 0600); err != nil {
					t.Fatal(err)
				}
			}
			resp := httptest.NewRecorder()
			handler.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, publicEndpointsPath, nil))
			if resp.Code != tc.status || resp.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d headers=%v body=%s", resp.Code, resp.Header(), resp.Body)
			}
			if tc.status == 200 {
				var payload struct {
					Services map[string]string
					Extra    map[string]json.RawMessage
				}
				if err := json.Unmarshal(resp.Body.Bytes(), &payload); err != nil {
					t.Fatal(err)
				}
				if payload.Services["agent"] != "HTTPS://public.example" ||
					payload.Services["hub"] != "https://你好.example/path" ||
					payload.Services["os"] != "http://[::1]:65535" ||
					payload.Services["extraService"] != "https://example.com/%ZZ" ||
					string(payload.Extra["revision"]) != "9007199254740993" {
					t.Fatalf("unexpected payload: %s", resp.Body)
				}
			} else if !strings.Contains(resp.Body.String(), `"detail":"公开端点配置无效：`) ||
				strings.Contains(resp.Body.String(), "private") || strings.Contains(resp.Body.String(), "internal.example") {
				t.Fatalf("unexpected error: %s", resp.Body)
			}
		})
	}
}

func TestPublicEndpointsDevelopmentProjection(t *testing.T) {
	t.Setenv("BLADE_ENV", "development")
	for _, name := range []string{"OS", "HUB", "AGENT", "OAUTH", "LLM_GATEWAY", "GITEA", "TILE", "SANDBOX"} {
		t.Setenv("BLADE_SERVICE_"+name+"_URL", "")
	}
	t.Setenv("BLADE_SERVICE_LLM_GATEWAY_URL", " http://gateway:30001/v1/ ")
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", "sandbox:50051")
	t.Setenv("BLADE_SERVICE_SUPERWORK_URL", "https://other.example")
	handler := publicEndpointsHandler(filepath.Join(t.TempDir(), "missing.json"))
	resp := httptest.NewRecorder()
	handler.ServeHTTP(resp, httptest.NewRequest(http.MethodGet, publicEndpointsPath, nil))
	if resp.Code != 200 || resp.Header().Get("Cache-Control") != "no-store" ||
		strings.TrimSpace(resp.Body.String()) != `{"services":{"llmGateway":"http://gateway:30001/v1"}}` {
		t.Fatalf("response=%d %v %s", resp.Code, resp.Header(), resp.Body)
	}
}
