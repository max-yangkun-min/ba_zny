package client

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/go-resty/resty/v2"
)

const (
	EnvAPIURL   = "BLADE_API_URL"
	EnvAPIToken = "BLADE_API_TOKEN"
)

// ErrKind 把错误分类到固定退出码（main.go 的 ExitCodeFor 用）。
type ErrKind int

const (
	ErrUnknown ErrKind = iota
	ErrConfig          // 缺少 URL/Token：退出码 4
	ErrAuth            // 401/403：退出码 4
	ErrServer          // 5xx 或解析失败：退出码 5
	ErrNetwork         // 连接失败/超时：退出码 6
	ErrInput           // 4xx 业务报错：退出码 2
)

type Error struct {
	Kind    ErrKind
	Status  int
	Message string
}

func (e *Error) Error() string { return e.Message }

func newError(kind ErrKind, format string, args ...any) *Error {
	return &Error{Kind: kind, Message: fmt.Sprintf(format, args...)}
}

func NewInputError(format string, args ...any) *Error {
	return newError(ErrInput, format, args...)
}

// Client 是对 REST API 的薄封装。每次调用都从 env 重新读取，方便测试覆盖。
type Client struct {
	URL   string
	Token string
	rest  *resty.Client
}

func New() (*Client, error) {
	url, token, err := readConfig(os.Getenv(EnvAPIURL), os.Getenv(EnvAPIToken))
	if err != nil {
		return nil, err
	}
	r := resty.New().
		SetBaseURL(url).
		SetHeader("Authorization", "Bearer "+token).
		SetHeader("Accept", "application/json").
		SetTimeout(30 * time.Second)
	return &Client{URL: url, Token: token, rest: r}, nil
}

// NewWith 让 cobra 的 --api-url / --api-token flag 直接覆盖 env。
func NewWith(url, token string) (*Client, error) {
	url, token, err := readConfig(url, token)
	if err != nil {
		return nil, err
	}
	r := resty.New().
		SetBaseURL(url).
		SetHeader("Authorization", "Bearer "+token).
		SetHeader("Accept", "application/json").
		SetTimeout(30 * time.Second)
	return &Client{URL: url, Token: token, rest: r}, nil
}

func readConfig(url, token string) (string, string, error) {
	url = strings.TrimSpace(url)
	token = strings.TrimSpace(token)
	if url == "" {
		url = strings.TrimSpace(os.Getenv(EnvAPIURL))
	}
	if token == "" {
		token = strings.TrimSpace(os.Getenv(EnvAPIToken))
	}
	if url == "" {
		return "", "", newError(ErrConfig,
			"%s is not set; hint: 在会话内运行 blade 时由后端自动注入，本机使用可手动 export %s=http://127.0.0.1:8020",
			EnvAPIURL, EnvAPIURL)
	}
	if token == "" {
		return "", "", newError(ErrConfig,
			"%s is not set; hint: 在 Web 控制台「个人 API Key」页面创建一个 token 后 export %s=sk-blade-...",
			EnvAPIToken, EnvAPIToken)
	}
	return strings.TrimRight(url, "/"), token, nil
}

// Get 发起 GET 请求并把 JSON 反序列化到 out。
func (c *Client) Get(path string, query map[string]string, out any) error {
	req := c.rest.R().SetResult(out)
	for k, v := range query {
		if v != "" {
			req.SetQueryParam(k, v)
		}
	}
	resp, err := req.Get(path)
	return c.handle(resp, err)
}

// GetBinary 发起 GET 请求并返回原始字节流，供文件下载使用。
func (c *Client) GetBinary(path string, query map[string]string) ([]byte, error) {
	req := c.rest.R().SetDoNotParseResponse(true)
	for k, v := range query {
		if v != "" {
			req.SetQueryParam(k, v)
		}
	}
	resp, err := req.Get(path)
	if err != nil {
		return nil, c.handle(resp, err)
	}
	defer resp.RawBody().Close()
	if handleErr := c.handle(resp, nil); handleErr != nil {
		return nil, handleErr
	}
	body, readErr := io.ReadAll(resp.RawBody())
	if readErr != nil {
		return nil, newError(ErrNetwork, "read response body: %v", readErr)
	}
	return body, nil
}

