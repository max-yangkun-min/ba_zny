package llm

import (
	"context"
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

func TestPersonalModelTransportKeepsRedirectsClosed(t *testing.T) {
	// Following a redirect would move the request to a destination the dial guard
	// never inspected.
	client := PersonalModelHTTP()
	if client.CheckRedirect == nil {
		t.Fatal("redirects are followed")
	}
}
