package socketiogateway

import (
	"net/http"
	"testing"
)

func TestSessionAccessHostMatchesHandshakeHeaders(t *testing.T) {
	for _, tc := range []struct{ host, forwardedHost, forwardedProto, want string }{
		{" Example.TEST:01443 , ignored ", "", "", `{"scheme":"http","host":"example.test","port":1443}`},
		{"ignored", " BÜCHER.Example. , ignored", " https , http", `{"scheme":"https","host":"xn--bcher-kva.example.","port":null}`},
		{"ignored", "straße.example", "HTTPS", `{"scheme":"http","host":"strasse.example","port":null}`},
		{"[2001:0DB8::1]:65535", "", "https", `{"scheme":"https","host":"[2001:0db8::1]","port":65535}`},
		{"[FE80::1%Eth0]", "", "", `{"scheme":"http","host":"[fe80::1%Eth0]","port":null}`},
		{"preview_internal:0", " , not-used", "", `{"scheme":"http","host":"preview_internal","port":0}`},
		{"example.test", "bad.test:65536", "https", ""},
		{"user@example.test", "", "", ""},
		{"[not-an-ip]", "", "", ""},
		{"[::1]unexpected:80", "", "", ""},
		{"example.test/path", "", "", ""},
		{"example..test", "", "", ""},
	} {
		t.Run(tc.host+"/"+tc.forwardedHost, func(t *testing.T) {
			req := &http.Request{Host: tc.host, Header: http.Header{}}
			req.Header.Set("X-Forwarded-Host", tc.forwardedHost)
			req.Header.Set("X-Forwarded-Proto", tc.forwardedProto)
			req.Header.Set("X-Forwarded-Port", "65535")
			req.Header.Set("Origin", "https://ignored.test")
			if got := string(sessionAccessHost(req)); got != tc.want {
				t.Fatalf("access host = %q, want %q", got, tc.want)
			}
		})
	}
}
