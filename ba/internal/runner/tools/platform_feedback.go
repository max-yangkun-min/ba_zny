package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

const (
	feedbackMaxImages     = 5
	feedbackMaxImageBytes = 10 << 20
)

var feedbackImageMIMEs = map[string]bool{
	"image/jpeg": true,
	"image/png":  true,
	"image/gif":  true,
	"image/webp": true,
}

// platformFeedback submits a support thread as the current user. The images are
// sandbox files: the runner reads them here and uploads the bytes, because the
// gateway only forwards the request and never reads the user's sandbox.
func (d *Dispatcher) platformFeedback(ctx context.Context, args map[string]any) (json.RawMessage, error) {
	images, err := d.feedbackImages(ctx, args["images"])
	if err != nil {
		return nil, err
	}
	token := d.env["BLADE_API_TOKEN"]
	if d.api == nil || token == "" {
		return nil, fmt.Errorf("平台调用凭据暂不可用")
	}
	created, err := d.api.CreateFeedback(ctx, d.lookup, token, textArg(args, "description"), textArg(args, "page_url"), images)
	if err != nil {
		return nil, feedbackSubmitError(err)
	}
	return json.Marshal(map[string]any{
		"thread_id":  created.ThreadID,
		"message_id": created.MessageID,
		"message":    "问题反馈已提交给支持团队。告诉用户反馈编号；不要重复提交同一条反馈。",
	})
}

// feedbackSubmitError turns the gateway status wrapper into the service's own
// readable message; the model should not have to parse transport details.
func feedbackSubmitError(err error) error {
	var rejected *serverapi.StatusError
	if !errors.As(err, &rejected) {
		return err
	}
	var payload struct {
		Detail any    `json:"detail"`
		Error  string `json:"error"`
	}
	if json.Unmarshal([]byte(rejected.Body), &payload) != nil {
		return err
	}
	if payload.Error != "" {
		return errors.New(payload.Error)
	}
	if detail, ok := payload.Detail.(string); ok && detail != "" {
		return errors.New(detail)
	}
	return err
}

func (d *Dispatcher) feedbackImages(ctx context.Context, value any) ([]serverapi.FeedbackImage, error) {
	if value == nil {
		return nil, nil
	}
	list, ok := value.([]any)
	if !ok {
		if names, isStrings := value.([]string); isStrings {
			list = make([]any, len(names))
			for i, name := range names {
				list[i] = name
			}
		} else {
			return nil, fmt.Errorf("images 必须是图片文件路径列表")
		}
	}
	if len(list) > feedbackMaxImages {
		return nil, fmt.Errorf("一次最多提交 %d 张图片", feedbackMaxImages)
	}
	images := make([]serverapi.FeedbackImage, 0, len(list))
	for _, item := range list {
		name, ok := item.(string)
		if !ok || strings.TrimSpace(name) == "" {
			return nil, fmt.Errorf("图片路径必须是非空字符串")
		}
		resolved := d.resolvePath(name)
		data, err := d.execution.ReadFile(ctx, resolved, feedbackMaxImageBytes+1)
		if err != nil {
			return nil, fmt.Errorf("无法读取图片 %s：%v", name, err)
		}
		if len(data) > feedbackMaxImageBytes {
			return nil, fmt.Errorf("单张图片不能超过 %dMB", feedbackMaxImageBytes>>20)
		}
		mime := http.DetectContentType(data)
		if index := strings.IndexByte(mime, ';'); index >= 0 {
			mime = mime[:index]
		}
		if !feedbackImageMIMEs[mime] {
			return nil, fmt.Errorf("%s 不是 JPG、PNG、GIF 或 WEBP 图片", name)
		}
		filename := path.Base(resolved)
		if filename == "" || filename == "." || filename == "/" {
			filename = "图片"
		}
		images = append(images, serverapi.FeedbackImage{Filename: filename, MIME: mime, Data: data})
	}
	return images, nil
}
