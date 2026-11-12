package server

import (
	"context"
	"database/sql"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"net"
	"os"
	"strings"
)

func configureBSSPortProxy(p *SandboxPortProxy, database *sql.DB, postgres bool) {
	p.bss = func(ctx context.Context, user string) (string, string, string, error) {
		subject, err := resolveBSSSandboxUserID(ctx, database, postgres, user)
		if err != nil {
			return "", "", "", err
		}
		route, err := resolveBSSPanelRoute(ctx, subject)
		if err != nil {
			return "", "", "", err
		}
		return route.PanelEndpoint, subject, route.ServiceToken, nil
	}
}

func resolveBSSPanelRoute(ctx context.Context, subject string) (sandboxcluster.Route, error) {
	route, err := sandboxcluster.Resolve(ctx, subject)
	return completeBSSPanelRoute(route, err)
}

func lookupBSSPanelRoute(ctx context.Context, subject string) (sandboxcluster.Route, error) {
	route, err := sandboxcluster.LookupRoute(ctx, subject)
	return completeBSSPanelRoute(route, err)
}

func completeBSSPanelRoute(route sandboxcluster.Route, err error) (sandboxcluster.Route, error) {
	if err != nil {
		return route, err
	}
	if !sandboxcluster.Enabled() {
		route.PanelEndpoint = strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_PANEL_URL"))
		route.ServiceToken = strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
		if route.PanelEndpoint == "" {
			host, _, err := net.SplitHostPort(route.GRPCEndpoint)
			if err != nil {
				return route, err
			}
			route.PanelEndpoint = "http://" + net.JoinHostPort(host, "9092")
		}
	}
	return route, nil
}
