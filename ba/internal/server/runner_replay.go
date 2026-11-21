package server

import (
	"context"
	"errors"
	"net"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type retainedRunnerMaintenance struct {
	Fallback string
	Key      []byte
}

func (q retainedRunnerMaintenance) SessionMaintenance(ctx context.Context, in, out any) error {
	target, err := normalizeSessionServiceURL(q.Fallback)

	if err != nil {
		return err
	}
	endpoint, err := url.Parse(target)
	if err != nil {
		return err
	}
	host := endpoint.Hostname()
	ip := net.ParseIP(host)
	if host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("session maintenance requires an internal loopback worker")
	}
	client, err := serverapi.New(target, q.Key)
	if err != nil {
		return err
	}
	return client.SessionMaintenance(ctx, in, out)
}
