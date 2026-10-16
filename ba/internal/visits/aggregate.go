package visits

import (
	"context"
	"sync/atomic"
	"time"
)

type aggregator struct {
	store *store
	log   *rateLimited
	now func() time.Time

	published atomic.Pointer[Snapshot]

	day      civilDay
	dayLabel string
	todayPV  int64
	visitors map[string]struct{}
	totalPV  int64

	pending   []pendingDay
	pendingPV int64

	nextFlush time.Time
	backoff   time.Duration
	needPrune bool
}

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

func (a *aggregator) apply(event visitEvent) {
	day := dayOf(event.receivedAt)
	switch {
	case day.equal(a.day):
	case day.after(a.day):
		a.flush(a.now())
		a.rollTo(day)
	default:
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

func (a *aggregator) flush(now time.Time) {
	if len(a.pending) == 0 {
		a.backoff = 0
		return
	}
	if !a.nextFlush.IsZero() && now.Before(a.nextFlush) {
		return
	}
	ctx, cancel := a.context()
	defer cancel()
	if err := a.store.commit(ctx, a.pending); err != nil {
		a.backoff = nextBackoff(a.backoff)
		a.nextFlush = now.Add(a.backoff)
		a.log.printf("commit", "committing page views failed: %v", err)
		return
	}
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
