package pluginconfig

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
)

func TestPurgeLegacyMailSQLite(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "mail.db")+"?_pragma=busy_timeout(10000)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	verifyLegacyMailCleanup(t, db)
}
func TestPurgeLegacyMailPostgres(t *testing.T) {
	endpoint := os.Getenv("BLADE_AGENT_TEST_PG_URL")
	if endpoint == "" {
		t.Skip("未配置临时 PostgreSQL")
	}
	config, err := pgx.ParseConfig(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	admin := stdlib.OpenDB(*config)
	defer admin.Close()
	schema := fmt.Sprintf("mail_cleanup_%d", time.Now().UnixNano())
	if _, err = admin.Exec(`CREATE SCHEMA ` + schema); err != nil {
		t.Fatal(err)
	}
	defer admin.Exec(`DROP SCHEMA ` + schema + ` CASCADE`)
	config.RuntimeParams["search_path"] = schema
	db := stdlib.OpenDB(*config)
	defer db.Close()
	verifyLegacyMailCleanup(t, db)
}
func verifyLegacyMailCleanup(t *testing.T, db *sql.DB) {
	t.Helper()
	ctx := context.Background()
	exec := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE session_index_migrations(name TEXT PRIMARY KEY,version INTEGER NOT NULL,applied_at TEXT NOT NULL)`)
	exec(`CREATE TABLE plugin_configuration(owner_id TEXT,plugin_id TEXT,ciphertext TEXT)`)
	// 缺表故障必须回滚已删配置和准备标记，允许下次重试。
	exec(`INSERT INTO plugin_configuration VALUES('alice','connector.builtin.qq-mail','old')`)
	if err := PurgeLegacyMail(ctx, db); err == nil {
		t.Fatal("清理失败不应标记成功")
	}
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM plugin_configuration`).Scan(&n); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	exec(`CREATE TABLE connector_connection(owner_id TEXT,connector_id TEXT,state_ciphertext TEXT)`)
	for _, owner := range []string{"alice", "bob"} {
		for _, name := range []string{"connector.builtin.qq-mail", "connector.builtin.netease-mail", "connector.builtin.feishu", "connector.personal.other"} {
			if _, err := db.Exec(`INSERT INTO plugin_configuration VALUES($1,$2,'private')`, owner, name); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`INSERT INTO connector_connection VALUES($1,$2,'private')`, owner, name); err != nil {
				t.Fatal(err)
			}
		}
	}
	var wg sync.WaitGroup
	failures := make(chan error, 8)
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); failures <- PurgeLegacyMail(ctx, db) }()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, table := range []string{"plugin_configuration", "connector_connection"} {
		if err := db.QueryRow(`SELECT count(*) FROM ` + table).Scan(&n); err != nil || n != 4 {
			t.Fatal("应只留下飞书与其他连接器", table, n, err)
		}
	}
	exec(`INSERT INTO connector_connection VALUES('alice','connector.builtin.qq-mail','new-managed')`)
	exec(`INSERT INTO plugin_configuration VALUES('alice','connector.builtin.netease-mail','new')`)
	for range 2 {
		if err := PurgeLegacyMail(ctx, db); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.QueryRow(`SELECT count(*) FROM connector_connection WHERE state_ciphertext='new-managed'`).Scan(&n); err != nil || n != 1 {
		t.Fatal("重启删除了新绑定", n, err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM plugin_configuration WHERE ciphertext='new'`).Scan(&n); err != nil || n != 1 {
		t.Fatal("重启重复清理", n, err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM session_index_migrations`).Scan(&n); err != nil || n != 1 {
		t.Fatal("单点准备标记错误", n, err)
	}
}
