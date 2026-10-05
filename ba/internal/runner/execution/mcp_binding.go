package execution

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// RunningSandboxMCPBinding selects only the existing default sandbox owned by
// this user. Cold preparation remains with the shared execution preparation
// path; a webpage cannot create a second container or choose a container ID.
func RunningSandboxMCPBinding(ctx context.Context, user string, key []byte) (address, token string, err error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	host := os.Getenv("DOCKER_HOST")
	if host == "" {
		host = "unix:///var/run/docker.sock"
	}
	base := "http://docker"
	if strings.HasPrefix(host, "unix://") {
		socket := strings.TrimPrefix(host, "unix://")
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}
	} else if strings.HasPrefix(host, "tcp://") {
		base = "http://" + strings.TrimPrefix(host, "tcp://")
	} else {
		return "", "", errors.New("沙盒连接不可用")
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second}
	filters, _ := json.Marshal(map[string][]string{"label": {"blade.user_id=" + user, "blade.sandbox_type=default"}, "status": {"running"}})
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/containers/json?filters="+url.QueryEscape(string(filters)), nil)
	if err != nil {
		return "", "", err
	}
	response, err := client.Do(request)
	if err != nil {
		return "", "", err
	}
	defer response.Body.Close()
	var containers []struct {
		ID string `json:"Id"`
	}
	if response.StatusCode != 200 || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&containers) != nil || len(containers) != 1 {
		return "", "", errors.New("请先在对话中启动此插件的运行环境")
	}
	request, err = http.NewRequestWithContext(ctx, http.MethodGet, base+"/containers/"+containers[0].ID+"/json", nil)
	if err != nil {
		return "", "", err
	}
	response, err = client.Do(request)
	if err != nil {
		return "", "", err
	}
	defer response.Body.Close()
	var container struct {
		Config struct {
			Labels map[string]string `json:"Labels"`
		} `json:"Config"`
		NetworkSettings struct {
			Ports map[string][]struct {
				HostIP   string `json:"HostIp"`
				HostPort string `json:"HostPort"`
			} `json:"Ports"`
		} `json:"NetworkSettings"`
	}
	if response.StatusCode != 200 || json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&container) != nil || container.Config.Labels["blade.user_id"] != user {
		return "", "", errors.New("沙盒身份不可用")
	}
	bindings := container.NetworkSettings.Ports["9225/tcp"]
	if len(bindings) == 0 || bindings[0].HostPort == "" {
		return "", "", errors.New("沙盒插件通道暂时不可用")
	}
	proxy := os.Getenv("BLADE_BROWSERD_PROXY_HOST")
	if proxy == "" {
		proxy = bindings[0].HostIP
	}
	if proxy == "" || proxy == "0.0.0.0" || proxy == "::" {
		proxy = "127.0.0.1"
	}
	token, err = serviceauth.DaemonToken(key, containers[0].ID)
	return net.JoinHostPort(proxy, bindings[0].HostPort), token, err
}
