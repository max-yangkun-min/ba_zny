package socketiogateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptrace"
	"sync/atomic"

	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
)

type pythonBinding struct {
	worker, generation string
}

type pythonIdentity struct {
	Instance   string          `json:"instance"`
	UserID     string          `json:"user_id"`
	Username   string          `json:"username"`
	AuthToken  string          `json:"auth_token,omitempty"`
	AccessHost json.RawMessage `json:"access_host,omitempty"`
}

type businessResponse struct {
	Generation string    `json:"generation"`
	Result     wireValue `json:"result"`
}

func (p *peer) pythonWorker() string {
	if binding := p.python.Load(); binding != nil {
		return binding.worker
	}
	return ""
}

func (g *Gateway) callBusiness(ctx context.Context, p *peer, op string, body map[string]any) (string, businessResponse, error) {
	callBound := func(binding *pythonBinding) (string, businessResponse, error) {
		body["generation"] = binding.generation
		var response businessResponse
		err := g.call(ctx, binding.worker, op, body, &response)
		return binding.worker, response, err
	}
	if err := p.ctx.Err(); err != nil {
		return "", businessResponse{}, err
	}
	if binding := p.python.Load(); binding != nil && binding.generation != "" {
		return callBound(binding)
	}
	select {
	case p.bindSlot <- struct{}{}:
		defer func() { <-p.bindSlot }()
	case <-ctx.Done():
		return "", businessResponse{}, ctx.Err()
	case <-p.ctx.Done():
		return "", businessResponse{}, p.ctx.Err()
	}
	binding := p.python.Load()
	if binding != nil && binding.generation != "" {
		return callBound(binding)
	}
	identity := pythonIdentity{Instance: g.instance, UserID: p.user, Username: p.identity.Username, AccessHost: p.identity.AccessHost}
	if sessioncap.SessionID(p.user) == "" {
		identity.AuthToken = p.identity.Token
	}
	body["identity"] = identity

	if len(g.workers) == 0 {
		return "", businessResponse{}, errors.New("socket business workers missing")
	}
	start := int((g.nextWorker.Add(1) - 1) % uint64(len(g.workers)))
	var err error
	for offset := range g.workers {
		worker := g.workers[(start+offset)%len(g.workers)]
		if binding != nil {
			worker = binding.worker
		}
		// Publish the possibly bound worker before sending the request so
		// teardown can clean it even when the response never reaches Go.
		p.python.Store(&pythonBinding{worker: worker})
		if err = p.ctx.Err(); err != nil {
			break
		}
		var gotConn atomic.Bool
		attempt := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
			GotConn: func(httptrace.GotConnInfo) { gotConn.Store(true) },
		})
		var response businessResponse
		err = g.call(attempt, worker, op, body, &response)
		if err == nil {
			if response.Generation == "" {
				return worker, response, errors.New("socket business generation missing")
			}
			p.python.Store(&pythonBinding{worker: worker, generation: response.Generation})
			return worker, response, nil
		}
		// An automatic HTTP retry can fail at dial after a previous attempt
		// already wrote to this worker. Only switch before any connection.
		if binding != nil || gotConn.Load() || !workerDialFailed(err) {
			break
		}
		p.python.Store(nil)
	}
	return "", businessResponse{}, err
}
