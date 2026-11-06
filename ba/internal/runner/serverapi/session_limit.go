package serverapi

import (
	"context"
	"errors"
	"sync"
	"time"
)

// sessionLimitTTL bounds how long a resolved limit is reused. Admission runs at
// every run start, so an uncached read would put a database query on that path.
// The value only changes when an administrator edits it, and a stale value
// self-corrects within one TTL.
const sessionLimitTTL = 10 * time.Second

type cachedLimit struct {
	value   int
	expires time.Time
}

// sessionLimits serializes the per-user cache. It is keyed by user id so a
// change for one user never disturbs another. Client values are copied when a
// call is redirected, so the cache lives behind a pointer: the copy shares the
// same entries and the lock is never duplicated.
type sessionLimits struct {
	mu    sync.Mutex
	items map[string]cachedLimit
}

// SessionLimit reports the configured concurrent-session limit for one user.
// A zero result means the limit could not be resolved client-side and the caller
// keeps its own default.
func (c *Client) SessionLimit(ctx context.Context, userID string) (int, error) {
	if userID == "" {
		return 0, nil
	}
	limits := c.limits
	if limits == nil {
		return 0, errors.New("session limit cache is not initialized")
	}
	if limit, ok := limits.lookup(userID); ok {
		return limit, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var result struct {
		Limit int `json:"limit"`
	}
	err := c.limitsPost(callCtx, userID, &result)
	if err != nil {
		return 0, err
	}
	if result.Limit > 0 {
		limits.store(userID, result.Limit)
	}
	return result.Limit, nil
}

// limitsPost calls the Go-owned route. NewGateway points baseURL at the Python
// query prefix, so the request must go through pluginURL like the other
// Go-domain calls; posting to baseURL would append the prefix again and miss the
// handler, silently failing every admission back to the start-up value.
func (c *Client) limitsPost(ctx context.Context, userID string, output any) error {
	gateway := *c
	if c.pluginURL != "" {
		gateway.baseURL = c.pluginURL
	}
	return gateway.post(ctx, "/api/internal/runner/session-limit", map[string]string{"user_id": userID}, output)
}

func (s *sessionLimits) lookup(userID string) (int, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	item, ok := s.items[userID]
	if !ok || !time.Now().Before(item.expires) {
		return 0, false
	}
	return item.value, true
}

// store adds one entry and drops the entries that already expired. A runner lives
// for the whole process lifetime and serves every user it admits, so without
// eviction the map would grow with the total user population rather than the
// active one. The sweep runs only on a miss, which is at most once per user per
// TTL, so its linear cost never reaches the admission path.
func (s *sessionLimits) store(userID string, value int) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.items == nil {
		s.items = make(map[string]cachedLimit)
	}
	for id, item := range s.items {
		if !now.Before(item.expires) {
			delete(s.items, id)
		}
	}
	s.items[userID] = cachedLimit{value: value, expires: now.Add(sessionLimitTTL)}
}
