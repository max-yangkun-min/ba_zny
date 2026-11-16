package personalmodels

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	_ "github.com/jackc/pgx/v5/stdlib"
	_ "modernc.org/sqlite"
)

func modelStore(t *testing.T, postgres bool) *Store {
	t.Helper()
	driver, dsn := "sqlite", ":memory:"
	if postgres {
		driver = "pgx"
		dsn = os.Getenv("BLADE_TEST_POSTGRES_URL")
		if dsn == "" {
			t.Skip("BLADE_TEST_POSTGRES_URL not configured")
		}
		admin, e := sql.Open(driver, dsn)
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { admin.Close() })
		schema := fmt.Sprintf("personal_models_%d", time.Now().UnixNano())
		if _, e = admin.Exec("CREATE SCHEMA " + schema); e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { admin.Exec("DROP SCHEMA " + schema + " CASCADE") })
		u, e := url.Parse(dsn)
		if e != nil {
			t.Fatal(e)
		}
		q := u.Query()
		q.Set("search_path", schema)
		u.RawQuery = q.Encode()
		dsn = u.String()
	}
	db, e := sql.Open(driver, dsn)
	if e != nil {
		t.Fatal(e)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	binary := "BLOB"
	if postgres {
		binary = "BYTEA"
	}
	_, e = db.Exec(`CREATE TABLE personal_models(user_id TEXT,id TEXT,base_url TEXT NOT NULL,model TEXT NOT NULL,context_window INTEGER NOT NULL,encrypted_key ` + binary + `,PRIMARY KEY(user_id,id));
 CREATE TABLE user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TIMESTAMP,PRIMARY KEY(user_id,"key"));`)
	if e != nil {
		t.Fatal(e)
	}
	s, e := New(userprefs.NewStore(db, postgres), bytes.Repeat([]byte("s"), 32))
	if e != nil {
		t.Fatal(e)
	}
	return s
}
func TestModelCredentialsAndDeletionStayWithOwner(t *testing.T) {
	for _, postgres := range []bool{false, true} {
		t.Run(fmt.Sprint("postgres=", postgres), func(t *testing.T) {
			s := modelStore(t, postgres)
			ctx := context.Background()
			m, e := s.Create(ctx, "alice", Model{BaseURL: "https://model.example/v1", Model: "chat", ContextWindow: 8192}, "synthetic-secret")
			if e != nil {
				t.Fatal(e)
			}
			list, e := s.List(ctx, "bob")
			if e != nil || len(list) != 0 {
				t.Fatalf("foreign list=%v %v", list, e)
			}
			var encrypted []byte
			if e = s.prefs.DB.QueryRow("SELECT encrypted_key FROM personal_models WHERE id=$1", m.ID).Scan(&encrypted); e != nil {
				t.Fatal(e)
			}
			if bytes.Contains(encrypted, []byte("synthetic-secret")) {
				t.Fatal("stored plaintext")
			}
			key, window := "replacement", 4096
			if _, e = s.Update(ctx, "bob", m.ID, &key, nil); !errors.Is(e, ErrUnavailable) {
				t.Fatalf("foreign key update: %v", e)
			}
			if _, e = s.Update(ctx, "bob", m.ID, nil, &window); !errors.Is(e, ErrUnavailable) {
				t.Fatalf("foreign window update: %v", e)
			}
			if e = s.Delete(ctx, "bob", m.ID); !errors.Is(e, ErrUnavailable) {
				t.Fatalf("foreign delete: %v", e)
			}
			if _, _, e = s.Resolve(ctx, "bob", m.ID); !errors.Is(e, ErrUnavailable) {
				t.Fatalf("foreign resolve: %v", e)
			}
			if _, e = s.Update(ctx, "alice", m.ID, &key, nil); e != nil {
				t.Fatal(e)
			}
			if _, e = s.Update(ctx, "alice", m.ID, nil, &window); e != nil {
				t.Fatal(e)
			}
			current, credential, e := s.Resolve(ctx, "alice", m.ID)
			if e != nil || credential != key || current.ContextWindow != window {
				t.Fatalf("resolved=%v %q %v", current, credential, e)
			}
			// A swapped ciphertext cannot grant another account the credential.
			if _, e = s.prefs.DB.Exec("UPDATE personal_models SET user_id='bob' WHERE id=$1", m.ID); e != nil {
				t.Fatal(e)
			}
			if _, _, e = s.Resolve(ctx, "bob", m.ID); e == nil {
				t.Fatal("credential binding accepted another user")
			}
			if _, e = s.prefs.DB.Exec("UPDATE personal_models SET user_id='alice' WHERE id=$1", m.ID); e != nil {
				t.Fatal(e)
			}
			if e = s.prefs.SetPreference(ctx, "alice", "preferred_model", m.ID); e != nil {
				t.Fatal(e)
			}
			if e = s.prefs.SetPreference(ctx, "bob", "preferred_model", m.ID); e != nil {
				t.Fatal(e)
			}
			if e = s.Delete(ctx, "alice", m.ID); e != nil {
				t.Fatal(e)
			}
			if _, found, e := s.prefs.Preference(ctx, "alice", "preferred_model"); e != nil || found {
				t.Fatalf("deleted preference=%v %v", found, e)
			}
			if _, found, e := s.prefs.Preference(ctx, "bob", "preferred_model"); e != nil || !found {
				t.Fatalf("foreign preference=%v %v", found, e)
			}
			if _, _, e = s.Resolve(ctx, "alice", m.ID); !errors.Is(e, ErrUnavailable) {
				t.Fatalf("deleted resolve: %v", e)
			}
		})
	}
}
func TestNormalizePersonalServiceURL(t *testing.T) {
	for _, value := range []string{"http://model.example/v1", "https://127.0.0.1/v1", "https://[::ffff:10.0.0.1]", "https://100.100.100.200", "https://user:secret@model.example/v1", "https://model.example:8443/v1", "https://model.example/v1?secret=key", "https://model.example/v1#x", "https://model.example:invalid", "https://model.local/v1"} {
		if _, e := NormalizeURL(value); e == nil {
			t.Errorf("unsafe URL accepted %q", value)
		}
	}
	for _, value := range []string{"https://model.example/v1/", "https://model.example/"} {
		normalized, e := NormalizeURL(value)
		if e != nil || normalized != strings.TrimRight(value, "/") {
			t.Errorf("normalized %q=%q %v", value, normalized, e)
		}
	}
}
