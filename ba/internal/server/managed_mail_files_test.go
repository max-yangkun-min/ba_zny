package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"
	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestManagedMailFilesReadAndWriteExactLimits(t *testing.T) {
	f := managedFiles(t)
	ctx := context.Background()
	name := "connector.builtin.qq-mail"
	scope := map[string]any{"connection_id": "mail-alice"}
	payload := bytes.Repeat([]byte("m"), 25<<20)
	digest := sha256.Sum256(payload)
	metadata := map[string]any{"artifact_id": serverArtifactID, "size": len(payload), "sha256": hex.EncodeToString(digest[:]), "reference_scope": scope}
	var uploads, downloads atomic.Int32
	var advertised atomic.Int64
	advertised.Store(int64(len(payload)))
	remote := mcp.NewServer(&mcp.Implementation{Name: "mail-files", Version: "1"}, nil)
	for _, tool := range []string{"attachment_upload", "attachment_download"} {
		properties := map[string]any{"connection_id": map[string]any{"type": "string"}, "reference_scope": map[string]any{"type": "object"}}
		required := []string{"connection_id", "reference_scope"}
		if tool == "attachment_upload" {
			properties["artifact_id"] = map[string]any{"type": "string"}
			properties["request_id"] = map[string]any{"type": "string"}
			required = append(required, "artifact_id", "request_id")
		} else {
			properties["id"] = map[string]any{"type": "string"}
			properties["attachment"] = map[string]any{"type": "integer"}
			required = append(required, "id", "attachment")
		}
		remote.AddTool(&mcp.Tool{Name: tool, InputSchema: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}}, func(_ context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			var args map[string]any
			_ = json.Unmarshal(req.Params.Arguments, &args)
			if args["connection_id"] != "mail-alice" {
				t.Error("固定连接未注入")
			}
			return &mcp.CallToolResult{StructuredContent: map[string]any{"ok": true, "data": metadata}}, nil
		})
	}
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return remote }, &mcp.StreamableHTTPOptions{JSONResponse: true})
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer sk-blade-v3-private" {
			t.Error("未使用用户 PAT")
		}
		if r.URL.Path == "/mcp/mail" {
			handler.ServeHTTP(w, r)
			return
		}
		if r.URL.Path != "/v1/connections/mail-alice/files" && r.URL.Path != "/v1/connections/mail-alice/files/"+serverArtifactID {
			t.Error("文件访问错误连接", r.URL.Path)
		}
		if r.Method == "POST" {
			uploads.Add(1)
			if err := r.ParseMultipartForm(1024); err != nil {
				t.Error(err)
				return
			}
			defer r.MultipartForm.RemoveAll()
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			defer file.Close()
			n, err := io.Copy(io.Discard, file)
			if err != nil || n != 15<<20 {
				t.Error("上传字节错误", n, err)
			}
			_ = json.NewEncoder(w).Encode(metadata)
			return
		}
		downloads.Add(1)
		w.Header().Set("X-Artifact-SHA256", hex.EncodeToString(digest[:]))
		w.Header().Set("Content-Length", strconv.FormatInt(advertised.Load(), 10))
		if advertised.Load() == int64(len(payload)) {
			_, _ = w.Write(payload)
		} else {
			w.WriteHeader(200)
		}
	}))
	defer func() { f.dispatcher.Close(); sw.Close() }()
	b := &managedconnectors.Broker{ConnectorName: name, Store: f.config, SuperWork: managedconnectors.NewSuperWorkClient(sw.URL)}
	f.files.ManagedBrokers[name] = b
	f.store.ManagedConnectors[name] = sessionmcp.ManagedConnector{Admission: managedConnectorAdmission(b), CheckTool: b.CheckTool}
	_, _, pkg, err := f.store.PackageFor(ctx, "alice", "org", name)
	if err != nil {
		t.Fatal(err)
	}
	id := pluginconfig.Identity{OrgID: "org", UserID: "alice"}
	c, err := f.config.BeginConnection(ctx, id, name, pkg.AuthorizationDigest, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err = f.config.SaveConnection(ctx, id, name, c, map[string]any{"connection_id": "mail-alice", "pat": "sk-blade-v3-private", "enabled": true}, "邮箱", true); err != nil {
		t.Fatal(err)
	}
	identity := sessionmcp.Identity{UserID: "alice", SessionID: "alice-one"}
	source := "plugin:" + name + "/mail"
	if err = os.WriteFile(filepath.Join(f.root, "alice-one", "attachment.txt"), payload[:15<<20], 0600); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"request_id": "upload", "reference_scope": scope}
	uploadCtx := sessionmcp.WithFileRequest(ctx, sessionmcp.FileRequest{Read: []string{"attachment.txt"}})
	result, err := f.dispatcher.AdmitAndDispatch(uploadCtx, identity, source, "attachment_upload", args, sessionmcp.AgentPurpose)
	if err != nil || result.IsError || uploads.Load() != 1 {
		t.Fatal("15 MiB 应上传成功", result, err, uploads.Load())
	}
	if err = os.WriteFile(filepath.Join(f.root, "alice-one", "attachment.txt"), payload[:15<<20+1], 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = f.dispatcher.AdmitAndDispatch(uploadCtx, identity, source, "attachment_upload", args, sessionmcp.AgentPurpose); err == nil || uploads.Load() != 1 {
		t.Fatal("超限文件不应上传", err, uploads.Load())
	}
	downloadCtx := sessionmcp.WithFileRequest(ctx, sessionmcp.FileRequest{Write: "邮件.eml"})
	result, err = f.dispatcher.AdmitAndDispatch(downloadCtx, identity, source, "attachment_download", map[string]any{"id": "signed-mail", "attachment": 0, "reference_scope": scope}, sessionmcp.AgentPurpose)
	if err != nil || result.IsError {
		t.Fatal("25 MiB 应下载成功", result, err)
	}
	artifact := result.Meta[sessionmcp.Namespace+"file_result"].(map[string]any)["artifact"].(map[string]any)
	data, err := os.ReadFile(filepath.Join(f.root, "alice-one", artifact["file_path"].(string)))
	if err != nil || !bytes.Equal(data, payload) {
		t.Fatal("工作区下载字节错误", len(data), err)
	}
	advertised.Add(1)
	if file, err := b.DownloadArtifact(ctx, id, "", serverArtifactID); err == nil {
		file.Body.Close()
		t.Fatal("25 MiB+1 未拒绝")
	}
	if downloads.Load() != 2 {
		t.Fatal("下载次数错误", downloads.Load())
	}
}
