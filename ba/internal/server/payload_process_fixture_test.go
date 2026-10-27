package server

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	badb "github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/payloads"
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxports"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// A real Go writer for Python reader/LLM tests; no product route or test switch.
func TestPayloadStoreProcessFixture(t *testing.T) {
	if os.Getenv("BLADE_PAYLOAD_STORE_FIXTURE") != "1" {
		t.Skip("Python integration fixture")
	}
	var mu sync.Mutex
	handlers := map[string]http.Handler{}
	stores := map[string]*payloads.Store{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dbPath := r.Header.Get("X-Test-Payload-DB")
		if strings.HasPrefix(r.URL.Path, "/db/") {
			parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/db/"), "/", 2)
			if len(parts) != 2 {
				http.Error(w, "invalid fixture path", 400)
				return
			}
			decoded, err := base64.RawURLEncoding.DecodeString(parts[0])
			if err != nil {
				http.Error(w, "invalid fixture path", 400)
				return
			}
			dbPath = string(decoded)
			r.URL.Path = "/" + parts[1]
		}
		if !filepath.IsAbs(dbPath) {
			http.Error(w, "test database required", 400)
			return
		}
		mu.Lock()
		handler := handlers[dbPath]
		if handler == nil {
			dsn, err := badb.SQLiteDSN(dbPath)
			if err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 500)
				return
			}
			postgres := false
			driver := "sqlite"
			if configured := r.Header.Get("X-Test-Payload-DSN"); configured != "" {
				dsn = configured
				driver = "pgx"
				postgres = true
			}
			db, err := sql.Open(driver, dsn)
			if err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 500)
				return
			}
			if !postgres {
				db.SetMaxOpenConns(1)
			}
			workspace := filepath.Dir(dbPath)
			key, err := serviceauth.LoadOrCreate(workspace)
			if err != nil {
				mu.Unlock()
				http.Error(w, err.Error(), 500)
				return
			}
			store := payloads.New(db, postgres, workspace, sandboxports.ResolveHostID())
			mux := http.NewServeMux()
			RegisterPayloadHandlers(mux, store)
			handler = runnerServiceAuth(key, mux)
			handlers[dbPath] = handler
			stores[dbPath] = store
		}
		mu.Unlock()
		handler.ServeHTTP(w, r)
	}))
	fmt.Println("payload-url=" + server.URL)
	bufio.NewReader(os.Stdin).ReadString('\n')
	server.Close()
	for _, store := range stores {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := store.Close(ctx); err != nil {
			t.Error(err)
		}
		cancel()
		store.DB.Close()
	}
}
