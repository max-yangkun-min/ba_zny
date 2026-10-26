package phonesvc

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func newTestService(t *testing.T) *Service {
	t.Helper()
	s := New(Options{Token: "tok", ServerPath: "/nonexistent"})
	t.Cleanup(s.Close)
	return s
}

func TestRoutesRequireToken(t *testing.T) {
	s := newTestService(t)
	handler := s.Routes()

	cases := []struct {
		name   string
		path   string
		header string
	}{
		{"no header", "/devices", ""},
		{"wrong token", "/devices", "Bearer nope"},
		{"wrong length", "/devices", "Bearer tokk"},
	}
	for _, c := range cases {
		req := httptest.NewRequest(http.MethodGet, c.path, nil)
		if c.header != "" {
			req.Header.Set("Authorization", c.header)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: want 401, got %d", c.name, rec.Code)
		}
	}
}

func TestDevicesEmpty(t *testing.T) {
	s := newTestService(t)
	req := httptest.NewRequest(http.MethodGet, "/devices", nil)
	req.Header.Set("X-Mobiled-Token", "tok")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rec.Code)
	}
	var payload struct {
		Devices []map[string]any `json:"devices"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if payload.Devices == nil || len(payload.Devices) != 0 {
		t.Fatalf("want an empty device list, got %v", payload.Devices)
	}
}

func TestStatusRequiresDevice(t *testing.T) {
	s := newTestService(t)
	req := httptest.NewRequest(http.MethodGet, "/device/status", nil)
	req.Header.Set("Authorization", "Bearer tok")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400, got %d", rec.Code)
	}
}

func TestStatusForUnknownDeviceIsOffline(t *testing.T) {
	s := newTestService(t)
	req := httptest.NewRequest(http.MethodGet, "/device/status?device=SN1", nil)
	req.Header.Set("Authorization", "Bearer tok")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("a status probe must never fail: got %d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if online, ok := payload["online"].(bool); !ok || online {
		t.Fatalf("unknown device must report offline, got %v", payload["online"])
	}
}

func TestWHEPForOfflineDeviceConflicts(t *testing.T) {
	s := newTestService(t)
	req := httptest.NewRequest(http.MethodPost, "/whep?device=SN1", nil)
	req.Header.Set("Authorization", "Bearer tok")
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("want 409 for an offline device, got %d", rec.Code)
	}
}

func TestHealthz(t *testing.T) {
	s := newTestService(t)
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rec.Code)
	}
}

func TestEmptyTokenRejectsEverything(t *testing.T) {
	s := New(Options{Token: ""})
	t.Cleanup(s.Close)
	req := httptest.NewRequest(http.MethodGet, "/devices", nil)
	rec := httptest.NewRecorder()
	s.Routes().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("a service without a token must reject everything, got %d", rec.Code)
	}
}

// TestRelayUsesAdbAddressNotSerial 是真机跑出来的回归。
//
// capture 里的每条命令都是 `adb -s <addr> ...`。对一条隧道来说 adb 认的是
// 127.0.0.1:6411 这个回环端口，不是手机的 ro.serialno——serial 只是本进程的
// 设备键。传错的话每次投屏都报 "device not found"，而设备列表看上去一切正常。
func TestRelayUsesAdbAddressNotSerial(t *testing.T) {
	s := newTestService(t)

	relay := s.Relay("SN-1", "127.0.0.1:6411")
	again := s.Relay("SN-1", "127.0.0.1:6411")
	if relay != again {
		t.Fatalf("the same device must reuse one pipeline")
	}

	addr := relay.Address()
	if addr != "127.0.0.1:6411" {
		t.Fatalf("pipeline dials %q, want the loopback adb address", addr)
	}
	if addr == "SN-1" {
		t.Fatalf("the phone serial is not an adb address")
	}
}
