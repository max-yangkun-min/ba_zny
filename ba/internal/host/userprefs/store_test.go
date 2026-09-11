package userprefs

import (
	"context"
	"database/sql"
	"encoding/json"
	"testing"

	_ "modernc.org/sqlite"
)

// fixture mirrors the columns Alembic owns. Only one connection is allowed
// because a modernc ":memory:" database is per-connection.
func fixture(t *testing.T) *Store {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	database.SetMaxOpenConns(1)
	t.Cleanup(func() { database.Close() })
	if _, err := database.Exec(`
		CREATE TABLE user_preferences(user_id TEXT, "key" TEXT, value TEXT NOT NULL,
			updated_at TIMESTAMP, PRIMARY KEY(user_id,"key"));
		CREATE TABLE user_env_bucket(user_id TEXT, bucket TEXT, env_json TEXT NOT NULL,
			updated_at TIMESTAMP, PRIMARY KEY(user_id,bucket));
		CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, disable_tools_json TEXT)
	`); err != nil {
		t.Fatal(err)
	}
	return NewStore(database, false)
}

func TestPreferenceDistinguishesMissingFromEmpty(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()

	if _, found, err := store.Preference(ctx, "u1", "absent"); err != nil || found {
		t.Fatalf("missing preference reported found=%v err=%v", found, err)
	}
	if err := store.SetPreference(ctx, "u1", "empty", ""); err != nil {
		t.Fatal(err)
	}
	value, found, err := store.Preference(ctx, "u1", "empty")
	if err != nil || !found || value != "" {
		t.Fatalf("empty preference = %q found=%v err=%v", value, found, err)
	}
}

func TestSetPreferenceUpsertsInPlace(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	for _, want := range []string{"first", "second"} {
		if err := store.SetPreference(ctx, "u1", "k", want); err != nil {
			t.Fatal(err)
		}
		value, _, err := store.Preference(ctx, "u1", "k")
		if err != nil || value != want {
			t.Fatalf("value = %q err=%v, want %q", value, err, want)
		}
	}
	var rows int
	if err := store.DB.QueryRow(`SELECT COUNT(*) FROM user_preferences`).Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("rows = %d err=%v, want a single upserted row", rows, err)
	}
}

func tools(t *testing.T, store *Store, id string) []string {
	t.Helper()
	var raw sql.NullString
	if err := store.DB.QueryRow(`SELECT disable_tools_json FROM sessions WHERE id=?`, id).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	return decodeStringList(raw.String)
}

// The tool name must not be appended twice to a session that already carries
// it, and turning the preference back off must restore the original list.
func TestToolSyncIsIdempotentAcrossSessions(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	if _, err := store.DB.Exec(`INSERT INTO sessions VALUES
		('a','u1','["__blade_pref:hidden_todo"]'),
		('b','u1','["other"]'),
		('c','u1',NULL),
		('d','u1','not json'),
		('e','u2','[]')`); err != nil {
		t.Fatal(err)
	}

	if err := store.SetPreferenceWithToolSync(
		ctx, "u1", "ui.hide_todo", "true", "__blade_pref:hidden_todo", true); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b", "c", "d"} {
		got := tools(t, store, id)
		count := 0
		for _, name := range got {
			if name == "__blade_pref:hidden_todo" {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("session %s tools = %v, want the tool exactly once", id, got)
		}
	}
	if got := tools(t, store, "b"); len(got) != 2 || got[0] != "other" {
		t.Fatalf("session b tools = %v, want the unrelated tool preserved first", got)
	}
	if got := tools(t, store, "e"); len(got) != 0 {
		t.Fatalf("another user's session was rewritten: %v", got)
	}

	if err := store.SetPreferenceWithToolSync(
		ctx, "u1", "ui.hide_todo", "false", "__blade_pref:hidden_todo", false); err != nil {
		t.Fatal(err)
	}
	if got := tools(t, store, "a"); len(got) != 0 {
		t.Fatalf("session a tools = %v, want the tool removed", got)
	}
	if got := tools(t, store, "b"); len(got) != 1 || got[0] != "other" {
		t.Fatalf("session b tools = %v, want only the unrelated tool", got)
	}
}

