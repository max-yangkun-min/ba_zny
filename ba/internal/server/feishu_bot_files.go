package server

import (
	"net/http"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
)

func (h *connectorHandler) feishuBotFiles(w http.ResponseWriter, r *http.Request, broker *managedconnectors.Broker, token, connection string) {
	if r.Method == http.MethodGet {
		file, err := broker.SuperWork.DownloadConnectionArtifact(r.Context(), connection, token, r.PathValue("artifact_id"), broker.DownloadLimit())
		if err != nil {
			managedFailure(w, err)
			return
		}
		serveManagedArtifact(w, r, file, broker.DownloadLimit())
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, broker.UploadLimit()+(64<<10))
	if err := r.ParseMultipartForm(64 << 10); err != nil {
		writeJSONError(w, 413, "文件请求无效或超过上传限额")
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
	artifact, err := broker.SuperWork.UploadConnectionArtifact(r.Context(), connection, token, header.Filename, r.FormValue("request_id"), file, header.Size, broker.UploadLimit(), true)
	if err != nil {
		managedFailure(w, err)
		return
	}
	artifact["download_path"] = feishuBotsPath + "/" + connection + "/files/" + url.PathEscape(artifact["artifact_id"].(string))
	writeUserJSON(w, 200, artifact)
}
