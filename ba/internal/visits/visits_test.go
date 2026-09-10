package visits

import (
	"context"
	"fmt"
	"io"
	"log"
	"path/filepath"
	"testing"
	"time"
)

// testClock is the aggregator's clock in unit tests: scheduling a retry must
// never depend on the machine's wall clock.
type testClock struct{ at time.Time }

func (c *testClock) now() time.Time { return c.at }

// at reads as a local instant in the reporting zone so the tests state the
// reporting day directly.
func at(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.ParseInLocation("2006-01-02 15:04:05", value, shanghai)
	if err != nil {
		t.Fatalf("parse %q: %v", value, err)
	}
	return parsed
}

// visitorHex builds an id of exactly the shape the handler issues.
func visitorHex(seed int) string {
	return fmt.Sprintf("%0*x", visitorIDHexLen, seed)
}

func testLog() *rateLimited {
	return newRateLimited(log.New(io.Discard, "", 0))
}

func testPath(t *testing.T) string {
	t.Helper()
	return filepath.Join(t.TempDir(), FileName)
}

// newTestAggregator opens a temporary statistics file. The store is closed by
// the caller when the test restarts the aggregator on purpose.
func newTestAggregator(t *testing.T, path string, clock *testClock) *aggregator {
	t.Helper()
	aggregator, err := newAggregator(path, testLog(), clock.now)
	if err != nil {
		t.Fatalf("open aggregator: %v", err)
	}
	return aggregator
}

func storedDay(t *testing.T, aggregator *aggregator, day string) (pv, uv int64) {
	t.Helper()
	row := aggregator.store.db.QueryRowContext(
		context.Background(), `SELECT pv, uv FROM daily_stats WHERE day = ?`, day,
	)
	if err := row.Scan(&pv, &uv); err != nil {
		t.Fatalf("read daily_stats for %s: %v", day, err)
	}
	return pv, uv
}

func storedVisitors(t *testing.T, aggregator *aggregator, day string) int64 {
	t.Helper()
	var count int64
	err := aggregator.store.db.QueryRowContext(
		context.Background(), `SELECT COUNT(*) FROM daily_visitors WHERE day = ?`, day,
	).Scan(&count)
	if err != nil {
		t.Fatalf("count daily_visitors for %s: %v", day, err)
	}
	return count
}

func storedTotal(t *testing.T, aggregator *aggregator) int64 {
	t.Helper()
	total, err := aggregator.store.total(context.Background())
	if err != nil {
		t.Fatalf("read total: %v", err)
	}
	return total
}

func TestAggregatorCountsViewsAndDeduplicatesVisitors(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	// The same cookie visiting three times, plus a second browser.
	for i := 0; i < 3; i++ {
		aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	}
	aggregator.apply(visitEvent{visitorID: visitorHex(2), receivedAt: clock.at})
	aggregator.publish(clock.at)

	snapshot := aggregator.project(clock.at)
	if snapshot.Date != "2026-09-10" || snapshot.Timezone != Timezone {
		t.Fatalf("unexpected reporting day: %+v", snapshot)
	}
	if snapshot.TodayUV != 2 || snapshot.TodayPV != 4 || snapshot.TotalPV != 4 {
		t.Fatalf("same cookie must count one visitor and every view: %+v", snapshot)
	}

	aggregator.flushForced(clock.at)
	if pv, uv := storedDay(t, aggregator, "2026-09-10"); pv != 4 || uv != 2 {
		t.Fatalf("stored daily row pv=%d uv=%d, want 4/2", pv, uv)
	}
	if visitors := storedVisitors(t, aggregator, "2026-09-10"); visitors != 2 {
		t.Fatalf("stored visitors=%d, want 2", visitors)
	}
	if total := storedTotal(t, aggregator); total != 4 {
		t.Fatalf("stored total=%d, want 4", total)
	}

	// A new cookie raises the visitor count once and the view count by one.
	aggregator.apply(visitEvent{visitorID: visitorHex(3), receivedAt: clock.at})
	aggregator.publish(clock.at)
	snapshot = aggregator.project(clock.at)
	if snapshot.TodayUV != 3 || snapshot.TodayPV != 5 || snapshot.TotalPV != 5 {
		t.Fatalf("a new cookie must raise every counter once: %+v", snapshot)
	}
}

