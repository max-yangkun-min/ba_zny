package visits

import (
	"context"
	"sync/atomic"
	"time"
)

// aggregator holds every mutable statistic plus the dedicated write connection.
// Exactly one goroutine touches it at a time; the HTTP path only reads the
// snapshot it publishes.
type aggregator struct {
	store *store
	log   *rateLimited
	// now is the aggregator's clock. It only schedules retries and stamps the
	// rollover commit; every reported number is derived from the events.
	now func() time.Time

	// published is the immutable view HTTP handlers read. It is replaced, never
	// mutated, so a reader can never observe a half-applied batch.
	published atomic.Pointer[Snapshot]

	// Reporting day of the counters below.
	day      civilDay
	dayLabel string
	todayPV  int64
	// visitors holds every distinct visitor id seen on the reporting day. It is
	// the whole dedup input, together with the rows still in SQLite.
	visitors map[string]struct{}
	totalPV  int64

	// pending holds the per-day part that is not committed yet.
	pending   []pendingDay
	pendingPV int64

	nextFlush time.Time
	backoff   time.Duration
	needPrune bool
}

// newAggregator opens the statistics file, seeds the counters from the last
// committed state and publishes the first snapshot.
func newAggregator(path string, log *rateLimited, now func() time.Time) (*aggregator, error) {
	stats, err := openStore(path)
	if err != nil {
		return nil, err
	}
	at := now()
	a := &aggregator{
		store:    stats,
		log:      log,
		now:      now,
		visitors: make(map[string]struct{}),
	}
	if err := a.load(at); err != nil {
		_ = stats.close()
		return nil, err
	}
	a.publish(at)
	return a, nil
}

// load seeds the counters from the last committed state: a restart continues
// the running total and keeps the day's dedup set instead of counting every
// returning visitor again.
func (a *aggregator) load(now time.Time) error {
	ctx, cancel := a.context()
	defer cancel()
	day := dayOf(now)
	total, err := a.store.total(ctx)
	if err != nil {
		return err
	}
	pv, err := a.store.dailyPV(ctx, day.String())
	if err != nil {
		return err
	}
	visitors, err := a.store.visitors(ctx, day.String())
	if err != nil {
		return err
	}
	// Visitor rows older than the reporting day are pure dedup input; dropping
	// them here as well as on every rollover keeps the table bounded.
	if err := a.store.pruneVisitorsBefore(ctx, day.String()); err != nil {
		return err
	}
	a.day = day
	a.dayLabel = day.String()
	a.todayPV = pv
	a.totalPV = total
	a.visitors = visitors
	return nil
}

// apply folds one accepted page view into the counters. The view is attributed
// to the day it was received on, never to the day it happens to be committed on.
func (a *aggregator) apply(event visitEvent) {
	day := dayOf(event.receivedAt)
	switch {
	case day.equal(a.day):
	case day.after(a.day):
		// Cross the reporting boundary: try to commit the outgoing day, then
		// start the new one with an empty dedup set. A failed commit leaves the
		// outgoing batch pending rather than letting it move to the new day.
		a.flush(a.now())
		a.rollTo(day)
	default:
		// Only a sub-millisecond enqueue race around midnight can produce a view
		// older than the reporting day. Counting it would need a second write
		// path for a day that is already closed, so it is dropped: every stored
		// number stays on the day the view belongs to.
		a.log.printf("late-day", "dropping a page view received before the reporting day")
		return
	}
	if a.pendingPV >= maxPendingEvents {
		a.log.printf("pending-full", "views are not being persisted; dropping page views")
		return
	}
	batch := a.pendingFor(day)
	if batch == nil {
		a.log.printf("pending-days", "too many uncommitted days; dropping page views")
		return
	}
	a.todayPV++
	a.totalPV++
	a.pendingPV++
	batch.pv++
	if _, seen := a.visitors[event.visitorID]; !seen {
		a.visitors[event.visitorID] = struct{}{}
		batch.visitors = append(batch.visitors, event.visitorID)
	}
}

