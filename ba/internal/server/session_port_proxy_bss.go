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
		route, err := sandboxcluster.Resolve(ctx, subject)
		if err != nil {
			return "", "", "", err
		}
		panel, token := route.PanelEndpoint, route.ServiceToken
		if !sandboxcluster.Enabled() {
			panel = strings.TrimSpace(os.Getenv("BLADE_SERVICE_SANDBOX_PANEL_URL"))
			token = strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
			if panel == "" {
				target := route.GRPCEndpoint
				host, _, splitErr := net.SplitHostPort(target)
				if splitErr != nil {
					return "", "", "", splitErr
				}
				panel = "http://" + net.JoinHostPort(host, "9092")
			}
		}
		return panel, subject, token, nil
	}
}
