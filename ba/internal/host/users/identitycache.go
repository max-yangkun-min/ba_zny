package users

import (
	"sync"
	"time"
)

// identityCache answers the per-request landing without a database round trip.
//
// Why this exists: every authenticated request resolves its identity, and a
// real page load issues a dozen calls per round. Without a cache the whole page
// load rate lands on oauth_accounts + users, and Resolve's fixed 500ms budget is
// spent queueing rather than querying — at 512 users the budget expires and the
// request fails as 503 "user database is busy" while neither Postgres nor the
// CPU is saturated. One row per user, read once and reused, removes that queue.
//
// Correctness rules, in order of importance:
//
//  1. The fingerprint decides. A cached user is only returned when the incoming
//     Identity matches every field that Resolve compares, so the cache can never
//     accept a stale profile that the database path would have rewritten. This
//     is what makes "one row per user, shared across credentials" safe: the
//     only thing a shared entry can do is confirm that nothing changed.
//  2. The TTL bounds cross-process staleness. Writes inside this process call
//     invalidateIdentity, so the owner always sees their own change; other
//     processes' writes (admin rename, OAuth profile sync) show up within the
//     TTL.
//  3. Negative results are never cached, so a user created by another process
//     is picked up on the next request.
//
// The cache is safe for concurrent use. Users return it by value, so callers can
// never mutate a shared entry.
type identityCache struct {
	mu      sync.Mutex
	entries map[identityKey]identityEntry
}

type identityKey struct{ provider, subject string }

type identityEntry struct {
	user      User
	print     fingerprint
	expiresAt time.Time
}

func (s *Store) identityCache() *identityCache {
	s.identityOnce.Do(func() {
		s.identity = &identityCache{entries: make(map[identityKey]identityEntry, 256)}
	})
	return s.identity
}

// presence records which optional Identity fields arrived as non-nil. A nil
// pointer and a pointer to "" are different inputs to Resolve, so a missing
// field must never be mistaken for a matching one.
const (
	fieldAvatar = 1 << iota
	fieldDisplayName
	fieldUnionID
)

type fingerprint struct {
	username    string
	avatar      string
	displayName string
	unionID     string
	presence    uint8
	syncDisplay bool
}

func fingerprintOf(in Identity) fingerprint {
	f := fingerprint{
		username:    in.Username,
		syncDisplay: in.SyncDisplayName,
	}
	if in.AvatarURL != nil {
		f.avatar = *in.AvatarURL
		f.presence |= fieldAvatar
	}
	if in.DisplayName != nil {
		f.displayName = *in.DisplayName
		f.presence |= fieldDisplayName
	}
	if in.UnionID != nil {
		f.unionID = *in.UnionID
		f.presence |= fieldUnionID
	}
	return f
}

func (s *Store) cachedIdentity(in Identity) (User, bool) {
	cache := s.identityCache()
	key := identityKey{provider: in.Provider, subject: in.Subject}

	cache.mu.Lock()
	entry, ok := cache.entries[key]
	cache.mu.Unlock()
	if !ok {
		return User{}, false
	}
	if !time.Now().Before(entry.expiresAt) {
		cache.mu.Lock()
		delete(cache.entries, key)
		cache.mu.Unlock()
		return User{}, false
	}
	// The fingerprint is the gate, not the TTL: an entry whose profile changed
	// must be re-resolved exactly as the database path would.
	if entry.print != fingerprintOf(in) {
		return User{}, false
	}
	return entry.user, true
}

// rememberIdentity stores a landing that the database path has just confirmed.
// Callers pass the Identity exactly as resolved, so the stored fingerprint is
// the one Resolve would have compared.
func (s *Store) rememberIdentity(in Identity, user User) {
	if user.ID == "" {
		return
	}
	cache := s.identityCache()
	key := identityKey{provider: in.Provider, subject: in.Subject}
	now := time.Now()

	cache.mu.Lock()
	defer cache.mu.Unlock()
	if len(cache.entries) >= identityCacheMax {
		cache.evictExpiredLocked(now)
		if len(cache.entries) >= identityCacheMax {
			cache.evictOldestLocked()
		}
	}
	cache.entries[key] = identityEntry{user: user, print: fingerprintOf(in), expiresAt: now.Add(identityTTL)}
}

// InvalidateIdentity drops the entry for a subject this process just wrote, so
// the writer's next request lands on the database instead of a stale row.
func (s *Store) InvalidateIdentity(provider, subject string) {
	cache := s.identityCache()
	cache.mu.Lock()
	delete(cache.entries, identityKey{provider: provider, subject: subject})
	cache.mu.Unlock()
}

func (c *identityCache) evictExpiredLocked(now time.Time) {
	for key, entry := range c.entries {
		if !now.Before(entry.expiresAt) {
			delete(c.entries, key)
		}
	}
}

// evictOldestLocked sheds a quarter of the map when it is full. Map iteration
// order is randomised, so this is a cheap approximate expiry rather than a real
// LRU: the cost of being wrong is one database landing, not a correctness bug.
func (c *identityCache) evictOldestLocked() {
	drop := len(c.entries) / 4
	if drop < 1 {
		drop = 1
	}
	for key := range c.entries {
		delete(c.entries, key)
		drop--
		if drop == 0 {
			return
		}
	}
}
