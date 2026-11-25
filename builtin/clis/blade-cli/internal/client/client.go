package client

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"os"
	"path/filepath"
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
	ErrConfig
	ErrAuth
	ErrServer
	ErrNetwork
	ErrInput
	ErrTimeout
	ErrInterrupted
)

type Error struct {
	Kind    ErrKind
	Status  int
	Code    string
	Detail  string
	Message string
}

func (e *Error) Error() string { return e.Message }

func newError(kind ErrKind, format string, args ...any) *Error {
	return &Error{Kind: kind, Message: fmt.Sprintf(format, args...)}
}

func NewInputError(format string, args ...any) *Error {
	return newError(ErrInput, format, args...)
}

func NewAuthError(format string, args ...any) *Error {
	return newError(ErrAuth, format, args...)
}

func NewConfigError(format string, args ...any) *Error {
	return newError(ErrConfig, format, args...)
}

func NewServerError(format string, args ...any) *Error {
	return newError(ErrServer, format, args...)
}

func NewNetworkError(format string, args ...any) *Error {
	return newError(ErrNetwork, format, args...)
}

func NewTimeoutError(format string, args ...any) *Error {
	return newError(ErrTimeout, format, args...)
}

func NewInterruptedError(format string, args ...any) *Error {
	return newError(ErrInterrupted, format, args...)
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
		SetHeader("X-Blade-Client", "blade-cli").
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
		SetHeader("X-Blade-Client", "blade-cli").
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
	var missing []string
	if url == "" {
		missing = append(missing, EnvAPIURL)
	}
	if token == "" {
		missing = append(missing, EnvAPIToken)
	}
	if len(missing) > 0 {
		return "", "", newError(
			ErrConfig,
			"configuration error: %s required; set the missing environment variable(s) before running blade",
			strings.Join(missing, " and "),
		)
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

// GetToWriter 将 GET 响应直接流式写入 destination，避免大文件完整进入内存。
func (c *Client) GetToWriter(
	path string,
	query map[string]string,
	destination io.Writer,
) error {
	return c.getToWriterWithTimeout(path, query, destination, 0)
}

// GetToWriterSlow 与 GetToWriter 相同，但用独立的长超时客户端。
//
// resty 的 SetTimeout 落在 http.Client 上，而 Go 的 client timeout **把读响应体
// 也算在内**。默认 30 秒意味着 2 GB 要跑到 68 MB/s 才不会中断——大文件下载在
// 常见网络下必然失败。大文件传输必须用这个入口。
func (c *Client) GetToWriterSlow(
	path string,
	query map[string]string,
	destination io.Writer,
	timeout time.Duration,
) error {
	return c.getToWriterWithTimeout(path, query, destination, timeout)
}

func (c *Client) getToWriterWithTimeout(
	path string,
	query map[string]string,
	destination io.Writer,
	timeout time.Duration,
) error {
	rest := c.rest
	if timeout > 0 {
		rest = resty.New().
			SetBaseURL(c.URL).
			SetHeader("Authorization", "Bearer "+c.Token).
			SetHeader("Accept", "application/json").
			SetHeader("X-Blade-Client", "blade-cli").
			SetTimeout(timeout)
	}
	req := rest.R().SetDoNotParseResponse(true)
	for key, value := range query {
		if value != "" {
			req.SetQueryParam(key, value)
		}
	}
	resp, err := req.Get(path)
	if err != nil {
		return c.handle(resp, err)
	}
	defer resp.RawBody().Close()
	if resp.StatusCode() < 200 || resp.StatusCode() >= 300 {
		body, readErr := io.ReadAll(io.LimitReader(resp.RawBody(), 64<<10))
		if readErr != nil {
			return newError(ErrNetwork, "read error response: %v", readErr)
		}
		return c.handleStatus(resp.StatusCode(), string(body))
	}
	if _, copyErr := io.Copy(destination, resp.RawBody()); copyErr != nil {
		return newError(ErrInput, "write downloaded file: %v", copyErr)
	}
	return nil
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

// Put 发起 PUT 请求并把 JSON 反序列化到 out。
func (c *Client) Put(path string, body any, out any) error {
	req := c.rest.R().SetBody(body).SetHeader("Content-Type", "application/json")
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Put(path)
	return c.handle(resp, err)
}

// PostWithTimeoutHeaders 与 PostWithTimeout 相同，另带额外请求头（工作流回调用）。
func (c *Client) PostWithTimeoutHeaders(path string, body any, out any, timeout time.Duration, headers map[string]string) error {
	rest := resty.New().
		SetBaseURL(c.URL).
		SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").
		SetHeader("X-Blade-Client", "blade-cli").
		SetTimeout(timeout)
	req := rest.R().SetBody(body).SetHeader("Content-Type", "application/json")
	for k, v := range headers {
		req.SetHeader(k, v)
	}
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	return c.handle(resp, err)
}

// PutRaw 以原始字节体发起 PUT。分块传输传的是二进制片段，不是 JSON——
// 走 SetBody(JSON) 会被再编码一次。用独立 resty 实例放宽超时：单块可能有几 MB。
func (c *Client) PutRaw(path string, body []byte, out any) error {
	rest := resty.New().
		SetBaseURL(c.URL).
		SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").
		SetHeader("X-Blade-Client", "blade-cli").
		SetTimeout(10 * time.Minute)
	req := rest.R().
		SetBody(body).
		SetHeader("Content-Type", "application/octet-stream")
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Put(path)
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
		SetHeader("X-Blade-Client", "blade-cli").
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
		SetHeader("X-Blade-Client", "blade-cli").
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

// PostMultipartReader streams one already-open file without retaining its bytes.
func (c *Client) PostMultipartReader(path string, query, fields map[string]string, fieldName, fileName string, source io.Reader, out any, timeout time.Duration) error {
	bodyReader, bodyWriter := io.Pipe()
	writer := multipart.NewWriter(bodyWriter)
	contentType := writer.FormDataContentType()
	done := make(chan error, 1)
	go func() {
		for key, value := range fields {
			if err := writer.WriteField(key, value); err != nil {
				_ = bodyWriter.CloseWithError(err)
				done <- err
				return
			}
		}
		part, err := writer.CreateFormFile(fieldName, filepath.Base(fileName))
		if err == nil {
			_, err = io.Copy(part, source)
		}
		if err == nil {
			err = writer.Close()
		}
		_ = bodyWriter.CloseWithError(err)
		done <- err
	}()
	rest := resty.New().SetBaseURL(c.URL).SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").SetHeader("X-Blade-Client", "blade-cli").SetTimeout(timeout)
	req := rest.R().SetBody(bodyReader).SetHeader("Content-Type", contentType)
	for key, value := range query {
		if value != "" {
			req.SetQueryParam(key, value)
		}
	}
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	_ = bodyReader.Close()
	writeErr := <-done
	if err = c.handle(resp, err); err != nil {
		return err
	}
	if writeErr != nil {
		return newError(ErrInput, "prepare upload: %v", writeErr)
	}
	return nil
}

type MultipartFile struct {
	Name string
	Path string
}

// PostMultipartFiles 上传多个文件，并可通过 paths 保留或指定 workspace 相对路径。
func (c *Client) PostMultipartFiles(
	path string,
	query map[string]string,
	files []MultipartFile,
	paths []string,
	out any,
	timeout time.Duration,
) error {
	bodyReader, bodyWriter := io.Pipe()
	writer := multipart.NewWriter(bodyWriter)
	contentType := writer.FormDataContentType()
	writeResult := make(chan error, 1)
	go func() {
		err := writeMultipartFiles(writer, files, paths)
		if err == nil {
			err = writer.Close()
		}
		_ = bodyWriter.CloseWithError(err)
		writeResult <- err
	}()

	rest := resty.New().
		SetBaseURL(c.URL).
		SetHeader("Authorization", "Bearer "+c.Token).
		SetHeader("Accept", "application/json").
		SetHeader("X-Blade-Client", "blade-cli").
		SetTimeout(timeout)
	req := rest.R().SetBody(bodyReader).SetHeader("Content-Type", contentType)
	for key, value := range query {
		if value != "" {
			req.SetQueryParam(key, value)
		}
	}
	if out != nil {
		req.SetResult(out)
	}
	resp, err := req.Post(path)
	_ = bodyReader.Close()
	if writeErr := <-writeResult; writeErr != nil {
		return newError(ErrInput, "prepare upload: %v", writeErr)
	}
	return c.handle(resp, err)
}

func writeMultipartFiles(
	writer *multipart.Writer,
	files []MultipartFile,
	paths []string,
) error {
	for _, file := range files {
		source, err := os.Open(file.Path)
		if err != nil {
			return fmt.Errorf("open %q: %w", file.Path, err)
		}
		part, err := writer.CreateFormFile("files", filepath.Base(file.Name))
		if err == nil {
			_, err = io.Copy(part, source)
		}
		closeErr := source.Close()
		if err != nil {
			return fmt.Errorf("write %q: %w", file.Path, err)
		}
		if closeErr != nil {
			return fmt.Errorf("close %q: %w", file.Path, closeErr)
		}
	}
	if len(paths) == 0 {
		return nil
	}
	raw, err := json.Marshal(paths)
	if err != nil {
		return fmt.Errorf("encode upload paths: %w", err)
	}
	if err := writer.WriteField("paths", string(raw)); err != nil {
		return fmt.Errorf("write upload paths: %w", err)
	}
	return nil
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
	return c.handleStatus(resp.StatusCode(), resp.String())
}

func (c *Client) handleStatus(code int, rawBody string) error {
	if code >= 200 && code < 300 {
		return nil
	}
	body, errorCode := decodeErrorBody(rawBody)
	var failure *Error
	switch {
	case code == 401:
		failure = newError(ErrAuth, "auth failed (status %d): %s", code, body)
	case code == 402:
		failure = newError(ErrServer, "服务余额或额度不足 (status %d): %s", code, body)
	case code == 403:
		failure = newError(ErrAuth, "request denied (status %d): %s", code, body)
	case code == 429:
		failure = newError(ErrServer, "请求过于频繁 (status %d): %s", code, body)
	case code >= 400 && code < 500:
		failure = newError(ErrInput, "request rejected (status %d): %s", code, body)
	case code >= 500:
		failure = newError(ErrServer, "server error (status %d): %s", code, body)
	default:
		failure = newError(ErrUnknown, "unexpected status %d: %s", code, body)
	}
	failure.Status, failure.Code, failure.Detail = code, errorCode, body
	return failure
}

func decodeErrorBody(body string) (message, code string) {
	body = strings.TrimSpace(body)
	if body == "" {
		return "<empty response>", ""
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(body), &payload); err == nil {
		for _, key := range []string{"detail", "message", "error"} {
			value := payload[key]
			if value == nil {
				continue
			}
			if object, ok := value.(map[string]any); ok {
				code, _ = object["code"].(string)
				for _, field := range []string{"user_message", "message", "error"} {
					if message, ok := object[field].(string); ok && strings.TrimSpace(message) != "" {
						return snippet(message), code
					}
				}
			}
			if message := formatErrorValue(value); message != "" {
				return snippet(message), code
			}
		}
	}
	return snippet(body), ""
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

const maxErrorMessageChars = 16000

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