func TestAggregatorContinuesAfterRestartWithoutCountingVisitorsTwice(t *testing.T) {
	path := testPath(t)
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}

	first := newTestAggregator(t, path, clock)
	for i := 0; i < 3; i++ {
		first.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	}
	first.apply(visitEvent{visitorID: visitorHex(2), receivedAt: clock.at})
	first.flushForced(clock.at)
	if err := first.store.close(); err != nil {
		t.Fatalf("close first store: %v", err)
	}

	second := newTestAggregator(t, path, clock)
	defer func() { _ = second.store.close() }()
	snapshot := second.project(clock.at)
	if snapshot.TodayUV != 2 || snapshot.TodayPV != 4 || snapshot.TotalPV != 4 {
		t.Fatalf("a same-day restart must not lose or recompute counters: %+v", snapshot)
	}

	// A returning cookie must not count as a new visitor after the restart.
	second.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	second.apply(visitEvent{visitorID: visitorHex(3), receivedAt: clock.at})
	second.flushForced(clock.at)
	second.publish(clock.at)
	snapshot = second.project(clock.at)
	if snapshot.TodayUV != 3 || snapshot.TodayPV != 6 || snapshot.TotalPV != 6 {
		t.Fatalf("unexpected counters after the restart: %+v", snapshot)
	}
	if pv, uv := storedDay(t, second, "2026-09-10"); pv != 6 || uv != 3 {
		t.Fatalf("stored daily row pv=%d uv=%d, want 6/3", pv, uv)
	}
}

func TestAggregatorRollsOverAtTheReportingMidnight(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 23:59:59")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.flushForced(clock.at)
	aggregator.publish(clock.at)
	if snapshot := aggregator.project(clock.at); snapshot.TodayPV != 2 || snapshot.TotalPV != 2 {
		t.Fatalf("unexpected last day of traffic: %+v", snapshot)
	}

	// Reading after midnight without any traffic must not keep showing
	// yesterday, and the running total must not move.
	clock.at = at(t, "2026-09-11 00:00:03")
	snapshot := aggregator.project(clock.at)
	if snapshot.Date != "2026-09-11" {
		t.Fatalf("midnight must report the new day: %+v", snapshot)
	}
	if snapshot.TodayUV != 0 || snapshot.TodayPV != 0 {
		t.Fatalf("the new day must start empty: %+v", snapshot)
	}
	if snapshot.TotalPV != 2 {
		t.Fatalf("midnight must not change the total: %+v", snapshot)
	}

	clock.at = at(t, "2026-09-11 00:00:05")
	aggregator.apply(visitEvent{visitorID: visitorHex(2), receivedAt: clock.at})
	aggregator.flushForced(clock.at)
	aggregator.publish(clock.at)
	snapshot = aggregator.project(clock.at)
	if snapshot.Date != "2026-09-11" || snapshot.TodayUV != 1 || snapshot.TodayPV != 1 || snapshot.TotalPV != 3 {
		t.Fatalf("the first view of the day must land on the new day: %+v", snapshot)
	}
	if pv, uv := storedDay(t, aggregator, "2026-09-10"); pv != 2 || uv != 1 {
		t.Fatalf("the previous day must keep its own row: pv=%d uv=%d", pv, uv)
	}
	if pv, uv := storedDay(t, aggregator, "2026-09-11"); pv != 1 || uv != 1 {
		t.Fatalf("the new day must have its own row: pv=%d uv=%d", pv, uv)
	}
	// Visitor detail exists to deduplicate one day and is dropped once that day
	// is committed and the boundary has moved on.
	if visitors := storedVisitors(t, aggregator, "2026-09-10"); visitors != 0 {
		t.Fatalf("visitor rows of the closed day must be pruned, got %d", visitors)
	}
	if visitors := storedVisitors(t, aggregator, "2026-09-11"); visitors != 1 {
		t.Fatalf("visitor rows of the reporting day must be kept, got %d", visitors)
	}
}

