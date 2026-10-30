package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"
	"path"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type artifactReference struct {
	ConnectionID string `json:"connection_id"`
	AppID        string `json:"app_id"`
}

func parseArtifactReference(value any) (artifactReference, error) {
	var scope artifactReference
	raw, err := json.Marshal(value)
	if err != nil || json.Unmarshal(raw, &scope) != nil || scope.ConnectionID == "" {
		return scope, errors.New("文件操作需要原始reference_scope，不能给旧标识补当前来源")
	}
	return scope, nil
}

func (s *pluginFileService) CheckArtifactRequest(_ context.Context, _ sessionmcp.Identity, admitted sessionmcp.Admission, args map[string]any, request sessionmcp.FileRequest) error {
	if s.ManagedBrokers[admitted.Plugin] == nil || s.ManagedIdentity == nil {
		return errors.New("托管文件传输暂不可用")
	}
	scope, err := parseArtifactReference(args["reference_scope"])
	if err != nil {
		return err
	}
	binding := admitted.PublicBinding
	if binding == nil || (s.ManagedBrokers[admitted.Plugin].RequireApp() && binding.AppID == "") {
		return errors.New("当前应用身份未知，请刷新连接状态后再传输文件")
	}
	if scope.ConnectionID != binding.ConnectionID || scope.AppID != binding.AppID {
		return errors.New("文件操作引用不属于当前连接或应用，请重新查询原始来源")
	}
	if len(request.Read) > 0 {
		if len(request.Read) != 1 {
			return errors.New("每次文件上传请明确选择一个会话文件")
		}
		if _, exists := args["artifact_id"]; exists {
			return errors.New("artifact_id不能与files.read同时提供")
		}
		if value, ok := args["request_id"].(string); !ok || value == "" {
			return errors.New("上传文件需要原request_id")
		}
	}
	return nil
}

type managedArtifactCall struct {
	*pluginFileCall
	request sessionmcp.FileRequest
	broker  *managedconnectors.Broker
}

func (c *managedArtifactCall) Prepare(tool *mcp.Tool, args map[string]any) (map[string]any, error) {
	if len(c.request.Read) == 0 {
		return args, nil
	}
	if len(c.request.Read) != 1 {
		return nil, errors.New("每次托管文件上传请明确选择一个会话文件")
	}
	if _, exists := args["artifact_id"]; exists {
		return nil, errors.New("请在既有artifact_id和files.read之间选择一种来源，不能覆盖文件归属")
	}
	raw, _ := json.Marshal(tool.InputSchema)
	var schema struct {
		Properties map[string]any `json:"properties"`
	}
	if json.Unmarshal(raw, &schema) != nil || schema.Properties["artifact_id"] == nil {
		return nil, errors.New("此工具不接受文件上传")
	}
	requestID, _ := args["request_id"].(string)
	if requestID == "" {
		return nil, errors.New("文件上传需要原操作的request_id，重试请复用原值")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.ctx.Err() != nil {
		return nil, errors.New("文件授权已失效")
	}
	id, err := c.service.ManagedIdentity(c.ctx, c.id.UserID)
	if err != nil {
		return nil, err
	}
	file, info, err := c.resolver.OpenRegularStrict(c.ctx, c.id.UserID, c.id.SessionID, c.request.Read[0])
	if err != nil {
		return nil, err
	}
	defer file.Close()
	artifact, err := c.broker.UploadArtifact(c.ctx, id, "", path.Base(c.request.Read[0]), requestID, file, info.Size())
	if err != nil {
		return nil, err
	}
	expected, err := parseArtifactReference(args["reference_scope"])
	if err != nil {
		return nil, err
	}
	actual, err := parseArtifactReference(artifact["reference_scope"])
	if err != nil || actual != expected {
		return nil, errors.New("暂存文件的应用来源已变化，请刷新连接并重新确认目标")
	}
	output := make(map[string]any, len(args)+1)
	for k, v := range args {
		output[k] = v
	}
	output["artifact_id"] = artifact["artifact_id"]
	return output, nil
}

func (c *managedArtifactCall) Complete(result *mcp.CallToolResult) error {
	if c.request.Write == "" {
		return nil
	}
	raw, err := json.Marshal(result.StructuredContent)
	if err != nil {
		return err
	}
	if result.StructuredContent == nil {
		for _, content := range result.Content {
			if text, ok := content.(*mcp.TextContent); ok {
				raw = []byte(text.Text)
				break
			}
		}
	}
	var envelope struct {
		OK   bool `json:"ok"`
		Data struct {
			ArtifactID string `json:"artifact_id"`
			SHA256     string `json:"sha256"`
			Size       *int64 `json:"size"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &envelope) != nil || !envelope.OK || envelope.Data.ArtifactID == "" || len(envelope.Data.SHA256) != 64 || envelope.Data.Size == nil || *envelope.Data.Size < 0 || *envelope.Data.Size > c.broker.DownloadLimit() {
		return errors.New("工具未返回可验证的文件产物")
	}
	expected, err := hex.DecodeString(envelope.Data.SHA256)
	if err != nil {
		return errors.New("文件校验信息无效")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.ctx.Err() != nil {
		return errors.New("文件授权已失效")
	}
	id, err := c.service.ManagedIdentity(c.ctx, c.id.UserID)
	if err != nil {
		return err
	}
	file, err := c.broker.DownloadArtifact(c.ctx, id, "", envelope.Data.ArtifactID)
	if err != nil {
		return err
	}
	defer file.Body.Close()
	if file.SHA256 != hex.EncodeToString(expected) {
		return errors.New("文件哈希与产物记录不一致")
	}
	if file.Size >= 0 && file.Size != *envelope.Data.Size {
		return errors.New("文件大小与产物记录不一致")
	}
	bounded := &boundedPluginReader{reader: file.Body, ctx: c.ctx, remaining: c.broker.DownloadLimit()}
	verified := &artifactVerifyReader{reader: bounded, digest: sha256.New(), expected: hex.EncodeToString(expected), expectedSize: *envelope.Data.Size}
	// 先完整校验再发布，复用工作区上传的换名与排他创建，重试不重复读取网络流。
	spool, err := os.CreateTemp("", "ba-managed-download-*")
	if err != nil {
		return err
	}
	defer os.Remove(spool.Name())
	defer spool.Close()
	if _, err = io.Copy(spool, verified); err != nil {
		return err
	}
	selected, _, err := createUniqueWorkspaceFile(c.ctx, c.resolver, c.id.UserID, c.id.SessionID, c.output, spool)
	if err != nil {
		return err
	}
	c.output = selected

	c.artifact = map[string]any{"file_path": c.output, "title": path.Base(c.output), "content_type": workspace.ContentType(c.output), "size": bounded.size, "content": ""}
	// The managed service never sees the workspace path, so its own reply
	// cannot tell the agent where BA saved the file.
	result.Content = append(result.Content, &mcp.TextContent{Text: "\n文件已保存到当前会话：" + c.output})
	return nil
}

type artifactVerifyReader struct {
	reader             io.Reader
	digest             hash.Hash
	expected           string
	expectedSize, size int64
}

func (r *artifactVerifyReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if n > 0 {
		_, _ = r.digest.Write(p[:n])
		r.size += int64(n)
	}
	if err == io.EOF && (r.size != r.expectedSize || hex.EncodeToString(r.digest.Sum(nil)) != r.expected) {
		return n, errors.New("文件内容校验失败，未保存输出")
	}
	return n, err
}