// The preference and the session rows must not be able to disagree: a failure
// while rewriting sessions has to take the preference write down with it.
func TestToolSyncRollsBackThePreference(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	if _, err := store.DB.Exec(`INSERT INTO sessions VALUES ('a','u1','[]')`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(
		`CREATE TRIGGER reject_update BEFORE UPDATE ON sessions
		 BEGIN SELECT RAISE(ABORT,'session write rejected'); END`); err != nil {
		t.Fatal(err)
	}

	err := store.SetPreferenceWithToolSync(
		ctx, "u1", "ui.hide_todo", "true", "__blade_pref:hidden_todo", true)
	if err == nil {
		t.Fatal("expected the session write failure to surface")
	}
	if _, found, err := store.Preference(ctx, "u1", "ui.hide_todo"); err != nil || found {
		t.Fatalf("preference survived a failed transaction: found=%v err=%v", found, err)
	}
}

// A hand-edited or truncated env_json must degrade the way the Python readers
// degrade: an empty map for one bucket, a skipped row in the listing.
func TestEnvBucketToleratesUnusableRows(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	if _, err := store.DB.Exec(`INSERT INTO user_env_bucket VALUES
		('u1','broken','{not json',NULL),
		('u1','array','["a"]',NULL),
		('u1','global','{"A":"1"}',NULL)`); err != nil {
		t.Fatal(err)
	}

	for _, bucket := range []string{"broken", "array", "absent"} {
		env, err := store.EnvBucket(ctx, "u1", bucket)
		if err != nil || len(env) != 0 || env == nil {
			t.Fatalf("bucket %s = %v err=%v, want an empty non-nil map", bucket, env, err)
		}
	}
	buckets, err := store.EnvBuckets(ctx, "u1")
	if err != nil {
		t.Fatal(err)
	}
	if len(buckets) != 1 || buckets[0].Name != "global" || buckets[0].Env["A"] != "1" {
		t.Fatalf("listing = %v, want only the usable bucket", buckets)
	}
}

func TestEnvBucketRoundTripAndOrdering(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	for _, name := range []string{"skill-b", "global", "skill-a"} {
		if err := store.SetEnvBucket(ctx, "u1", name, map[string]string{"K": name}); err != nil {
			t.Fatal(err)
		}
	}
	buckets, err := store.EnvBuckets(ctx, "u1")
	if err != nil {
		t.Fatal(err)
	}
	var order []string
	for _, bucket := range buckets {
		order = append(order, bucket.Name)
	}
	if len(order) != 3 || order[0] != "global" || order[1] != "skill-a" || order[2] != "skill-b" {
		t.Fatalf("order = %v, want ascending bucket names", order)
	}

	if err := store.SetEnvBucket(ctx, "u1", "global", map[string]string{}); err != nil {
		t.Fatal(err)
	}
	var raw string
	if err := store.DB.QueryRow(
		`SELECT env_json FROM user_env_bucket WHERE user_id='u1' AND bucket='global'`).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if raw != "{}" {
		t.Fatalf("stored env_json = %s, want an empty JSON object", raw)
	}
	if err := store.DeleteEnvBucket(ctx, "u1", "global"); err != nil {
		t.Fatal(err)
	}
	if buckets, err := store.EnvBuckets(ctx, "u1"); err != nil || len(buckets) != 2 {
		t.Fatalf("after delete: %v err=%v", buckets, err)
	}
}

// The non-ASCII path is the reason writes must not use Go's HTML-escaping
// encoder defaults anywhere the value is compared with Python's output.
func TestEnvValuesSurviveNonASCIIAndMarkup(t *testing.T) {
	store := fixture(t)
	ctx := context.Background()
	want := map[string]string{"A": "<b>&中文</b>", "B": "line\nbreak"}
	if err := store.SetEnvBucket(ctx, "u1", "global", want); err != nil {
		t.Fatal(err)
	}
	got, err := store.EnvBucket(ctx, "u1", "global")
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range want {
		if got[name] != value {
			t.Fatalf("env[%s] = %q, want %q", name, got[name], value)
		}
	}
}

func TestPostgreSQLPlaceholderRewrite(t *testing.T) {
	store := &Store{PostgreSQL: true}
	got := store.query(`SELECT value FROM user_preferences WHERE user_id=? AND "key"=?`)
	want := `SELECT value FROM user_preferences WHERE user_id=$1 AND "key"=$2`
	if got != want {
		t.Fatalf("query = %q, want %q", got, want)
	}
}

// decodeStringList follows the decode already shipped in sessions.Reader, so
// both Go readers of disable_tools_json agree. That deliberately differs from
// Python for one unreachable case: bool is a subclass of int there, so a
// hand-edited row containing true would keep "True". Nothing writes a
// non-string into this column.
func TestDecodeStringListMatchesTheSessionIndex(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"", "[]"},
		{"null", "[]"},
		{"not json", "[]"},
		{`{"a":1}`, "[]"},
		{`["a",1,true,null,"b"]`, `["a","1","b"]`},
	} {
		encoded, err := json.Marshal(append([]string{}, decodeStringList(tc.raw)...))
		if err != nil {
			t.Fatal(err)
		}
		if string(encoded) != tc.want {
			t.Fatalf("decode(%q) = %s, want %s", tc.raw, encoded, tc.want)
		}
	}
}
