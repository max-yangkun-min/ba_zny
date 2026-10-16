package sessionmcp

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"
)

func TestConnectorDispatchLockSpansStoresAndHonorsCancellation(t *testing.T) {
	one := &Store{Workspace: t.TempDir()}
	two := &Store{Workspace: one.Workspace}
	source := "plugin:connector.personal.crm/server"
	release, err := one.LockConnectorDispatch(context.Background(), Identity{UserID: "alice", SessionID: "one"}, source)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if unlock, err := two.LockConnectorDispatch(ctx, Identity{UserID: "alice", SessionID: "two"}, source); !errors.Is(err, context.DeadlineExceeded) {
		if unlock != nil {
			unlock()
		}
		t.Fatal("cross-store lock ignored", err)
	}
	// Another owner remains independent.
	other, err := two.LockConnectorDispatch(context.Background(), Identity{UserID: "bob"}, source)
	if err != nil {
		t.Fatal(err)
	}
	other()
	release()
	next, err := two.LockConnectorDispatch(context.Background(), Identity{UserID: "alice"}, source)
	if err != nil {
		t.Fatal(err)
	}
	next()
	if unlock, err := one.LockConnectorDispatch(context.Background(), Identity{UserID: "alice"}, "plugin:connector.crm/server"); err != nil || unlock != nil {
		t.Fatal("ordinary plugin took connector lock", err)
	}
}

func TestAdvisoryLocksReserveQueryPoolCapacity(t *testing.T) {
	db := new(sql.DB)
	db.SetMaxOpenConns(2)
	store := &Store{DB: db}
	release, err := store.reserveConnectorLock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if unlock, err := store.reserveConnectorLock(ctx); !errors.Is(err, context.DeadlineExceeded) {
		if unlock != nil {
			unlock()
		}
		t.Fatal("query capacity consumed by lock waiters", err)
	}
	release()
	next, err := store.reserveConnectorLock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	next()
	db.SetMaxOpenConns(1)
	if _, err := store.reserveConnectorLock(context.Background()); err == nil {
		t.Fatal("single-connection deadlock not rejected")
	}
}
