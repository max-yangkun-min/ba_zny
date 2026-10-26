package sandboxcluster

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestInternalHTTPTransportIsDirectAndStillVerifiesTLS(t *testing.T) {
	proxy := NewHTTPTransport()
	defer proxy.CloseIdleConnections()
	if proxy.Proxy != nil {
		t.Fatal("private endpoints inherit environment proxy")
	}
	if proxy.TLSClientConfig != nil && proxy.TLSClientConfig.InsecureSkipVerify {
		t.Fatal("remote panel TLS verification was disabled")
	}
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer origin.Close()
	client := &http.Client{Transport: proxy, Timeout: 2 * time.Second}
	if response, err := client.Get(origin.URL); err == nil {
		response.Body.Close()
		t.Fatal("untrusted panel certificate accepted")
	}
	trusted := origin.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	verified := NewHTTPTransport()
	defer verified.CloseIdleConnections()
	verified.TLSClientConfig = &tls.Config{RootCAs: trusted.RootCAs}
	client.Transport = verified
	response, err := client.Get(origin.URL)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatal("trusted HTTPS panel unavailable")
	}
}
