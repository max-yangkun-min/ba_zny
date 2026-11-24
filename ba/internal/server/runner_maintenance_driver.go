package server

import (
	"context"
	"log"
	"sync"
	"time"
)

// RunnerMaintenanceDriver owns Go maintenance for the lifetime of the Go
// service. Python still prepares retained business resources, then activates
// this driver; no long-lived HTTP request owns its consumer or timers.
type RunnerMaintenanceDriver struct {
	activated                chan struct{}
	activateOnce             sync.Once
	ready                    func() bool
	consume, tick, finalize  func(context.Context) error
	dispatch, recoverAnswers func(context.Context) error
	packEvents, background   func(context.Context) error
	cancel                   context.CancelFunc
	done                     chan struct{}
}

func (d *RunnerMaintenanceDriver) Activate() { d.activateOnce.Do(func() { close(d.activated) }) }

// Start and Close are called by server assembly, before serving and on shutdown.
func (d *RunnerMaintenanceDriver) Start(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	d.cancel = cancel
	d.done = make(chan struct{})
	go func() {
		defer close(d.done)
		select {
		case <-ctx.Done():
			return
		case <-d.activated:
		}
		var workers sync.WaitGroup
		if d.recoverAnswers != nil {
			workers.Add(1)
			go func() {
				defer workers.Done()
				if err := d.recoverAnswers(ctx); err != nil && ctx.Err() == nil {
					log.Printf("runner answer recovery failed: %v", err)
				}
			}()
		}
		for _, unit := range []struct {
			name     string
			interval time.Duration
			work     func(context.Context) error
		}{
			{"consume", 5 * time.Second, d.consume}, {"tick", 5 * time.Second, d.tick}, {"finalize", 2 * time.Second, d.finalize},
			{"dispatch", 5 * time.Second, d.dispatch},
			{"pack events", time.Second, d.packEvents}, {"background", 2 * time.Second, d.background},
		} {
			if unit.work == nil {
				continue
			}
			workers.Add(1)
			go func() { defer workers.Done(); d.repeat(ctx, unit.name, unit.interval, unit.work) }()
		}
		workers.Wait()
	}()
}
func (d *RunnerMaintenanceDriver) repeat(ctx context.Context, name string, interval time.Duration, work func(context.Context) error) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if d.ready() {
			if err := work(ctx); err != nil && ctx.Err() == nil {
				log.Printf("runner %s failed; retrying: %v", name, err)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func (d *RunnerMaintenanceDriver) Close() {
	if d.cancel != nil {
		d.cancel()
		<-d.done
	}
}