func TestAggregatorDropsViewsWhoseDayAlreadyClosed(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 23:59:59")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.flushForced(clock.at)

	clock.at = at(t, "2026-09-11 00:00:05")
	aggregator.apply(visitEvent{visitorID: visitorHex(2), receivedAt: clock.at})
	// A view enqueued just before midnight can be dequeued just after it. It
	// belongs to the closed day and must not be counted on the new one.
	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: at(t, "2026-09-10 23:59:59.900")})
	aggregator.publish(clock.at)

	snapshot := aggregator.project(clock.at)
	if snapshot.Date != "2026-09-11" || snapshot.TodayPV != 1 || snapshot.TotalPV != 2 {
		t.Fatalf("a late view must be dropped, not moved to the new day: %+v", snapshot)
	}
	if pending := aggregator.pendingEvents(); pending != 1 {
		t.Fatalf("pending=%d, want the dropped view to stay out of the batch", pending)
	}
}

func TestAggregatorRetriesAFailedCommitWithoutDoubleCounting(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.apply(visitEvent{visitorID: visitorHex(1), receivedAt: clock.at})
	aggregator.apply(visitEvent{visitorID: visitorHex(2), receivedAt: clock.at})

	// Break the summary table so the commit fails after the visitor rows were
	// already written inside the same transaction.
	if _, err := aggregator.store.db.Exec(`DROP TABLE daily_stats`); err != nil {
		t.Fatalf("drop daily_stats: %v", err)
	}
	aggregator.flushForced(clock.at)
	if pending := aggregator.pendingEvents(); pending != 3 {
		t.Fatalf("pending=%d, want the whole batch kept for a retry", pending)
	}
	if visitors := storedVisitors(t, aggregator, "2026-09-10"); visitors != 0 {
		t.Fatalf("a failed commit must not leave partial rows, got %d", visitors)
	}
	if total := storedTotal(t, aggregator); total != 0 {
		t.Fatalf("a failed commit must not move the total, got %d", total)
	}

	if _, err := aggregator.store.db.Exec(statsStatements[0]); err != nil {
		t.Fatalf("recreate daily_stats: %v", err)
	}
	clock.at = clock.at.Add(2 * time.Second)
	aggregator.flushForced(clock.at)
	if pv, uv := storedDay(t, aggregator, "2026-09-10"); pv != 3 || uv != 2 {
		t.Fatalf("a retried batch must be counted once: pv=%d uv=%d", pv, uv)
	}
	if total := storedTotal(t, aggregator); total != 3 {
		t.Fatalf("a retried batch must not double the total, got %d", total)
	}
	if visitors := storedVisitors(t, aggregator, "2026-09-10"); visitors != 2 {
		t.Fatalf("stored visitors=%d, want 2", visitors)
	}
	aggregator.publish(clock.at)
	if snapshot := aggregator.project(clock.at); snapshot.TodayPV != 3 || snapshot.TodayUV != 2 || snapshot.TotalPV != 3 {
		t.Fatalf("unexpected counters after the retry: %+v", snapshot)
	}
}

func TestAggregatorStopsAccumulatingWhileTheStoreStaysBroken(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	if _, err := aggregator.store.db.Exec(`DROP TABLE daily_stats`); err != nil {
		t.Fatalf("drop daily_stats: %v", err)
	}
	for i := 0; i < maxPendingEvents+50; i++ {
		aggregator.apply(visitEvent{visitorID: visitorHex(i + 1), receivedAt: clock.at})
	}
	aggregator.flushForced(clock.at)

	if pending := aggregator.pendingEvents(); pending != maxPendingEvents {
		t.Fatalf("pending=%d, want the bounded %d", pending, maxPendingEvents)
	}
	aggregator.publish(clock.at)
	if snapshot := aggregator.project(clock.at); snapshot.TodayPV != maxPendingEvents {
		t.Fatalf("dropped views must not be displayed either: %+v", snapshot)
	}
	if aggregator.todayPV != maxPendingEvents || aggregator.totalPV != maxPendingEvents {
		t.Fatalf("in-memory counters must match the pending batch: pv=%d total=%d", aggregator.todayPV, aggregator.totalPV)
	}
}

