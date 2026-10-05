package sessionmcp

import (
	"crypto/ed25519"
	"crypto/rand"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestSignedRequestBindsBodyIdentityAndGeneration(t *testing.T) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000000, 0)
	identity := Identity{"alice", "session-a"}
	admitted := Admission{Plugin: "cars", Server: "dispatch", Generation: "generation-1"}
	for _, scenario := range []string{"valid", "body", "method", "generation", "expired", "replay", "signature"} {
		t.Run(scenario, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, "http://localhost/mcp", strings.NewReader(`{"id":7,"method":"tools/call"}`))
			if err := SignRequest(req, private, identity, admitted, now); err != nil {
				t.Fatal(err)
			}
			verifier := Verifier{Key: public, Plugin: admitted.Plugin, Server: admitted.Server, Generation: admitted.Generation}
			when := now
			switch scenario {
			case "body":
				req.Body = io.NopCloser(strings.NewReader(`{"id":8}`))
			case "method":
				req.Method = http.MethodDelete
			case "generation":
				verifier.Generation = "generation-2"
			case "expired":
				when = now.Add(31 * time.Second)
			case "signature":
				req.Header.Set(SignatureHeader, "forged")
			case "replay":
				if _, err := verifier.Verify(req, now); err != nil {
					t.Fatal(err)
				}
			}
			claims, err := verifier.Verify(req, when)
			if scenario == "valid" {
				if err != nil || claims.User != "alice" || claims.Session != "session-a" {
					t.Fatalf("identity: %+v, %v", claims, err)
				}
				body, _ := io.ReadAll(req.Body)
				if string(body) != `{"id":7,"method":"tools/call"}` {
					t.Fatal("verification consumed body")
				}
			} else if err == nil {
				t.Fatal("invalid signature accepted")
			}
		})
	}
}