// Post 发起 POST 请求并把 JSON 反序列化到 out。
func (c *Client) Post(path string, body any, out any) error {
	req := c.rest.R().SetBody(body).SetHeader("Content-Type", "application/json")
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	return c.handle(resp, err)
}

// Patch 发起 PATCH 请求并把 JSON 反序列化到 out。
func (c *Client) Patch(path string, body any, out any) error {
	req := c.rest.R().SetBody(body).SetHeader("Content-Type", "application/json")
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Patch(path)
	return c.handle(resp, err)
}

// PostWithTimeout 与 Post 相同，但使用独立的请求超时。
// 技能工具执行（首次含依赖安装）可能远超默认 30s，需要按请求放宽。
// resty 的 SetTimeout 作用在 http.Client 上，无法被更长的 context 覆盖，
// 因此这里用同配置的新 resty 实例。
func (c *Client) PostWithTimeout(path string, body any, out any, timeout time.Duration) error {
	rest := resty.New().
		SetBaseURL(c.URL).
		SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").
		SetTimeout(timeout)
	req := rest.R().SetBody(body).SetHeader("Content-Type", "application/json")
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	return c.handle(resp, err)
}

// PostMultipart 以 multipart/form-data 上传一个文件字段，并把 JSON 反序列化到 out。
// 用独立 resty 实例支持按请求放宽超时（上传 + registry 侧建 repo 可能较慢）。
func (c *Client) PostMultipart(
	path string,
	query map[string]string,
	fieldName, fileName string,
	data []byte,
	out any,
	timeout time.Duration,
) error {
	rest := resty.New().
		SetBaseURL(c.URL).
		SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").
		SetTimeout(timeout)
	req := rest.R().SetFileReader(fieldName, fileName, bytes.NewReader(data))
	for k, v := range query {
		if v != "" {
			req.SetQueryParam(k, v)
		}
	}
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	return c.handle(resp, err)
}

// Delete 发起 DELETE 请求并把 JSON 反序列化到 out。
func (c *Client) Delete(path string, out any) error {
	req := c.rest.R()
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Delete(path)
	return c.handle(resp, err)
}

func (c *Client) handle(resp *resty.Response, err error) error {
	if err != nil {
		return newError(ErrNetwork, "network: %v", err)
	}
	code := resp.StatusCode()
	body := errorMessage(resp.String())
	switch {
	case code >= 200 && code < 300:
		return nil
	case code == 401 || code == 403:
		return newError(ErrAuth, "auth failed (status %d): %s", code, body)
	case code >= 400 && code < 500:
		return newError(ErrInput, "request rejected (status %d): %s", code, body)
	case code >= 500:
		return newError(ErrServer, "server error (status %d): %s", code, body)
	default:
		return newError(ErrUnknown, "unexpected status %d: %s", code, body)
	}
}

func errorMessage(body string) string {
	body = strings.TrimSpace(body)
	if body == "" {
		return "<empty response>"
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(body), &payload); err == nil {
		for _, key := range []string{"detail", "message", "error"} {
			if value, ok := payload[key]; ok {
				return snippet(formatErrorValue(value))
			}
		}
	}
	return snippet(body)
}

func formatErrorValue(value any) string {
	switch typed := value.(type) {
	case string:
		return strings.TrimSpace(typed)
	case []any, map[string]any:
		raw, err := json.Marshal(typed)
		if err == nil {
			return string(raw)
		}
	}
	return strings.TrimSpace(fmt.Sprint(value))
}

// maxErrorMessageChars 限制错误消息长度。部署失败等错误会携带容器日志
// （最多 200 行），智能体需要完整内容才能定位问题，因此上限要足够大；
// 仍保留兜底截断，防止代理返回的整页 HTML 之类的超大响应刷爆上下文。
const maxErrorMessageChars = 16000

// 超长时保留开头（错误摘要在最前）和结尾（traceback 的根因在最后），丢弃中间。
const snippetHeadChars = 4000

func snippet(body string) string {
	body = strings.TrimSpace(body)
	runes := []rune(body)
	if len(runes) <= maxErrorMessageChars {
		return body
	}
	tailChars := maxErrorMessageChars - snippetHeadChars
	return string(runes[:snippetHeadChars]) +
		"\n... (中间内容过长已截断) ...\n" +
		string(runes[len(runes)-tailChars:])
}

// AsTypedError 解包成 *Error，用于 main.go 拿 Kind 决定退出码。
func AsTypedError(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return nil
}
