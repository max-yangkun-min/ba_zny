package server

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/consumer"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

func TestRunnerSchemaPreparationConcurrentFallbacks(t *testing.T) {
	for _, pg := range []bool{false, true} {
		t.Run(fmt.Sprintf("pg=%v", pg), func(t *testing.T) {
			c, writes := finalizationFixtureDB(t, pg)
			if pg {
				// Warm separate physical connections so connection startup
				// cannot serialize away concurrent catalog creation.
				c.DB.SetMaxIdleConns(8)
				var connections []*sql.Conn
				for range 8 {
					connection, err := c.DB.Conn(context.Background())
					if err != nil {
						t.Fatal(err)
					}
					connections = append(connections, connection)
				}
				for _, connection := range connections {
					connection.Close()
				}
			} else {
				// Match the production SQLite writer pool.
				c.DB.SetMaxOpenConns(1)
			}
			// Exercise first creation, not only IF NOT EXISTS on an existing
			// schema: PostgreSQL's catalog inserts can otherwise hide the race.
			for _, table := range []string{"session_event_progress", "session_pending_finalization", "session_memory_index_pending", "session_run_waiters", "session_event_scan"} {
				if _, err := c.DB.Exec("DROP TABLE " + table); err != nil {
					t.Fatal(err)
				}
			}
			mux := http.NewServeMux()
			RegisterRunnerMaintenanceHandlers(mux, c, writes, consumer.Finalizer{})
			key := []byte("schema-preparation-test-key")
			handler := runnerServiceAuth(key, mux)
			unauthorized := httptest.NewRecorder()
			handler.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodPost,
				"/api/internal/runner/maintenance/prepare-schema", nil))
			if unauthorized.Code != http.StatusUnauthorized {
				t.Fatalf("schema preparation bypassed service auth: %d", unauthorized.Code)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			request := func(ctx context.Context, operation string) *httptest.ResponseRecorder {
				response := httptest.NewRecorder()
				req := httptest.NewRequestWithContext(ctx, http.MethodPost,
					"/api/internal/runner/maintenance/"+operation, nil)
				req.Header.Set("Authorization", serviceauth.Bearer(key))
				handler.ServeHTTP(response, req)
				return response
			}
			prepareTogether := func() {
				t.Helper()
				const workers = 8
				start := make(chan struct{})
				results := make(chan *httptest.ResponseRecorder, workers)
				var started sync.WaitGroup
				started.Add(workers)
				for worker := range workers {
					go func() {
						started.Done()
						<-start
						operation := "prepare-schema"
						if worker == 0 {
							operation = "prepare"
						}
						results <- request(ctx, operation)
					}()
				}
				started.Wait()
				close(start)
				for range workers {
					select {
					case response := <-results:
						if response.Code != http.StatusOK {
							t.Errorf("concurrent prepare: %d %s", response.Code, response.Body)
						}
					case <-ctx.Done():
						t.Fatal(ctx.Err())
					}
				}
			}
			prepareTogether()
			if _, err := c.DB.Exec(`INSERT INTO session_run_waiters VALUES('s1','r1','board','waiting')`); err != nil {
				t.Fatal(err)
			}
			prepareTogether()
			var state string
			if err := c.DB.QueryRow(`SELECT state FROM session_run_waiters WHERE run_id='r1'`).Scan(&state); err != nil || state != "waiting" {
				t.Fatalf("repeated prepare changed data: state=%q error=%v", state, err)
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":false`) {
				t.Fatalf("schema preparation activated recovery: %s", response.Body)
			}
			// A peer already selected its timeout fallback while the daemon
			// was slow, but its request reaches Go only after activation.
			waiting, sendPeer := make(chan struct{}), make(chan struct{})
			releasePeer := sync.OnceFunc(func() { close(sendPeer) })
			defer releasePeer()
			peerResult := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				close(waiting)
				<-sendPeer
				peerResult <- request(ctx, "prepare-schema")
			}()
			<-waiting
			if response := request(ctx, "activate"); response.Code != http.StatusOK {
				t.Fatalf("activate: %s", response.Body)
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":true`) {
				t.Fatalf("activate did not publish ready: %s", response.Body)
			}
			releasePeer()
			select {
			case response := <-peerResult:
				if response.Code != http.StatusOK {
					t.Fatalf("late peer preparation: %d %s", response.Code, response.Body)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":true`) {
				t.Fatalf("late peer reset recovery readiness: %s", response.Body)
			}
			// A real daemon restart still resets readiness before recovery.
			if response := request(ctx, "prepare"); response.Code != http.StatusOK {
				t.Fatalf("daemon restart preparation: %d %s", response.Code, response.Body)
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":false`) {
				t.Fatalf("daemon restart left recovery ready: %s", response.Body)
			}
			if response := request(ctx, "tick"); response.Code != http.StatusOK {
				t.Fatalf("tick during recovery: %s", response.Body)
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":false`) {
				t.Fatalf("tick reopened recovery readiness: %s", response.Body)
			}
			request(ctx, "activate")

			// A failed callback must release the existing maintenance lock and
			// keep recovery unready; the next explicit attempt can succeed.
			failed, fail := context.WithCancel(ctx)
			fail()
			if response := request(failed, "prepare"); response.Code != http.StatusBadRequest {
				t.Fatalf("cancelled preparation: %d %s", response.Code, response.Body)
			}
			if response := request(ctx, "status"); !strings.Contains(response.Body.String(), `"ready":false`) {
				t.Fatalf("failed preparation left ready: %s", response.Body)
			}
			if response := request(ctx, "prepare"); response.Code != http.StatusOK {
				t.Fatalf("prepare after failure: %d %s", response.Code, response.Body)
			}
		})
	}
}
