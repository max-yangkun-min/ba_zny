package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func persistentUserPAT(token string) bool {
	return strings.HasPrefix(token, "sk-blade-v3-") && !strings.HasPrefix(token, "sk-blade-v3-web-") && !strings.ContainsAny(token, "\r\n")
}

// userPATResolver exchanges an already verified browser credential at the
// deployment's trusted BO. The returned PAT must resolve to that same subject.
func userPATResolver(endpoint string) func(context.Context, string, string) (string, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	client := &http.Client{Timeout: 8 * time.Second, Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return func(ctx context.Context, presented, subject string) (string, error) {
		if persistentUserPAT(presented) {
			return presented, nil
		}
		u, e := url.Parse(endpoint)
		if e != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "http" && u.Scheme != "https") || subject == "" {
			return "", errors.New("用户凭据服务尚未就绪，请重新登录后重试")
		}
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		request := func(path, token string) (map[string]any, error) {
			req, e := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(endpoint, "/")+path, nil)
			if e != nil {
				return nil, e
			}
			req.Header.Set("Authorization", "Bearer "+token)
			resp, e := client.Do(req)
			if e != nil {
				return nil, errors.New("用户凭据服务暂不可达，请稍后重试")
			}
			defer resp.Body.Close()
			raw, e := io.ReadAll(io.LimitReader(resp.Body, (16<<10)+1))
			if e != nil || resp.StatusCode != http.StatusOK || len(raw) > 16<<10 {
				return nil, errors.New("用户凭据未能确认，请重新登录后重试")
			}
			var result map[string]any
			if json.Unmarshal(raw, &result) != nil {
				return nil, errors.New("用户凭据响应无效")
			}
			return result, nil
		}
		result, e := request("/api/v1/pat/v3/default", presented)
		if e != nil {
			return "", e
		}
		token, _ := result["token"].(string)
		if !persistentUserPAT(token) {
			return "", errors.New("用户凭据服务未返回有效的个人访问令牌")
		}
		info, e := request("/api/v1/pat/userinfo", token)
		if e != nil {
			return "", e
		}
		if info["sub"] != subject || info["typ"] != "pat" {
			return "", errors.New("个人访问令牌与当前登录账号不一致，请重新登录")
		}
		return token, nil
	}
}

func (h *connectorHandler) managedPAT(r *http.Request, subject string) (string, error) {
	credential := auth.SelectCredential(r, h.cookieName, false).Token
	if persistentUserPAT(credential) {
		return credential, nil
	}
	if h.resolvePAT == nil {
		return "", errors.New("用户凭据服务尚未就绪，请重新登录后重试")
	}
	return h.resolvePAT(r.Context(), credential, subject)
}
