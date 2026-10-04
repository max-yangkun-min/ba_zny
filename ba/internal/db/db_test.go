package db

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestResolveURL(t *testing.T) {
	for _, tc := range []struct{ name, configured, driver, dsn string }{
		{"postgres", "postgres://u:p@db/x", "pgx", "postgresql://u:p@db/x"},
		{"postgresql", "postgresql://u:p@db/x", "pgx", "postgresql://u:p@db/x"},
		{"psycopg", "postgresql+psycopg://u:p@db/x", "pgx", "postgresql://u:p@db/x"},
		{"sqlite", "sqlite", "sqlite", "/tmp/ws/.sessions.db"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, got, err := ResolveURL("/tmp/ws", tc.configured)
			if err != nil || d != tc.driver || got != tc.dsn {
				t.Fatalf("%s %s %v", d, got, err)
			}
		})
	}
}

func TestRedactURL(t *testing.T) {
	for _, raw := range []string{"postgresql://u:secret@db/app?password=querysecret&sslmode=require", "postgresql://u:p@db/app?sslpassword=secret&sslmode=require"} {
		if got := RedactURL(raw); strings.Contains(got, "secret") {
			t.Fatalf("credential leaked: %q", got)
		}
	}
	if _, _, err := ResolveURL("", "postgresql://user:secret%zz@db/app"); err == nil || strings.Contains(err.Error(), "secret") {
		t.Fatalf("malformed URL leaked credentials: %v", err)
	}
}

func TestFreshSQLiteReadinessRetry(t *testing.T) {
	workspace := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	writer, err := sql.Open("sqlite", filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	writer.SetMaxOpenConns(1)
	// The migration writer must tolerate the reader's initial WAL setup.
	if _, err := writer.ExecContext(ctx, "PRAGMA busy_timeout=5000"); err != nil {
		t.Fatal(err)
	}
	migrated := make(chan error, 1)
	go func() {
		time.Sleep(100 * time.Millisecond)
		_, err := writer.ExecContext(ctx, "CREATE TABLE sessions(id text); CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES ('"+RequiredRevision+"')")
		migrated <- err
		if err != nil {
			cancel()
		}
	}()
	database, err := Open(ctx, Options{Workspace: workspace})
	if migrationErr := <-migrated; migrationErr != nil {
		t.Fatalf("create sessions schema: %v", migrationErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	database.Close()
}

func TestSQLiteReadinessCancellation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	_, err := Open(ctx, Options{Workspace: t.TempDir()})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v", err)
	}
}

func TestSQLiteConfigurationFailureIsNotRetried(t *testing.T) {
	_, err := Open(context.Background(), Options{Workspace: filepath.Join(t.TempDir(), "missing")})
	if err == nil || !strings.Contains(err.Error(), "unable to open database file") {
		t.Fatalf("got %v", err)
	}
}

func TestCheckRevision(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err = database.Exec(`CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES ('old')`); err != nil {
		t.Fatal(err)
	}
	if err := CheckRevision(context.Background(), database); err == nil {
		t.Fatal("stale revision accepted")
	}
}

func TestRequiredRevisionMatchesAlembicHead(t *testing.T) {
	files, err := filepath.Glob("../../../server/alembic/versions/*.py")
	if err != nil || len(files) == 0 {
		t.Fatalf("find alembic versions: %v", err)
	}
	revisionRE := regexp.MustCompile(`(?m)^revision\s*(?::[^=]+)?=\s*["']([A-Za-z0-9_]+)["']`)
	downRE := regexp.MustCompile(`(?m)^down_revision\s*(?::[^=]+)?=\s*(.+)$`)
	var revisions []string
	referenced := map[string]bool{}
	for _, file := range files {
		b, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		s := string(b)
		m := revisionRE.FindStringSubmatch(s)
		if len(m) == 0 {
			continue
		}
		revisions = append(revisions, m[1])
		if d := downRE.FindStringSubmatch(s); len(d) > 0 {
			for _, ref := range regexp.MustCompile(`["']([A-Za-z0-9_]+)["']`).FindAllStringSubmatch(d[1], -1) {
				referenced[ref[1]] = true
			}
		}
	}
	var heads []string
	for _, rev := range revisions {
		if !referenced[rev] {
			heads = append(heads, rev)
		}
	}
	if len(heads) != 1 || heads[0] != RequiredRevision {
		t.Fatalf("heads=%v required=%s", heads, RequiredRevision)
	}
}

func TestSQLiteReadinessRequiresMigrationHead(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	ctx := context.Background()
	if _, err := database.Exec("CREATE TABLE sessions(id text)"); err != nil {
		t.Fatal(err)
	}
	if err := CheckSQLiteSchema(ctx, database); !errors.Is(err, errSQLiteSchemaMissing) {
		t.Fatalf("sessions without migration accepted: %v", err)
	}
	if _, err := database.Exec("CREATE TABLE alembic_version(version_num text); INSERT INTO alembic_version VALUES('old')"); err != nil {
		t.Fatal(err)
	}
	if err := CheckSQLiteSchema(ctx, database); !errors.Is(err, errSQLiteSchemaMissing) {
		t.Fatalf("stale revision accepted: %v", err)
	}
	if _, err := database.Exec("UPDATE alembic_version SET version_num=?", RequiredRevision); err != nil {
		t.Fatal(err)
	}
	if err := CheckSQLiteSchema(ctx, database); err != nil {
		t.Fatal(err)
	}
}
