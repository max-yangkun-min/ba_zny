package llm

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

// The service address is the user's own choice: a wrong or hostile destination
// is their risk. What stays blocked is this machine and its cloud metadata
// address, because reaching those attacks the platform rather than the user.
func TestPersonalModelRejectsOnlyLocalDestinations(t *testing.T) {
	for _, target := range []string{
		"127.0.0.1:80", "127.0.0.1:443", "[::1]:8080", "localhost:8000",
		"LOCALHOST:1234", "host.docker.internal:11434",
		"169.254.169.254:80", "[fe80::1]:80", "0.0.0.0:80",
	} {
		if conn, err := dialPersonalModel(context.Background(), "tcp", target); err == nil {
			conn.Close()
			t.Errorf("%s was dialed", target)
		}
	}
}

func TestPersonalModelAllowsUserChosenDestinations(t *testing.T) {
	// Private ranges, non-443 ports and plain HTTP are the user's call; only this
	// machine is refused. Checked against the host predicate so no socket is made.
	for _, host := range []string{"10.0.0.5", "192.168.1.10", "198.18.1.48", "api.deepseek.com", "vllm.internal"} {
		if PrivateModelHost(host) {
			t.Errorf("%s was rejected", host)
		}
	}
	for _, host := range []string{"127.0.0.1", "::1", "localhost", "foo.localhost", "host.docker.internal", "169.254.169.254"} {
		if !PrivateModelHost(host) {
			t.Errorf("%s was accepted", host)
		}
	}
}

func TestPersonalModelTransportFollowsOnlySameHostUpgrade(t *testing.T) {
	client := personalModelHTTP
	original, _ := http.NewRequest(http.MethodPost, "http://model.example/v1", nil)
	for _, target := range []string{"https://other.example/v1", "http://model.example:8080/v1"} {
		next, _ := http.NewRequest(http.MethodPost, target, nil)
		if err := client.CheckRedirect(next, []*http.Request{original}); !errors.Is(err, http.ErrUseLastResponse) {
			t.Fatalf("redirect to %s got %v", target, err)
		}
	}
	next, _ := http.NewRequest(http.MethodPost, "https://model.example/v1", nil)
	if err := client.CheckRedirect(next, []*http.Request{original}); err != nil {
		t.Fatal(err)
	}
}

func TestPersonalModelExplicitProxyRejectsLocalProxyAndTargets(t *testing.T) {
	for _, pair := range [][2]string{
		{"http://localhost:8080", "https://model.example/v1"},
		{"http://proxy.example", "http://169.254.169.254/v1"},
	} {
		client, closeClient, err := personalClient(pair[0], true)
		if err == nil {
			request, _ := http.NewRequest(http.MethodPost, pair[1], nil)
			_, err = client.Transport.RoundTrip(request)
			closeClient()
		}
		if err == nil {
			t.Fatalf("accepted route to %s through %s", pair[1], pair[0])
		}
	}
}

func TestPersonalModelUsesTrustedLoopbackProxy(t *testing.T) {
	proxy := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Hostname() != "model.example" {
			t.Errorf("unexpected proxy target %s", request.URL)
		}
		response.WriteHeader(http.StatusNoContent)
	}))
	defer proxy.Close()
	address, err := url.Parse(proxy.URL)
	if err != nil {
		t.Fatal(err)
	}
	transport := newPersonalTransport(nil, true)
	transport.trusted.Proxy = http.ProxyURL(address)
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport}
	response, err := client.Get("http://model.example/v1")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("unexpected proxy status %d", response.StatusCode)
	}
}
