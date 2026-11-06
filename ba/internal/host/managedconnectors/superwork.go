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

// Configured allows unavailable deployment features to stop before resolving credentials.
func (s *SuperWorkClient) Configured() bool {
	_, err := s.endpoint()
	return err == nil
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
		if method == "PUT" && strings.HasSuffix(path, "/push-settings") && resp.StatusCode == 400 {
			message = "推送频率设置无效，请从当前可选项中重新选择"
		}
		// 邮箱凭据错误仅使用已知业务码，绝不拼接上游 body 或原始协议错误。
		if method == "PUT" && strings.HasSuffix(path, "/credentials") && resp.StatusCode == 400 {
			switch result["code"] {
			case "AUTH_REQUIRED":
				message = "邮件服务拒绝授权，请核对客户端授权码"
			case "INVALID_ACCOUNT":
				message = "请填写支持的完整邮箱地址和客户端授权码"
				if result["detail"] == "邮箱地址与所选品牌不匹配" {
					message = "邮箱地址与所选品牌不匹配"
				}
			case "UNREACHABLE":
				message = "邮件服务暂不可达，请稍后重试"
			case "MAIL_ERROR":
				message = "邮件服务操作失败，请稍后重试"
				if result["detail"] == "邮件服务器未提供支持的登录方式" || result["detail"] == "邮箱未返回有效 UID 世代" {
					message, _ = result["detail"].(string)
				}
			}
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
