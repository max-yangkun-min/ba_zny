package server

import (
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
)

func (h *HistoryHandler) ImagesHandler(workspace string) http.Handler {
	return h.readable(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serveSessionImage(w, r, workspace)
	}))
}

func serveSessionImage(w http.ResponseWriter, r *http.Request, workspace string) {
	asset := r.PathValue("asset_id")
	variant := r.URL.Query().Get("variant")
	if variant != "" && variant != "preview" && variant != "model-v1" {
		http.Error(w, "invalid image variant", 400)
		return
	}
	file, err := sessions.OpenImageAsset(workspace, sessionIDFromRequest(r), asset, variant)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "private, no-cache")
	w.Header().Set("ETag", `"`+asset+"-"+strconv.FormatInt(info.ModTime().UnixNano(), 10)+"-"+strconv.FormatInt(info.Size(), 10)+`"`)
	header := make([]byte, 512)
	count, _ := file.Read(header)
	if _, err = file.Seek(0, 0); err != nil {
		http.Error(w, "image unavailable", 500)
		return
	}
	contentType := http.DetectContentType(header[:count])
	switch contentType {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp":
		w.Header().Set("Content-Type", contentType)
	default:
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", `attachment; filename="image"`)
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, asset, info.ModTime(), file)
}

// Public media access is scoped to a live share token, never to a caller-selected session.
func (h *ExportShareHandler) PublicImagesHandler(workspace string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.ApplyCORS(w, r)
		sessionID, ok := h.sharedSession(w, r)
		if !ok {
			return
		}
		r.SetPathValue("session_id", sessionID)
		serveSessionImage(w, r, workspace)
	})
}

var privateImageURL = regexp.MustCompile(`^/api/sessions/([^/]+)/media/([a-f0-9]{64})$`)

func shareImageReferences(value any, sessionID, token string) {
	switch node := value.(type) {
	case []any:
		for _, item := range node {
			shareImageReferences(item, sessionID, token)
		}
	case map[string]any:
		if node["type"] == "image_url" {
			if part, ok := node["image_url"].(map[string]any); ok {
				source, _ := part["url"].(string)
				match := privateImageURL.FindStringSubmatch(source)
				if len(match) == 3 && match[1] == sessionID {
					part["url"] = "/api/share/" + url.PathEscape(token) + "/media/" + match[2]
				}
			}
		}
		for _, item := range node {
			shareImageReferences(item, sessionID, token)
		}
	}
}
