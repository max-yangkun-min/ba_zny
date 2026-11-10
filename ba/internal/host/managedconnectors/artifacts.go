package managedconnectors

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"path"
	"strings"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

const ArtifactLimit = int64(20 << 20)

func (b *Broker) artifactBinding(ctx context.Context, id pluginconfig.Identity, presented string) (string, string, error) {
	_, s, err := b.Read(ctx, id)
	if err != nil {
		return "", "", err
	}
	if s.ConnectionID == "" {
		return "", "", ErrRequired
	}
	token, err := Credential(s.PAT, presented)
	return s.ConnectionID, token, err
}

func artifactName(name string) string {
	name = path.Base(strings.ReplaceAll(name, "\\", "/"))
	if name == "." || name == "/" || name == "" || len(name) > 255 || strings.ContainsFunc(name, unicode.IsControl) {
		return ""
	}
	return name
}

func artifactID(id string) bool {
	if len(id) != 41 || !strings.HasPrefix(id, "artifact-") {
		return false
	}
	for _, r := range id[9:] {
		if !(r >= 'a' && r <= 'f' || r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}

func (s *SuperWorkClient) artifactRequest(ctx context.Context, method, route, token, contentType string, body io.Reader, size int64) (*http.Response, error) {
	endpoint, err := s.endpoint()
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint+route, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if size >= 0 {
		req.ContentLength = size
	}
	response, err := s.HTTP.Do(req)
	if err != nil {
		return nil, errors.New("SW 文件传输未完成，请核对结果后重试")
	}
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return response, nil
	}
	defer response.Body.Close()
	var detail map[string]any
	raw, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	_ = json.Unmarshal(raw, &detail)
	return nil, &RemoteError{Status: response.StatusCode, Message: "文件不存在、超出限额或不属于当前连接，请核对后重试", TraceID: safeIdentifier(detail["trace_id"]), Code: safeIdentifier(detail["code"])}
}

// UploadArtifact stages bytes under the user's fixed SW connection. The caller
// supplies an explicit stream, never a host path or a remote URL.
func (b *Broker) UploadArtifact(ctx context.Context, id pluginconfig.Identity, presented, name, requestID string, file io.Reader, size int64) (map[string]any, error) {
	connection, token, err := b.artifactBinding(ctx, id, presented)
	if err != nil {
		return nil, err
	}
	return b.SuperWork.UploadConnectionArtifact(ctx, connection, token, name, requestID, file, size, b.UploadLimit(), b.RequireApp())
}

func (s *SuperWorkClient) UploadConnectionArtifact(ctx context.Context, connection, token, name, requestID string, file io.Reader, size, limit int64, requireApp bool) (map[string]any, error) {
	name = artifactName(name)
	if name == "" || requestID == "" || len(requestID) > 100 || strings.ContainsFunc(requestID, unicode.IsControl) || size < 0 || size > limit {
		return nil, errors.New("文件名、请求编号无效或文件超过上传限额")
	}
	var envelope bytes.Buffer
	writer := multipart.NewWriter(&envelope)
	if err := writer.WriteField("request_id", requestID); err != nil {
		return nil, err
	}
	if _, err := writer.CreateFormFile("file", name); err != nil {
		return nil, err
	}
	prefix := bytes.Clone(envelope.Bytes())
	if err := writer.Close(); err != nil {
		return nil, err
	}
	suffix := bytes.Clone(envelope.Bytes()[len(prefix):])
	body := io.MultiReader(bytes.NewReader(prefix), io.LimitReader(file, size), bytes.NewReader(suffix))
	response, err := s.artifactRequest(ctx, http.MethodPost, "/v1/connections/"+url.PathEscape(connection)+"/files", token, writer.FormDataContentType(), body, int64(len(prefix)+len(suffix))+size)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 1<<20+1))
	if err != nil || len(raw) > 1<<20 {
		return nil, errors.New("SW 文件响应读取失败")
	}
	var artifact map[string]any
	if json.Unmarshal(raw, &artifact) != nil || !artifactID(textValue(artifact["artifact_id"])) {
		return nil, errors.New("SW 未返回有效的文件标识")
	}
	scope, _ := artifact["reference_scope"].(map[string]any)
	if scope["connection_id"] != connection || (requireApp && textValue(scope["app_id"]) == "") || (!requireApp && scope["app_id"] != nil) {
		return nil, errors.New("SW文件来源与当前连接不一致")
	}
	public := map[string]any{}
	for _, key := range []string{"artifact_id", "name", "size", "sha256", "content_type", "expires_at"} {
		if value, ok := artifact[key]; ok {
			public[key] = value
		}
	}
	public["reference_scope"] = map[string]any{"connection_id": connection}
	if requireApp {
		public["reference_scope"].(map[string]any)["app_id"] = scope["app_id"]
	}
	public["download_path"] = "/v1/connections/" + url.PathEscape(connection) + "/files/" + url.PathEscape(textValue(artifact["artifact_id"]))
	return public, nil
}

func textValue(value any) string { v, _ := value.(string); return v }

type ArtifactDownload struct {
	Body   io.ReadCloser
	Size   int64
	Name   string
	SHA256 string
}

// DownloadArtifact ignores external download_path values and always addresses
// the authenticated user's currently bound connection on the configured SW.
func (b *Broker) DownloadArtifact(ctx context.Context, id pluginconfig.Identity, presented, artifact string) (*ArtifactDownload, error) {
	connection, token, err := b.artifactBinding(ctx, id, presented)
	if err != nil {
		return nil, err
	}
	return b.SuperWork.DownloadConnectionArtifact(ctx, connection, token, artifact, b.DownloadLimit())
}

func (s *SuperWorkClient) DownloadConnectionArtifact(ctx context.Context, connection, token, artifact string, limit int64) (*ArtifactDownload, error) {
	if !artifactID(artifact) {
		return nil, errors.New("文件标识无效")
	}
	response, err := s.artifactRequest(ctx, http.MethodGet, "/v1/connections/"+url.PathEscape(connection)+"/files/"+url.PathEscape(artifact), token, "", nil, 0)
	if err != nil {
		return nil, err
	}
	digest, hashErr := hex.DecodeString(response.Header.Get("X-Artifact-SHA256"))
	if hashErr != nil || len(digest) != 32 || response.ContentLength < 0 {
		response.Body.Close()
		return nil, errors.New("SW文件校验信息缺失或无效")
	}
	if response.ContentLength > limit {
		response.Body.Close()
		return nil, errors.New("文件超过下载限额")
	}
	_, parameters, _ := mime.ParseMediaType(response.Header.Get("Content-Disposition"))
	name := artifactName(parameters["filename"])
	if name == "" {
		name = "download"
	}
	return &ArtifactDownload{Body: response.Body, Size: response.ContentLength, Name: name, SHA256: hex.EncodeToString(digest)}, nil
}
