package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/google/uuid"
)

func (d *Dispatcher) platformMedia(ctx context.Context, tool string, args map[string]any) loop.ToolResult {
	method, endpoint := "GET", "/api/media/models"
	var body any
	switch tool {
	case "image_generate":
		method, endpoint, body = "POST", "/api/media/images", args
	case "video_submit":
		method, endpoint, body = "POST", "/api/media/videos", args
	case "image_query":
		endpoint = "/api/media/images/" + url.PathEscape(textArg(args, "request_id"))
	case "video_query":
		endpoint = "/api/media/videos/" + url.PathEscape(textArg(args, "task_id"))
	}
	raw, err := d.platformAPI(ctx, method, endpoint, nil, body)
	if err != nil {
		var failure *serverapi.StatusError
		if errors.As(err, &failure) {
			var retained map[string]any
			if json.Unmarshal([]byte(failure.Body), &retained) == nil && (retained["id"] != nil || retained["request_id"] != nil) {
				return mediaFailure(retained, "生成结果未知或尚未完成；请用原编号查询，不要重新提交生成")
			}
		}
		return toolError(err.Error())
	}
	var result map[string]any
	if json.Unmarshal(raw, &result) != nil {
		return toolError("生成服务返回无效结果；不要重新提交生成")
	}
	download := ""
	extension := ".png"
	if tool == "image_generate" || tool == "image_query" {
		data, _ := result["data"].([]any)
		if len(data) != 1 {
			return mediaFailure(result, "图片生成返回的成果数量无效；不要重新提交生成")
		}
		entry, _ := data[0].(map[string]any)
		download, _ = entry["url"].(string)
		if download == "" {
			return mediaFailure(result, "图片已生成但未返回可下载成果；不要重新提交生成")
		}
	}
	if tool == "video_query" && result["status"] == "succeeded" {
		content, _ := result["content"].(map[string]any)
		download, _ = content["video_url"].(string)
		extension = ".mp4"
		if download == "" {
			return mediaFailure(result, "视频任务已成功但成果链接不可用，请保留原任务编号")
		}
	}
	if download == "" {
		return jsonResult(result)
	}
	data, mediaType, err := downloadMedia(ctx, download)
	if err != nil {
		return mediaFailure(result, "生成已完成，保存成果失败；请用原编号查询，不要重新生成。"+err.Error())
	}
	if extension == ".png" {
		switch mediaType {
		case "image/jpeg":
			extension = ".jpg"
		case "image/webp":
			extension = ".webp"
		case "image/png":
		default:
			return mediaFailure(result, "生成成果不是支持的图片格式；不要重新生成")
		}
	} else if mediaType != "video/mp4" && mediaType != "application/octet-stream" {
		return mediaFailure(result, "生成成果不是支持的视频格式，请保留原任务编号")
	}
	name := path.Join(d.workspaceRoot(), "generated-"+uuid.NewString()+extension)
	if err := d.execution.EnsureRunning(ctx); err != nil {
		return mediaFailure(result, "生成已完成但沙盒暂不可用；请用原编号查询，不要重新生成。"+err.Error())
	}
	if err := d.writeBytes(ctx, name, data); err != nil {
		return mediaFailure(result, "生成已完成但文件保存失败，请保留原任务编号；"+err.Error())
	}
	// Provider URLs are temporary and must not become the delivered attachment.
	delete(result, "data")
	delete(result, "content")
	result["file_path"] = d.artifactFilePath(name, d.workspaceRoot())
	result["delivery"] = "成果已保存。使用此会话文件路径，通过当前宿主的消息/附件发布工具交付；不要发布供应商临时链接。"
	output := jsonResult(result)
	output.Metadata = d.fileChangeMetadata(name, d.workspaceRoot())
	output.Metadata["artifact"] = d.fileArtifact(name, d.workspaceRoot(), "")
	return output
}

func downloadMedia(ctx context.Context, address string) ([]byte, string, error) {
	parsed, err := url.Parse(address)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil {
		return nil, "", fmt.Errorf("成果下载地址无效")
	}
	// A fresh client deliberately carries no PAT, service or provider credentials.
	client := &http.Client{Timeout: 2 * time.Minute, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 || req.URL.Scheme != "https" || req.URL.User != nil {
			return fmt.Errorf("成果重定向无效")
		}
		return nil
	}}
	request, _ := http.NewRequestWithContext(ctx, "GET", address, nil)
	response, err := client.Do(request)
	if err != nil {
		return nil, "", fmt.Errorf("无法下载成果")
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return nil, "", fmt.Errorf("成果下载暂时不可用")
	}
	const maximum = 100_000_000
	data, err := io.ReadAll(io.LimitReader(response.Body, maximum+1))
	if err != nil || len(data) == 0 || len(data) > maximum {
		return nil, "", fmt.Errorf("成果为空或超过100 MB文件限制")
	}
	mediaType := strings.Split(response.Header.Get("Content-Type"), ";")[0]
	if mediaType == "" || mediaType == "application/octet-stream" {
		mediaType = http.DetectContentType(data)
	}
	return data, mediaType, nil
}

func mediaFailure(result map[string]any, message string) loop.ToolResult {
	retained := map[string]any{"save_error": message}
	for _, key := range []string{"id", "request_id", "status"} {
		if value, ok := result[key]; ok {
			retained[key] = value
		}
	}
	if id, ok := retained["request_id"].(string); ok && id != "" {
		retained["recovery"] = map[string]any{"tool": "platform:media/image_query", "arguments": map[string]any{"request_id": id}}
	}
	if id, ok := retained["id"].(string); ok && id != "" {
		retained["recovery"] = map[string]any{"tool": "platform:media/video_query", "arguments": map[string]any{"task_id": id}}
	}
	output := jsonResult(retained)
	output.IsError = true
	return output
}
