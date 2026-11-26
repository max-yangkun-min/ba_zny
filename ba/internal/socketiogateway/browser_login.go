package socketiogateway

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

// Each browser peer shares one result between commands and Engine.IO heartbeats.
// The verifier owns BO's token cache. This short local window avoids entering
// the verifier for each audio frame and bounds retries during an outage.
type browserLogin struct {
	mu     sync.Mutex
	verify func(context.Context) error
	next   time.Time
	err    error
}

func (b *browserLogin) check(ctx context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if time.Now().Before(b.next) || loginRejected(b.err) {
		return b.err
	}
	ctx, cancel := context.WithTimeout(ctx, auth.AuthenticationBudget)
	defer cancel()
	b.err = b.verify(ctx)
	b.next = time.Now().Add(time.Second)
	return b.err
}

func loginRejected(err error) bool {
	var failure *auth.UpstreamError
	return errors.As(err, &failure) && failure.Status == http.StatusUnauthorized
}

func (g *Gateway) checkBrowserLogin(p *peer) error {
	if p.login == nil {
		return nil
	}
	err := p.login.check(g.ctx)
	if loginRejected(err) {
		// Tell cookie-only clients which verified subject they may resubscribe as.
		_ = p.socket.Emit("auth:login_rejected", map[string]string{"user_id": p.user})
		p.socket.Disconnect(false)
	}
	return err
}
