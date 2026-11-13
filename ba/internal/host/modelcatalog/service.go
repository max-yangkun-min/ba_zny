package modelcatalog

import (
	"context"
	"log"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

// Upstream resolves one cache key by asking Python. It receives the cache key's
// scope and the identity the response must be trimmed for.
type Upstream func(ctx context.Context, scope Scope) (string, error)

// Scope identifies who the cached response belongs to. Python trims
// direct-connect fields for anonymous callers, so two requests with different
// scopes must never share a cache entry.
type Scope struct {
	// Key is the digest used in the cache key: "anonymous" or
	// "user:<sha256 prefix>".
	Key string
	// UserID and Token are forwarded to Python so it can authenticate a
	// per-user provider probe the same way it does today.
	UserID string
	Token  string
	Header map[string]string
}

// Service caches the models response for one refresh window.
//
// The only decision it makes is whether to call Python; it never inspects the
// payload, so the response stays byte-identical to what Python produced.
type Service struct {
	Store    *Store
	Upstream Upstream
	Logf     func(format string, args ...any)

	group   singleflight.Group
	pending pendingSet
	jobs    chan refreshJob
	stop    chan struct{}
	once    sync.Once
	wg      sync.WaitGroup
}

type refreshJob struct {
	key   string
	scope Scope
}

// pending tracks keys already queued or running so a burst of stale reads
// enqueues one refresh instead of one per request.
type pendingSet struct {
	mu   sync.Mutex
	keys map[string]bool
}

func (p *pendingSet) add(key string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.keys == nil {
		p.keys = map[string]bool{}
	}
	if p.keys[key] {
		return false
	}
	p.keys[key] = true
	return true
}

func (p *pendingSet) remove(key string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.keys, key)
}

// NewService wires the cache. Call Start to enable background refreshes;
// without it a stale entry is refreshed inline by the request that notices it,
// which only tests should rely on.
func NewService(store *Store, upstream Upstream) *Service {
	return &Service{Store: store, Upstream: upstream, Logf: log.Printf}
}

// Start launches the single background refresh worker.
func (s *Service) Start() {
	s.once.Do(func() {
		s.jobs = make(chan refreshJob, 64)
		s.stop = make(chan struct{})
		s.wg.Add(1)
		go s.worker()
	})
}

// Close stops the worker and waits for the in-flight refresh.
func (s *Service) Close() {
	if s.stop == nil {
		return
	}
	select {
	case <-s.stop:
	default:
		close(s.stop)
	}
	s.wg.Wait()
}

func (s *Service) worker() {
	defer s.wg.Done()
	for {
		select {
		case <-s.stop:
			return
		case job := <-s.jobs:
			ctx, cancel := context.WithTimeout(context.Background(), refreshTimeout)
			s.refresh(ctx, job.key, job.scope)
			cancel()
			s.pending.remove(job.key)
		}
	}
}

// refreshTimeout bounds one Python round trip. It is deliberately generous:
// Python may itself probe an upstream provider on a cache miss.
const refreshTimeout = 20 * time.Second

func (s *Service) logf(format string, args ...any) {
	if s.Logf != nil {
		s.Logf(format, args...)
	}
}

// refresh asks Python for the response and replaces the cached entry.
//
// A failed call does not write anything: the stored entry keeps its age, so the
// next request retries instead of pinning a broken result for a full window.
func (s *Service) refresh(ctx context.Context, key string, scope Scope) (string, error) {
	value, err, _ := s.group.Do(key, func() (any, error) {
		// Another caller may have refreshed between our initial read and
		// entering singleflight. Reuse that result instead of probing twice.
		if entry, readErr := s.Store.Load(ctx, key); readErr == nil && s.Store.Fresh(entry) {
			return entry.Payload, nil
		}
		payload, callErr := s.Upstream(ctx, scope)
		if callErr != nil {
			s.logf("model catalog refresh failed: err=%v", callErr)
			return "", callErr
		}
		if saveErr := s.Store.Save(ctx, key, payload); saveErr != nil {
			// Serving a fresh payload without caching it is still correct; the
			// next request simply refreshes again.
			s.logf("model catalog refresh not stored: err=%v", saveErr)
		}
		return payload, nil
	})
	if err != nil {
		return "", err
	}
	payload, _ := value.(string)
	return payload, nil
}

// schedule queues a background refresh for one key.
func (s *Service) schedule(key string, scope Scope) {
	if s.jobs == nil {
		return
	}
	if !s.pending.add(key) {
		// A refresh for this key is already queued or running; enqueueing again
		// would call Python once per stale read.
		return
	}
	select {
	case s.jobs <- refreshJob{key: key, scope: scope}:
	default:
		// A full queue means refreshes are already pending; the next read will
		// schedule again, so dropping this one is correct.
		s.pending.remove(key)
	}
}

// Payload returns the response for one cache key.
//
// The three-step rule mirrors Python's snapshot cache:
//   - fresh entry: serve it, no Python call
//   - stale entry: serve it, refresh in the background
//   - no entry: ask Python inline, because a first-time read has nothing to serve
func (s *Service) Payload(ctx context.Context, key string, scope Scope) (string, error) {
	return s.payload(ctx, key, scope, true)
}

// FreshPayload is used before accepting an input. An expired UI snapshot may
// still be displayed while refreshing, but cannot authorize a new model choice.
func (s *Service) FreshPayload(ctx context.Context, key string, scope Scope) (string, error) {
	return s.payload(ctx, key, scope, false)
}

func (s *Service) payload(ctx context.Context, key string, scope Scope, allowStale bool) (string, error) {
	entry, err := s.Store.Load(ctx, key)
	if err != nil {
		s.logf("model catalog cache read failed: err=%v", err)
		if !allowStale {
			return "", err
		}
	}
	if entry != nil {
		if s.Store.Fresh(entry) {
			return entry.Payload, nil
		}
		if allowStale {
			s.schedule(key, scope)
			return entry.Payload, nil
		}
	}
	return s.refresh(ctx, key, scope)
}
