package managedconnectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// SuperWorkClient uses the administrator's endpoint and the verified caller PAT.
type SuperWorkClient struct {
	URL  string
	HTTP *http.Client
}

func NewSuperWorkClient(endpoint string) *SuperWorkClient {
	return &SuperWorkClient{URL: strings.TrimRight(endpoint, "/"), HTTP: &http.Client{Timeout: 40 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}
func (s *SuperWorkClient) endpoint() (string, error) {
	if s == nil {
		return "", errors.New("管理员尚未配置 SW 服务地址")
	}
	u, e := url.Parse(s.URL)
	if e != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("管理员尚未配置有效的 SW 服务地址")
	}
	return strings.TrimRight(s.URL, "/"), nil
}
func (s *SuperWorkClient) Request(ctx context.Context, method, path, token string, body any) (int, map[string]any, error) {
	endpoint, e := s.endpoint()
	if e != nil {
		return 0, nil, e
	}
	raw, e := json.Marshal(body)
	if e != nil {
		return 0, nil, e
	}
	req, e := http.NewRequestWithContext(ctx, method, endpoint+path, bytes.NewReader(raw))
	if e != nil {
		return 0, nil, e
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, e := s.HTTP.Do(req)
	if e != nil {
		return 0, nil, errors.New("SW 连接服务暂不可用，请稍后重试；已有授权仍保留")
	}
	defer resp.Body.Close()
	data, e := io.ReadAll(io.LimitReader(resp.Body, 1<<20+1))
	if e != nil || len(data) > 1<<20 {
		return resp.StatusCode, nil, errors.New("SW 响应读取失败")
	}
	var result map[string]any
	if json.Unmarshal(data, &result) != nil {
		return resp.StatusCode, nil, errors.New("SW 连接响应无效")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		message := "SW 请求未完成，请检查连接状态后重试"
		if resp.StatusCode == 401 {
			message = "用户 PAT 已失效，请重新登录或更新凭据"
		}
		if resp.StatusCode == 404 {
			message = "SW 中的连接已不存在，请重新连接"
		}
		return resp.StatusCode, nil, &RemoteError{Status: resp.StatusCode, Message: message, TraceID: safeIdentifier(result["trace_id"]), Code: safeIdentifier(result["code"])}
	}
	return resp.StatusCode, result, nil
}

type RemoteError struct {
	Status                 int
	Message, TraceID, Code string
}

func (e *RemoteError) Error() string { return e.Message }
func safeIdentifier(v any) string {
	s, _ := v.(string)
	if len(s) > 128 {
		return ""
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("-_.:", r)) {
			return ""
		}
	}
	return s
}
