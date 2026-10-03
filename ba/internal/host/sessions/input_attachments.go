package sessions

import (
	"context"
	"path/filepath"
	"strings"
)

// PrepareInputAttachments resolves the existing uploaded-file marker through
// the run's execution reader, never through server-local workspace guesses.
// Display images remain in history; the shared model serializer decides whether
// the selected model may receive image input.
func PrepareInputAttachments(ctx context.Context, workspace, sid string, content any, read func(context.Context, string) ([]byte, error)) (any, error) {
	var parts []any
	wasString := false
	switch value := content.(type) {
	case string:
		wasString = true
		parts = []any{map[string]any{"type": "text", "text": value}}
	case []any:
		for _, raw := range value {
			if part, ok := raw.(map[string]any); ok && (part["type"] == "image" || part["type"] == "image_url") {
				return content, nil
			}
		}
		parts = append([]any(nil), value...)
	default:
		return content, nil
	}
	if read == nil {
		return content, nil
	}
	seen := map[string]bool{}
	var images []any
	for i, raw := range parts {
		part, ok := raw.(map[string]any)
		if !ok || part["type"] != "text" {
			continue
		}
		text, ok := part["text"].(string)
		if !ok {
			continue
		}
		var omitted []string
		for _, match := range imageAttachmentPaths.FindAllStringSubmatch(text, -1) {
			path := strings.TrimSpace(match[2])
			if path == "" {
				path = strings.TrimSpace(match[1])
			}
			if path == "" || seen[path] || filepath.IsAbs(path) {
				continue
			}
			safe := true
			for _, component := range strings.Split(filepath.ToSlash(path), "/") {
				if component == ".." {
					safe = false
				}
			}
			if !safe {
				continue
			}
			switch strings.ToLower(filepath.Ext(path)) {
			case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp":
			default:
				continue
			}
			payload, err := read(ctx, path)
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if err != nil {
				continue
			} // Missing/removed attachments retain their visible file reference.
			seen[path] = true
			if len(payload) > 10*1024*1024 {
				omitted = append(omitted, "[图片未发送给模型: "+path+"]\n原因: 图片文件超过大小限制。图片已保存到工作区路径: "+path)
				continue
			}
			image, err := PrepareRunnerImage(workspace, sid, payload)
			if err != nil {
				return nil, err
			}
			images = append(images, map[string]any{"type": "image_url", "image_url": map[string]any{
				"url": "/api/sessions/" + sid + "/media/" + image.AssetID, "source_path": path, "width": image.Width, "height": image.Height,
			}})
		}
		if len(omitted) > 0 {
			copy := map[string]any{}
			for key, value := range part {
				copy[key] = value
			}
			copy["text"] = text + "\n\n" + strings.Join(omitted, "\n\n")
			parts[i] = copy
		}
	}
	if len(images) == 0 && wasString {
		return parts[0].(map[string]any)["text"], nil
	}
	return append(parts, images...), nil
}
