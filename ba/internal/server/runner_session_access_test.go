package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestRunnerSessionAccessUsesCurrentOwnerWithoutPython(t *testing.T) {
	c, _ := chatRuntimeFixture(t)
	db := c.business.store.DB
	mux := http.NewServeMux()
	registerRunnerSessionAccess(mux, db, false)
	gateway := httptest.NewServer(mux)
	defer gateway.Close()
	client, _ := serverapi.NewGateway(gateway.URL, make([]byte, 32))
	lookup := serverapi.Lookup{SessionID: "s1", UserID: "u"}
	if err := client.ValidateSession(context.Background(), lookup); err != nil {
		t.Fatal(err)
	}
	for _, other := range []serverapi.Lookup{{SessionID: "s1", UserID: "other"}, {SessionID: "missing", UserID: "u"}} {
		err := client.ValidateSession(context.Background(), other)
		var status *serverapi.StatusError
		if !errors.As(err, &status) || status.Code != 404 {
			t.Fatalf("owner boundary: %v", err)
		}
	}
	if _, err := db.Exec(`DELETE FROM sessions WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	var status *serverapi.StatusError
	if err := client.ValidateSession(context.Background(), lookup); !errors.As(err, &status) || status.Code != 404 {
		t.Fatalf("deleted session: %v", err)
	}
	db.Close()
	if err := client.ValidateSession(context.Background(), lookup); !errors.As(err, &status) || status.Code != 503 {
		t.Fatalf("database failure: %v", err)
	}
}
