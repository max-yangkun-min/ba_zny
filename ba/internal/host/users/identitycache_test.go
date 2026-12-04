package users

import (
	"context"
	"testing"
	"time"
)

// blockingStore builds a store whose database is closed, so any landing that
// reaches SQL fails loudly. It is the instrument for "did this request hit the
// database": a cached resolution must succeed, an uncached one must not.
func closedStore(t *testing.T) *Store {
	t.Helper()
	s := sqliteStore(t)
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestSecondLandingIsServedFromCache(t *testing.T) {
	s := sqliteStore(t)
	in := Identity{Provider: "casdoor", Subject: "cached", Username: "cached", DisplayName: textPtr("Cached"), SyncDisplayName: true}
	first, err := s.Resolve(context.Background(), in)
	if err != nil {
		t.Fatal(err)
	}
	// The write path remembers the landing; cutting the database proves the
	// second request did not touch it.
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	second, err := s.Resolve(context.Background(), in)
	if err != nil {
		t.Fatalf("cached landing reached the database: %v", err)
	}
	if second.ID != first.ID || second.Username != first.Username {
		t.Fatalf("cached landing = %+v, want %+v", second, first)
	}
}

func TestChangedProfileBypassesCache(t *testing.T) {
	s := sqliteStore(t)
	in := Identity{Provider: "casdoor", Subject: "rename", Username: "rename", DisplayName: textPtr("Old"), SyncDisplayName: true}
	if _, err := s.Resolve(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	// Same subject, different display name: the fingerprint no longer matches,
	// so the request must fall through to the database. Reaching it is the
	// assertion — a stale cache hit would silently succeed here.
	changed := in
	changed.DisplayName = textPtr("New")
	if _, err := s.Resolve(context.Background(), changed); err == nil {
		t.Fatal("changed profile was served from the cache instead of re-resolving")
	}
}

func TestNilAndEmptyProfileFieldsDiffer(t *testing.T) {
	s := sqliteStore(t)
	in := Identity{Provider: "casdoor", Subject: "presence", Username: "presence"}
	if _, err := s.Resolve(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	withAvatar := in
	withAvatar.AvatarURL = textPtr("")
	if _, err := s.Resolve(context.Background(), withAvatar); err == nil {
		t.Fatal("an explicitly empty avatar matched an absent one")
	}
}

func TestWithoutIdentityCacheForcesDatabase(t *testing.T) {
	s := sqliteStore(t)
	in := Identity{Provider: "casdoor", Subject: "forced", Username: "forced"}
	if _, err := s.Resolve(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Resolve(context.Background(), in, WithoutIdentityCache()); err == nil {
		t.Fatal("WithoutIdentityCache was ignored")
	}
}

func TestExpiredEntryIsReResolved(t *testing.T) {
	s := closedStore(t)
	in := Identity{Provider: "casdoor", Subject: "expired", Username: "expired"}
	cache := s.identityCache()
	key := identityKey{provider: in.Provider, subject: in.Subject}
	cache.mu.Lock()
	cache.entries[key] = identityEntry{user: User{ID: "u1", Username: "expired"}, print: fingerprintOf(in), expiresAt: time.Now().Add(-time.Second)}
	cache.mu.Unlock()
	if _, err := s.Resolve(context.Background(), in); err == nil {
		t.Fatal("expired entry was still served")
	}
}

func TestInvalidateIdentityDropsTheEntry(t *testing.T) {
	s := closedStore(t)
	in := Identity{Provider: "casdoor", Subject: "invalidated", Username: "invalidated"}
	s.rememberIdentity(in, User{ID: "u1", Username: "invalidated"})
	if _, err := s.Resolve(context.Background(), in); err != nil {
		t.Fatalf("cached landing failed: %v", err)
	}
	s.InvalidateIdentity(in.Provider, in.Subject)
	if _, err := s.Resolve(context.Background(), in); err == nil {
		t.Fatal("invalidate left the entry in place")
	}
}

func TestCacheIsBounded(t *testing.T) {
	s := closedStore(t)
	cache := s.identityCache()
	for i := 0; i < identityCacheMax+500; i++ {
		key := identityKey{provider: "casdoor", subject: string(rune(i))}
		s.rememberIdentity(Identity{Provider: key.provider, Subject: key.subject, Username: "u"}, User{ID: key.subject})
	}
	cache.mu.Lock()
	size := len(cache.entries)
	cache.mu.Unlock()
	if size > identityCacheMax {
		t.Fatalf("cache grew to %d entries, over the %d bound", size, identityCacheMax)
	}
}

func TestConcurrentLandingsShareOneEntry(t *testing.T) {
	s := closedStore(t)
	in := Identity{Provider: "casdoor", Subject: "shared", Username: "shared"}
	s.rememberIdentity(in, User{ID: "u1", Username: "shared"})
	done := make(chan error, 64)
	for i := 0; i < cap(done); i++ {
		go func() {
			_, err := s.Resolve(context.Background(), in)
			done <- err
		}()
	}
	for i := 0; i < cap(done); i++ {
		if err := <-done; err != nil {
			t.Fatalf("concurrent cached landing failed: %v", err)
		}
	}
}
