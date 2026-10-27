package server

import (
	"context"
	"crypto/sha256"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/feishu"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

const connectorFilesPath = "/api/connectors/{name}/files"
const connectorFilePath = "/api/connectors/{name}/files/{artifact_id}"

func (h *connectorHandler) feishuFiles(w http.ResponseWriter, r *http.Request, id pluginconfig.Identity, subject string) {
	if r.PathValue("name") != feishu.Name || h.feishu == nil {
		writeJSONError(w, 404, "此连接器不提供文件传输")
		return
	}
	token, err := h.feishuPAT(r, subject)
	if err != nil {
		feishuFailure(w, err)
		return
	}
	if r.Method == http.MethodPost {
		r.Body = http.MaxBytesReader(w, r.Body, feishu.ArtifactLimit+(64<<10))
		stop := context.AfterFunc(r.Context(), func() { _ = r.Body.Close() })
		defer stop()
		if err = r.ParseMultipartForm(64 << 10); err != nil {
			writeJSONError(w, 413, "文件请求无效或超过20MiB限额")
			return
		}
		defer r.MultipartForm.RemoveAll()
		if len(r.MultipartForm.File["file"]) != 1 || len(r.MultipartForm.Value["request_id"]) != 1 {
			writeJSONError(w, 422, "请明确提供一个文件与原请求编号")
			return
		}
		file, header, err := r.FormFile("file")
		if err != nil {
			writeJSONError(w, 422, "请选择需要上传的文件")
			return
		}
		defer file.Close()
		artifact, err := h.feishu.UploadArtifact(r.Context(), id, token, header.Filename, r.FormValue("request_id"), file, header.Size)
		if err != nil {
			feishuFailure(w, err)
			return
		}
		if artifactID, ok := artifact["artifact_id"].(string); ok {
			artifact["download_path"] = "/api/connectors/" + feishu.Name + "/files/" + url.PathEscape(artifactID)
		}
		writeUserJSON(w, 200, artifact)
		return
	}
	if r.Method != http.MethodGet {
		writeJSONError(w, 405, "文件操作无效")
		return
	}
	file, err := h.feishu.DownloadArtifact(r.Context(), id, token, r.PathValue("artifact_id"))
	if err != nil {
		feishuFailure(w, err)
		return
	}
	defer file.Body.Close()
	temporary, err := os.CreateTemp("", "ba-sw-artifact-*")
	if err != nil {
		writeJSONError(w, 503, "文件暂存不可用")
		return
	}
	defer func() { _ = temporary.Close(); _ = os.Remove(temporary.Name()) }()
	bounded := &boundedPluginReader{reader: file.Body, ctx: r.Context(), remaining: feishu.ArtifactLimit}
	verified := &artifactVerifyReader{reader: bounded, digest: sha256.New(), expected: file.SHA256, expectedSize: file.Size}
	if _, err = io.Copy(temporary, verified); err != nil {
		writeJSONError(w, 502, "文件传输或内容校验未完成，请重试")
		return
	}
	if _, err = temporary.Seek(0, io.SeekStart); err != nil {
		writeJSONError(w, 503, "文件暂存不可用")
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": file.Name}))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, file.Name, time.Time{}, temporary)
}
