package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

func TestPhoneDevices(t *testing.T) {
	for _, engine := range []string{"sqlite", "pgx"} {
		t.Run(engine, func(t *testing.T) {
			dsn := ":memory:"
			if engine == "pgx" {
				dsn = os.Getenv("BLADE_TEST_POSTGRES_URL")
				if dsn == "" {
					t.Skip("BLADE_TEST_POSTGRES_URL not configured")
				}
			}
			db, err := sql.Open(engine, dsn)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			db.SetMaxOpenConns(1)
			for _, statement := range []string{
				`CREATE TEMP TABLE daemon_instances (
					id TEXT PRIMARY KEY, user_id TEXT NOT NULL, machine_id TEXT NOT NULL,
					label TEXT NOT NULL, os TEXT, arch TEXT, hostname TEXT, daemon_version TEXT,
					created_at TEXT NOT NULL, last_seen_at TEXT)`,
				`INSERT INTO daemon_instances VALUES
					('a','owner','later','Later','android','',NULL,NULL,'2026-02-02',NULL),
					('c','owner','pixel','Pixel','Android 15','arm64','pixel','1.2','2026-02-01','2026-02-03'),
					('b','owner','offline','Offline','android',NULL,NULL,NULL,'2026-02-01',NULL),
					('desktop','owner','desktop','Desktop','darwin',NULL,NULL,NULL,'2026-02-01',NULL),
					('non-android','owner','non-android','Non-Android','androİd',NULL,NULL,NULL,'2026-02-01',NULL),
					('unknown','owner','unknown','Unknown',NULL,NULL,NULL,NULL,'2026-02-01',NULL),
					('foreign','other','pixel','Other','android',NULL,NULL,NULL,'2026-02-01',NULL)`,
			} {
				if _, err := db.Exec(statement); err != nil {
					t.Fatal(err)
				}
			}
			channel := &daemonChannel{db: db, connections: map[string]*daemonConnection{
				"c": {}, "desktop": {}, "foreign": {}, "unpersisted": {},
			}}
			handler := auth.RequireAuthenticated(auth.NewClient(topicTestIdentity{}), http.HandlerFunc(channel.phoneDevices))
			request := func(ctx context.Context, user string, status int) []byte {
				t.Helper()
				req := httptest.NewRequest(http.MethodGet, phoneDevicesPath+"?user_id=other", nil).WithContext(ctx)
				req.Header.Set("X-Test-User", user)
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, req)
				if response.Code != status {
					t.Fatalf("user %q: got %d, want %d: %s", user, response.Code, status, response.Body)
				}
				return response.Body.Bytes()
			}
			ctx := context.Background()
			var want, got any
			wantJSON := `{"phones":[
				{"id":"b","label":"Offline","machine_id":"offline","os":"android","arch":null,"hostname":null,"daemon_version":null,"created_at":"2026-02-01","last_seen_at":null,"online":false},
				{"id":"c","label":"Pixel","machine_id":"pixel","os":"Android 15","arch":"arm64","hostname":"pixel","daemon_version":"1.2","created_at":"2026-02-01","last_seen_at":"2026-02-03","online":true},
				{"id":"a","label":"Later","machine_id":"later","os":"android","arch":"","hostname":null,"daemon_version":null,"created_at":"2026-02-02","last_seen_at":null,"online":false}
			]}`
			if err := json.Unmarshal([]byte(wantJSON), &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(request(ctx, "owner", 200), &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("phone list = %#v, want %#v", got, want)
			}
			if got := string(request(ctx, "empty", 200)); got != "{\"phones\":[]}\n" {
				t.Fatalf("empty list = %s", got)
			}
			request(ctx, "", 401)

			// Hold the only connection so the storage read waits for its deadline.
			conn, err := db.Conn(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			deadline, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
			defer cancel()
			request(deadline, "owner", 504)
			if err := conn.Close(); err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			request(ctx, "owner", 503)
		})
	}
}
