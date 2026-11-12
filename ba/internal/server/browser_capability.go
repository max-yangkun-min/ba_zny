package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
)

type browserCapability struct {
	Enabled  bool   `json:"enabled"`
	Source   string `json:"source"`
	Reason   string `json:"reason"`
	Revision string `json:"revision"`
}

type browserDisabledError struct{ Source string }

func (e *browserDisabledError) Error() string {
	return "BROWSER_DISABLED: 浏览器已禁用，请联系管理员开启；不要重试或自行启动浏览器"
}

func nodeBrowserCapability(ctx context.Context, client *http.Client, route sandboxcluster.Route, subject string) (browserCapability, error) {
	endpoint := strings.TrimRight(route.PanelEndpoint, "/") + "/api/browser-policy/" + url.PathEscape(subject)
	token := route.ServiceToken
	if sandboxcluster.Enabled() {
		endpoint = strings.TrimRight(os.Getenv("BLADE_SANDBOX_CLUSTER_URL"), "/") + "/api/v1/sandbox-cluster/browser-policy/" + url.PathEscape(subject)
		token = os.Getenv("BLADE_OS_SERVICE_TOKEN")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return browserCapability{}, err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return browserCapability{}, err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return browserCapability{}, errors.New("browser capability policy is unavailable")
	}
	var wire struct {
		Enabled  *bool  `json:"enabled"`
		Source   string `json:"source"`
		Reason   string `json:"reason"`
		Revision string `json:"revision"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&wire) != nil || wire.Enabled == nil || wire.Source == "" {
		return browserCapability{}, errors.New("invalid browser capability policy")
	}
	return browserCapability{Enabled: *wire.Enabled, Source: wire.Source, Reason: wire.Reason, Revision: wire.Revision}, nil
}

func (h *sessionBrowser) writeCapability(w http.ResponseWriter, r *http.Request, user string) {
	if h.capability == nil {
		h.probe(w, 503, "浏览器能力信息暂不可用")
		return
	}
	policy, err := h.capability(r.Context(), user)
	if err != nil {
		h.resolveFailure(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(policy)
}

func writeBrowserDisabled(w http.ResponseWriter, disabled *browserDisabledError) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(struct {
		Detail    string `json:"detail"`
		Code      string `json:"code"`
		Source    string `json:"source"`
		Retryable bool   `json:"retryable"`
	}{disabled.Error(), "BROWSER_DISABLED", disabled.Source, false})
}