func TestServiceFlushesQueuedViewsOnClose(t *testing.T) {
	workspace := t.TempDir()
	service, err := Open(Options{Workspace: workspace, Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatalf("open service: %v", err)
	}
	now := time.Now()
	for i := 0; i < 3; i++ {
		if !service.Record(visitorHex(1), now) {
			t.Fatal("a queued view must be accepted")
		}
	}
	if !service.Record(visitorHex(2), now) {
		t.Fatal("a queued view must be accepted")
	}
	service.Close()

	// A normal stop commits the queue, so the counters survive the restart.
	reopened, err := Open(Options{Workspace: workspace, Logger: log.New(io.Discard, "", 0)})
	if err != nil {
		t.Fatalf("reopen service: %v", err)
	}
	defer reopened.Close()
	snapshot := reopened.Snapshot(time.Now())
	if snapshot.TodayUV != 2 || snapshot.TodayPV != 4 || snapshot.TotalPV != 4 {
		t.Fatalf("shutdown must drain and commit the queue: %+v", snapshot)
	}
}

func TestServiceDrainsBoundedBatchesBeforePublishingAndFlushing(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()
	service := &Service{
		aggregator: aggregator,
		events:     make(chan visitEvent, queueCapacity),
	}
	for range queueCapacity {
		service.events <- visitEvent{visitorID: visitorHex(1), receivedAt: clock.at}
	}
	service.drainQueue(flushBatchSize)
	if remaining := len(service.events); remaining != queueCapacity-flushBatchSize {
		t.Fatalf("remaining=%d: a busy queue must yield after one batch", remaining)
	}
	aggregator.flush(clock.at)
	aggregator.publish(clock.at)
	if total := storedTotal(t, aggregator); total != flushBatchSize {
		t.Fatalf("total=%d: persistence must advance before the queue is empty", total)
	}
	if snapshot := service.Snapshot(clock.at); snapshot.TodayPV != flushBatchSize {
		t.Fatalf("snapshot must advance before the queue is empty: %+v", snapshot)
	}
	service.drainQueue(len(service.events))
	aggregator.flushForced(clock.at)
	if total := storedTotal(t, aggregator); total != queueCapacity {
		t.Fatalf("total=%d: shutdown must flush all remaining events", total)
	}
}

func TestServiceRejectsViewsAfterCloseAndWhileTheQueueIsFull(t *testing.T) {
	clock := &testClock{at: at(t, "2026-09-10 10:00:00")}
	aggregator := newTestAggregator(t, testPath(t), clock)
	defer func() { _ = aggregator.store.close() }()

	// No worker is started, so the queue can be filled deterministically: a
	// full queue has to drop the view instead of blocking the request.
	service := &Service{
		aggregator: aggregator,
		events:     make(chan visitEvent, 1),
		stop:       make(chan struct{}),
		done:       make(chan struct{}),
		log:        testLog(),
	}
	if !service.Record(visitorHex(1), clock.at) {
		t.Fatal("an empty queue must accept the view")
	}
	if service.Record("not-a-visitor-id", clock.at) {
		t.Fatal("an id this package never issues must be rejected")
	}
	if service.Record(visitorHex(2), clock.at) {
		t.Fatal("a full queue must drop the view instead of blocking")
	}
	service.closed.Store(true)
	if service.Record(visitorHex(3), clock.at) {
		t.Fatal("a closed service must not accept views")
	}
}
