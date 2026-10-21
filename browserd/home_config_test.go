package main

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHomeConfigurationEscapesContentAndValidatesStyle(t *testing.T) {
	currentHome.Store(nil)
	t.Cleanup(func() { currentHome.Store(nil) })
	refreshed := 0
	handler := withHomeConfig(http.HandlerFunc(Home), func() { refreshed++ })
	request := httptest.NewRequest(http.MethodGet, "/home", nil)
	request.Header.Set("X-Blade-Browser-Home", base64.StdEncoding.EncodeToString([]byte(`{"title":"数智·网信","message":"<script>bad</script>","font_size":48,"background":"#ffffff","color":"#123456"}`)))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if refreshed != 1 {
		t.Fatal("changed configuration did not refresh home")
	}
	body := response.Body.String()
	// Equal configuration should not reload the page on every proxy request.
	same := httptest.NewRecorder()
	handler.ServeHTTP(same, request)
	if refreshed != 1 {
		t.Fatal("equal configuration refreshed home")
	}

	if !strings.Contains(body, "数智·网信") || !strings.Contains(body, "48px") || strings.Contains(body, "<script>") || !strings.Contains(body, "&lt;script&gt;") {
		t.Fatal(body)
	}
	request.Header.Set("X-Blade-Browser-Home", base64.StdEncoding.EncodeToString([]byte(`{"title":"bad","message":"bad","font_size":999,"background":"url(https://bad.test)","color":"#123456"}`)))
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if strings.Contains(response.Body.String(), "https://bad.test") || !strings.Contains(response.Body.String(), "48px") {
		t.Fatal(response.Body.String())
	}
	request.Header.Set("X-Blade-Browser-Home", "reset")
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if refreshed != 2 {
		t.Fatal("reset did not refresh home")
	}
	if currentHome.Load() != nil {
		t.Fatal("removed configuration remains active")
	}
}

func TestHomeURLMatchesOnlyCurrentLocalInitialPage(t *testing.T) {
	if !isHomeURL(homeURL()) {
		t.Fatal("local home did not match")
	}
	for _, value := range []string{"https://example.test/127.0.0.1/home", homeURL() + "/other", "http://127.0.0.1:1/home"} {
		if isHomeURL(value) {
			t.Fatalf("business page matched: %s", value)
		}
	}
}
