package llm

import (
	"context"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
)

type deliveryKey struct{}
type deliveryStart struct {
	at   time.Time
	once sync.Once
}

// WithDeliveryStart carries the frozen input time through model fitting/retries.
func WithDeliveryStart(ctx context.Context, at time.Time) context.Context {
	return context.WithValue(ctx, deliveryKey{}, &deliveryStart{at: at})
}
func recordDelivery(ctx context.Context) {
	if start, ok := ctx.Value(deliveryKey{}).(*deliveryStart); ok {
		start.once.Do(func() {
			elapsed := time.Since(start.at)
			if elapsed >= 0 && elapsed <= 24*time.Hour {
				observability.Stage("pre_llm_delivery", elapsed)
			}
		})
	}
}
