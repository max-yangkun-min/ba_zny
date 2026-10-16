package visits

import (
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	Timezone = "Asia/Shanghai"

	Path = "/api/site-visits"

	FileName = "chat_visits.db"

	VisitorCookieName = "blade_visit_id"

	visitorIDBytes  = 16
	visitorIDHexLen = visitorIDBytes * 2

	cookieMaxAge = 365 * 24 * 60 * 60

	queueCapacity    = 4096
	flushInterval    = time.Second
	flushBatchSize   = 256
	maxPendingEvents = 8192
	maxPendingDays = 4

	commitTimeout = 5 * time.Second
	shutdownTimeout = 2*commitTimeout + time.Second

	recoverMinBackoff = time.Second
	recoverMaxBackoff = 30 * time.Second

	logInterval = time.Minute
)

var shanghai = time.FixedZone(Timezone, 8*60*60)

type visitEvent struct {
	visitorID  string
	receivedAt time.Time
}

type civilDay struct {
	year  int
	month time.Month
	day   int
}

func dayOf(at time.Time) civilDay {
	year, month, day := at.In(shanghai).Date()
	return civilDay{year: year, month: month, day: day}
}

func (d civilDay) String() string {
	return fmt.Sprintf("%04d-%02d-%02d", d.year, d.month, d.day)
}

func (d civilDay) after(other civilDay) bool {
	if d.year != other.year {
		return d.year > other.year
	}
	if d.month != other.month {
		return d.month > other.month
	}
	return d.day > other.day
}

func (d civilDay) equal(other civilDay) bool {
	return d == other
}

// Snapshot is the response body of both statistics operations. Every number is
// derived from real requests; there is no backfilled or scaled value.
type Snapshot struct {
	Date     string    `json:"date"`
	Timezone string    `json:"timezone"`
	TodayUV  int64     `json:"today_uv"`
	TodayPV  int64     `json:"today_pv"`
	TotalPV  int64     `json:"total_pv"`
	AsOf     time.Time `json:"as_of"`

	day civilDay
}

type pendingDay struct {
	label    string
	pv       int64
	visitors []string
}

type rateLimited struct {
	mu     sync.Mutex
	logger *log.Logger
	lastAt map[string]time.Time
}

func newRateLimited(logger *log.Logger) *rateLimited {
	return &rateLimited{logger: logger, lastAt: make(map[string]time.Time)}
}

func (r *rateLimited) printf(category, format string, args ...any) {
	r.mu.Lock()
	now := time.Now()
	if last, seen := r.lastAt[category]; seen && now.Sub(last) < logInterval {
		r.mu.Unlock()
		return
	}
	r.lastAt[category] = now
	r.mu.Unlock()
	r.logger.Printf("site visits: "+format, args...)
}

// Options configures Open.
type Options struct {
	// Workspace is the resolved absolute persistent workspace directory. The
	// statistics database is created inside it and is never the business
	// database.
	Workspace string
	// Logger receives the rate-limited failure reports. Nil uses the standard
	// logger.
	Logger *log.Logger
}

// Service owns the request queue, the aggregation worker and the published
// snapshot. The zero value is not usable; call Open.
type Service struct {
	aggregator *aggregator

	events chan visitEvent
	stop   chan struct{}
	done   chan struct{}

	closed atomic.Bool
	log    *rateLimited
}

// Open loads the counters and starts the aggregation worker.
//
// A failure here is reported to the caller, not fatal: the gateway installs
// Gateway with a nil service, which answers 503 for the statistics path while
// every other request keeps being served.
func Open(options Options) (*Service, error) {
	if strings.TrimSpace(options.Workspace) == "" {
		return nil, errors.New("statistics workspace is empty")
	}
	logger := options.Logger
	if logger == nil {
		logger = log.Default()
	}
	log := newRateLimited(logger)
	aggregator, err := newAggregator(filepath.Join(options.Workspace, FileName), log, time.Now)
	if err != nil {
		return nil, err
	}
	service := &Service{
		aggregator: aggregator,
		events:     make(chan visitEvent, queueCapacity),
		stop:       make(chan struct{}),
		done:       make(chan struct{}),
		log:        log,
	}
	go service.run()
	return service, nil
}

func (s *Service) run() {
	defer close(s.done)
	ticker := time.NewTicker(flushInterval)
	defer ticker.Stop()
	for {
		select {
		case event := <-s.events:
			s.aggregator.apply(event)
			s.drainQueue(flushBatchSize - 1)
			now := time.Now()
			if s.aggregator.pendingEvents() >= flushBatchSize {
				s.aggregator.flush(now)
			}
			s.aggregator.publish(now)
		case now := <-ticker.C:
			s.aggregator.flush(now)
			s.aggregator.publish(now)
		case <-s.stop:
			s.drainQueue(len(s.events))
			s.aggregator.flushForced(time.Now())
			return
		}
	}
}

func (s *Service) drainQueue(limit int) {
	for range limit {
		select {
		case event := <-s.events:
			s.aggregator.apply(event)
		default:
			return
		}
	}
}

// Record queues one page view. It never blocks: a saturated queue has to
// degrade into a dropped count rather than into latency for the page that is
// still loading. It reports whether the view was accepted.
func (s *Service) Record(visitorID string, receivedAt time.Time) bool {
	if s.closed.Load() || !validVisitorID(visitorID) {
		return false
	}
	select {
	case s.events <- visitEvent{visitorID: visitorID, receivedAt: receivedAt}:
		return true
	default:
		s.log.printf("queue-full", "the queue is full; dropping page views")
		return false
	}
}

// Snapshot is the read side of the endpoint: no cookie, no counter, no
// database access.
func (s *Service) Snapshot(now time.Time) Snapshot {
	return s.aggregator.project(now)
}

// Close stops the worker, commits what is still queued and closes the
// statistics database. It must run after the HTTP server stopped accepting
// requests. Calling it twice is a no-op.
func (s *Service) Close() {
	if !s.closed.CompareAndSwap(false, true) {
		return
	}
	close(s.stop)
	select {
	case <-s.done:
	case <-time.After(shutdownTimeout):
		s.log.printf("close", "the worker did not stop within the shutdown budget; leaving the statistics database open")
		return
	}
	if err := s.aggregator.store.close(); err != nil {
		s.log.printf("close", "closing the statistics database failed: %v", err)
	}
}
