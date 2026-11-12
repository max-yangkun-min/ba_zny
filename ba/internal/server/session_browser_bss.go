package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func configureSessionBrowser(h *sessionBrowser, db *sql.DB, postgres bool, config *PublicConfigHandler, query *serverapi.Client) {
	h.heal = query.BrowserHeal
	h.capability = func(ctx context.Context, user string) (browserCapability, error) {
		subject, err := resolveBSSSandboxUserID(ctx, db, postgres, user)
		if err != nil {
			return browserCapability{}, err
		}
		var route sandboxcluster.Route
		if !sandboxcluster.Enabled() {
			route, err = lookupBSSPanelRoute(ctx, subject)
			if err != nil {
				return browserCapability{}, err
			}
		}
		return nodeBrowserCapability(ctx, h.http, route, subject)
	}
	h.resolve = func(ctx context.Context, user string) (browserTarget, error) {
		subject, err := resolveBSSSandboxUserID(ctx, db, postgres, user)
		if err != nil {
			return browserTarget{}, err
		}
		policy, err := h.capability(ctx, user)
		if err != nil {
			return browserTarget{}, err
		}
		if !policy.Enabled {
			return browserTarget{}, &browserDisabledError{Source: policy.Source}
		}
		route, err := lookupBSSPanelRoute(ctx, subject)
		if sandboxcluster.PlacementMissing(err) {
			return browserTarget{}, &browserProbeError{410, "浏览器尚未启动"}
		}
		if err != nil {
			return browserTarget{}, err
		}
		if route.ServiceToken == "" {
			return browserTarget{}, errors.New("BSS service credential is unavailable")
		}
		state, err := sandboxcluster.Lookup(ctx, route, subject, "default")
		if status.Code(err) == codes.NotFound || (err == nil && state.GetStatus() != "running") {
			return browserTarget{}, &browserProbeError{410, "浏览器已休眠"}
		}
		if err != nil {
			return browserTarget{}, err
		}
		headers := http.Header{"Authorization": {"Bearer " + route.ServiceToken}, "X-Blade-Browser-Home": {"reset"}}
		if token := readBrowserToken(ctx, route, state.GetContainerId()); token != "" {
			headers.Set("X-Browserd-Token", token)
		}
		values, err := config.publicConfig(ctx)
		if err == nil {
			if home, ok := values.Values["browser_home"].(map[string]any); ok {
				raw, err := json.Marshal(home)
				encoded := base64.StdEncoding.EncodeToString(raw)
				if err == nil && len(encoded) <= 16384 {
					headers.Set("X-Blade-Browser-Home", encoded)
				}
			}
		}
		return browserTarget{base: strings.TrimRight(route.PanelEndpoint, "/") + "/api/mirror/browser/" + url.PathEscape(subject), headers: headers}, nil
	}
}

func readBrowserToken(ctx context.Context, route sandboxcluster.Route, container string) string {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := sandboxcluster.Connection(route.GRPCEndpoint)
	if err != nil {
		return ""
	}
	ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+route.ServiceToken)
	stream, err := bsspb.NewFileServiceClient(conn).ReadFile(ctx, &bsspb.ReadFileRequest{ContainerId: container, Path: "/tmp/blade-browserd.token"})
	if err != nil {
		return ""
	}
	var token strings.Builder
	for {
		chunk, err := stream.Recv()
		if err == io.EOF {
			return strings.TrimSpace(token.String())
		}
		// Only an authentication token is expected; do not buffer a sandbox-controlled file.
		if err != nil || token.Len()+len(chunk.GetData()) > 4096 {
			return ""
		}
		token.Write(chunk.GetData())
	}
}
