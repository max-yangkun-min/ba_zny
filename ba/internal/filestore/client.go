package filestore

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client talks to the file service on behalf of one user.
//
// The client never invents a classification: whatever the service said is
// carried through, and a transport failure becomes unavailable. A network error
// must not surface as "not found", because a model would then create the file
// and overwrite whatever the service could not read.
type Client struct {
	BaseURL string
	UserID  string
	Token   string
	HTTP    *http.Client
	// Timeout bounds one call. NFS is remote, so the bound is generous compared
	// to a local read but still far below a request timeout.
	Timeout time.Duration
}

// New builds a client. BaseURL is the service root, for example
// "http://filestore:18200".
func New(baseURL, userID, token string) (*Client, error) {
	parsed, err := url.Parse(strings.TrimRight(strings.TrimSpace(baseURL), "/"))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, Errorf(CodeInvalid, "file service URL is invalid")
	}
	if strings.TrimSpace(userID) == "" {
		return nil, Errorf(CodeInvalid, "file service user id is empty")
	}
	return &Client{
		BaseURL: parsed.String(),
		UserID:  userID,
		Token:   token,
		Timeout: 15 * time.Second,
	}, nil
}

func (c *Client) endpoint(logical string) string {
	query := url.Values{"path": []string{logical}}
	return c.BaseURL + "/v1/files?" + query.Encode()
}

func (c *Client) do(ctx context.Context, method, endpoint string, body []byte, headers map[string]string) (*http.Response, error) {
	if c.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.Timeout)
		defer cancel()
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, endpoint, reader)
	if err != nil {
		return nil, Errorf(CodeInvalid, "build file request")
	}
	request.Header.Set("X-Blade-User", c.UserID)
	if c.Token != "" {
		request.Header.Set("Authorization", "Bearer "+c.Token)
	}
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	client := c.HTTP
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(request)
	if err != nil {
		// A transport failure says nothing about the file. Reporting it as
		// unavailable keeps the caller from treating it as a missing file.
		if ctx.Err() != nil {
			return nil, &Error{Code: CodeUnavailable, Message: "file service timed out"}
		}
		return nil, &Error{Code: CodeUnavailable, Message: "file service is unreachable"}
	}
	return response, nil
}

// failure turns a non-2xx response into a classified error.
func failure(response *http.Response) error {
	defer response.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	var payload struct {
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if json.Unmarshal(raw, &payload) == nil && payload.Code != "" {
		return FromCode(payload.Code, payload.Error)
	}
	// No recognised code: keep it unavailable unless the status is unambiguous.
	switch response.StatusCode {
	case http.StatusNotFound:
		return &Error{Code: CodeNotFound, Message: "no such file"}
	case http.StatusForbidden:
		return &Error{Code: CodeForbidden, Message: "permission denied"}
	case http.StatusBadRequest:
		return &Error{Code: CodeInvalid, Message: "invalid file request"}
	case http.StatusConflict:
		return &Error{Code: CodeConflict, Message: "file changed since it was read"}
	case http.StatusRequestEntityTooLarge:
		return &Error{Code: CodeTooLarge, Message: "file is too large"}
	default:
		return Errorf(CodeUnavailable, "file service returned HTTP %d", response.StatusCode)
	}
}

// Read returns the file contents up to limit bytes.
func (c *Client) Read(ctx context.Context, logical string, limit int64) ([]byte, error) {
	endpoint := c.endpoint(logical)
	if limit > 0 {
		endpoint += fmt.Sprintf("&limit=%d", limit)
	}
	response, err := c.do(ctx, http.MethodGet, endpoint, nil, nil)
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, failure(response)
	}
	defer response.Body.Close()
	reader := io.Reader(response.Body)
	if limit > 0 {
		reader = io.LimitReader(response.Body, limit+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, &Error{Code: CodeUnavailable, Message: "read from file service failed"}
	}
	if limit > 0 && int64(len(data)) > limit {
		return nil, Errorf(CodeTooLarge, "file exceeds read limit of %d bytes", limit)
	}
	return data, nil
}

// Write replaces the file. An empty expectedVersion writes unconditionally;
// otherwise the service refuses when the file changed since that version.
func (c *Client) Write(ctx context.Context, logical string, data []byte, expectedVersion string) (Info, error) {
	headers := map[string]string{}
	if expectedVersion != "" {
		headers["X-Blade-Expected-Version"] = expectedVersion
	}
	response, err := c.do(ctx, http.MethodPut, c.endpoint(logical), data, headers)
	if err != nil {
		return Info{}, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return Info{}, failure(response)
	}
	defer response.Body.Close()
	var info Info
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&info); err != nil {
		return Info{}, &Error{Code: CodeUnavailable, Message: "file service returned an invalid response"}
	}
	return info, nil
}

// Stat reports whether the path exists.
func (c *Client) Stat(ctx context.Context, logical string) (Info, error) {
	response, err := c.do(ctx, http.MethodPost, c.endpoint(logical), nil, nil)
	if err != nil {
		return Info{}, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return Info{}, failure(response)
	}
	defer response.Body.Close()
	var info Info
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&info); err != nil {
		return Info{}, &Error{Code: CodeUnavailable, Message: "file service returned an invalid response"}
	}
	return info, nil
}

// List returns the directory members.
func (c *Client) List(ctx context.Context, logical string) ([]Entry, error) {
	response, err := c.do(ctx, http.MethodGet, c.endpoint(logical)+"&list=1", nil, nil)
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, failure(response)
	}
	defer response.Body.Close()
	var payload struct {
		Entries []Entry `json:"entries"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 8<<20)).Decode(&payload); err != nil {
		return nil, &Error{Code: CodeUnavailable, Message: "file service returned an invalid listing"}
	}
	return payload.Entries, nil
}

// Remove deletes one file.
func (c *Client) Remove(ctx context.Context, logical string) error {
	response, err := c.do(ctx, http.MethodDelete, c.endpoint(logical), nil, nil)
	if err != nil {
		return err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return failure(response)
	}
	response.Body.Close()
	return nil
}
