package serverapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

// FeedbackImage is a screenshot read from the user's sandbox by the runner.
type FeedbackImage struct {
	Filename string
	MIME     string
	Data     []byte
}

type FeedbackCreated struct {
	ThreadID  string `json:"thread_id"`
	MessageID string `json:"message_id"`
}

// CreateFeedback uploads a support thread through the internal gateway. The
// gateway verifies that the run token belongs to the session owner and then
// forwards the same multipart body to the Python feedback API as that user.
func (c *Client) CreateFeedback(ctx context.Context, lookup Lookup, token, body, pageURL string, images []FeedbackImage) (FeedbackCreated, error) {
	if c.pluginURL == "" || token == "" {
		return FeedbackCreated{}, errors.New("平台调用凭据暂不可用")
	}
	var payload bytes.Buffer
	writer := multipart.NewWriter(&payload)
	if err := writer.WriteField("body", body); err != nil {
		return FeedbackCreated{}, err
	}
	if err := writer.WriteField("page_url", pageURL); err != nil {
		return FeedbackCreated{}, err
	}
	for _, image := range images {
		disposition := mime.FormatMediaType("form-data", map[string]string{"name": "files", "filename": image.Filename})
		if disposition == "" {
			return FeedbackCreated{}, errors.New("图片文件名无效")
		}
		header := textproto.MIMEHeader{}
		header.Set("Content-Disposition", disposition)
		header.Set("Content-Type", image.MIME)
		part, err := writer.CreatePart(header)
		if err != nil {
			return FeedbackCreated{}, err
		}
		if _, err := part.Write(image.Data); err != nil {
			return FeedbackCreated{}, err
		}
	}
	if err := writer.Close(); err != nil {
		return FeedbackCreated{}, err
	}

	gateway := *c
	gateway.baseURL = c.pluginURL
	endpoint, err := url.Parse(gateway.requestBase() + "/api/internal/runner/feedback")
	if err != nil {
		return FeedbackCreated{}, err
	}
	query := endpoint.Query()
	query.Set("session_id", lookup.SessionID)
	query.Set("user_id", lookup.UserID)
	endpoint.RawQuery = query.Encode()

	callCtx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint.String(), &payload)
	if err != nil {
		return FeedbackCreated{}, err
	}
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request.Header.Set("Authorization", serviceauth.Bearer(c.key))
	request.Header.Set("X-Blade-User-Token", token)
	response, err := c.http.Do(request)
	if err != nil {
		return FeedbackCreated{}, errors.New("提交反馈时连接中断；请先检查反馈列表，不要直接重试")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		text, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return FeedbackCreated{}, &StatusError{Path: "/api/feedback", Code: response.StatusCode, Body: redactCredential(string(text), token)}
	}
	var result platformtools.APIResponse
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&result); err != nil {
		return FeedbackCreated{}, errors.New("反馈提交结果无法确认；请先检查反馈列表，不要直接重试")
	}
	if result.Status < 200 || result.Status >= 300 {
		return FeedbackCreated{}, &StatusError{Path: "/api/feedback", Code: result.Status, Body: redactCredential(string(result.Body), token)}
	}
	var created FeedbackCreated
	if json.Unmarshal(result.Body, &created) != nil || created.ThreadID == "" {
		return FeedbackCreated{}, errors.New("反馈提交结果无法确认；请先检查反馈列表，不要直接重试")
	}
	return created, nil
}