// rollTo starts a new reporting day. The outgoing day keeps its pending batch
// until it commits, and its visitor rows are pruned only after that succeeded.
func (a *aggregator) rollTo(day civilDay) {
	a.day = day
	a.dayLabel = day.String()
	a.todayPV = 0
	a.visitors = make(map[string]struct{})
	a.needPrune = true
}

func (a *aggregator) pendingEvents() int64 {
	return a.pendingPV
}

// pendingFor returns the batch of the given day, creating it when the day has
// no uncommitted views yet. It returns nil once too many days are uncommitted.
func (a *aggregator) pendingFor(day civilDay) *pendingDay {
	label := day.String()
	for i := range a.pending {
		if a.pending[i].label == label {
			return &a.pending[i]
		}
	}
	if len(a.pending) >= maxPendingDays {
		return nil
	}
	a.pending = append(a.pending, pendingDay{label: label})
	return &a.pending[len(a.pending)-1]
}

// flush commits the pending batches. A failure backs off exponentially so a
// broken or busy file is retried at a bounded rate instead of on every view.
func (a *aggregator) flush(now time.Time) {
	if len(a.pending) == 0 {
		a.backoff = 0
		return
	}
	// A zero deadline means nothing has been attempted yet, so the first batch
	// is always committed immediately.
	if !a.nextFlush.IsZero() && now.Before(a.nextFlush) {
		return
	}
	// One deadline covers the commit and the prune that follows it: a stalled
	// file must not be able to make a single flush take twice commitTimeout,
	// because the shutdown path waits for this call to finish.
	ctx, cancel := a.context()
	defer cancel()
	if err := a.store.commit(ctx, a.pending); err != nil {
		a.backoff = nextBackoff(a.backoff)
		a.nextFlush = now.Add(a.backoff)
		a.log.printf("commit", "committing page views failed: %v", err)
		return
	}
	// Only a committed batch is dropped; anything else would either lose views
	// or count them twice on the next attempt.
	a.pending = a.pending[:0]
	a.pendingPV = 0
	a.backoff = 0
	a.nextFlush = now.Add(flushInterval)
	if a.needPrune {
		if err := a.store.pruneVisitorsBefore(ctx, a.dayLabel); err != nil {
			a.log.printf("prune", "dropping old visitor rows failed: %v", err)
			return
		}
		a.needPrune = false
	}
}

// flushForced commits once more with the shutdown budget, ignoring the backoff
// window so a normal stop does not lose the last seconds of traffic.
func (a *aggregator) flushForced(now time.Time) {
	a.nextFlush = now
	a.flush(now)
}

func (a *aggregator) publish(now time.Time) {
	snapshot := Snapshot{
		Date:     a.dayLabel,
		Timezone: Timezone,
		TodayUV:  int64(len(a.visitors)),
		TodayPV:  a.todayPV,
		TotalPV:  a.totalPV,
		day:      a.day,
	}
	snapshot.AsOf = now.UTC()
	a.published.Store(&snapshot)
}

// project returns what a caller should see at now. Midnight without a single
// new page view must not keep reporting yesterday, so the current day is
// projected as empty while the running total stays unchanged.
func (a *aggregator) project(now time.Time) Snapshot {
	day := dayOf(now)
	published := a.published.Load()
	if published == nil {
		published = &Snapshot{Date: day.String(), Timezone: Timezone, day: day}
	}
	snapshot := *published
	if day.after(snapshot.day) {
		snapshot.day = day
		snapshot.Date = day.String()
		snapshot.TodayUV = 0
		snapshot.TodayPV = 0
	}
	snapshot.AsOf = now.UTC()
	return snapshot
}

// context bounds one database call. It never derives from the process signal
// context: a cancelled signal must still be able to commit the final batch.
func (a *aggregator) context() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), commitTimeout)
}

func nextBackoff(current time.Duration) time.Duration {
	if current == 0 {
		return recoverMinBackoff
	}
	next := current * 2
	if next > recoverMaxBackoff {
		return recoverMaxBackoff
	}
	return next
}
