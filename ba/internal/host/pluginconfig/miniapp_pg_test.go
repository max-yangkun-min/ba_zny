package pluginconfig

import (
	"context"
	"database/sql"
	_ "github.com/jackc/pgx/v5/stdlib"
	"os"
	"testing"
)

func TestMiniappSecretsPostgres(t *testing.T) {
	dsn := os.Getenv("PACK_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("set PACK_TEST_POSTGRES to a temporary database")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// The caller supplies an isolated temporary database, never the product DB.
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS plugin_configuration(org_id TEXT,owner_id TEXT,plugin_id TEXT,scope TEXT,ciphertext TEXT,revision BIGINT,status TEXT,PRIMARY KEY(org_id,owner_id,plugin_id,scope))`); err != nil {
		t.Fatal(err)
	}
	keys, err := LoadKeys(t.TempDir(), t.TempDir(), false)
	if err != nil {
		t.Fatal(err)
	}
	s := &Store{DB: db, Keys: keys}
	ctx := context.Background()
	for _, value := range []string{"pg-private", "replacement", ""} {
		if err = s.SetMiniappSecret(ctx, "pg-search", "token", value, []string{"http://search.intra:80"}); err != nil {
			t.Fatal(err)
		}
		got, e := s.MiniappSecret(ctx, "pg-search", "token")
		if e != nil || got.Value != value {
			t.Fatal(got, e)
		}
	}
}
