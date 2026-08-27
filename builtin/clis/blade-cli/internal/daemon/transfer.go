package daemon

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// 大文件不走控制连接：那条 WebSocket 是共享的，一条大消息会把心跳一起堵住，
// 而在线判定就挂在心跳上。这里另开独立的 HTTP 连接搬数据，凭据是控制连接下发的
// 一次性票据。
//
// 两个 RPC 都只做"收到了"的应答，真正的搬运在后台跑，终态回报给服务端——
// 同步等完会让服务端挂起一个超长的 RPC future，而且客户端全程看不到进度。

const (
	transferMaxAttempts = 5
	transferRetryBase   = 500 * time.Millisecond
	transferHTTPTimeout = 5 * time.Minute
)

type transferParams struct {
	TransferID string `json:"transfer_id"`
	Token      string `json:"token"`
	Path       string `json:"path"`
	// Endpoint 是服务端下发的路径（不含域名）。服务端在反向代理后面拿到的是内网
	// 地址，下发完整 URL 我们会连不上；用自己实际连通的 backend 拼才可靠。
	Endpoint  string `json:"endpoint"`
	Size      int64  `json:"size"`
	ChunkSize int64  `json:"chunk_size"`

	// baseURL 由 RPC 分发时填入，不来自线上数据。
	baseURL string `json:"-"`
}

// url 拼出这次传输的端点基址。
func (p transferParams) url() string {
	return strings.TrimRight(p.baseURL, "/") + p.Endpoint
}

func (p transferParams) chunkSize() int64 {
	if p.ChunkSize <= 0 {
		return 8 * 1024 * 1024
	}
	return p.ChunkSize
}

func transferClient() *http.Client {
	return &http.Client{Timeout: transferHTTPTimeout}
}

// startTransferPush 把本地文件分块推到服务端（会话侧的 pull 方向）。
func (s *Server) startTransferPush(params transferParams) error {
	path, err := s.resolveTransferPath(params.Path)
	if err != nil {
		return err
	}
	if _, statErr := os.Stat(path); statErr != nil {
		return statErr
	}
	go func() {
		if err := s.runTransferPush(params, path); err != nil {
			reportTransferFailed(params, err)
		}
	}()
	return nil
}

func (s *Server) runTransferPush(params transferParams, path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	client := transferClient()
	// 空文件一个块都不会发，服务端永远停在 uploading，CLI 轮询到六小时超时。
	// 显式发一个零长度的块，让它走到 ready。
	if info, err := file.Stat(); err == nil && info.Size() == 0 {
		_, sendErr := s.sendChunkWithRetry(client, params, 0, nil)
		return sendErr
	}

	buf := make([]byte, params.chunkSize())
	var offset int64
	for {
		n, readErr := file.ReadAt(buf, offset)
		if n > 0 {
			// 每块独立重试。服务端按 offset 顺序收，重复提交会被拒，
			// 所以重试前先问它收到哪儿了，从那里接着传。
			committed, sendErr := s.sendChunkWithRetry(client, params, offset, buf[:n])
			if sendErr != nil {
				return sendErr
			}
			offset = committed
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil && n == 0 {
			return readErr
		}
	}
}

// sendChunkWithRetry 返回服务端确认的已提交位置，它是权威的续传点。
func (s *Server) sendChunkWithRetry(
	client *http.Client, params transferParams, offset int64, chunk []byte,
) (int64, error) {
	var lastErr error
	for attempt := 0; attempt < transferMaxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
			// 重试之前对齐续传点：上一次可能已经写进去了，只是应答没回来。
			if committed, err := fetchTransferOffset(client, params); err == nil {
				if committed >= offset+int64(len(chunk)) {
					return committed, nil
				}
				if committed != offset {
					return committed, fmt.Errorf(
						"续传点漂移：服务端在 %d，本地在 %d", committed, offset)
				}
			}
		}
		endpoint := fmt.Sprintf("%s/chunk?token=%s&offset=%d",
			params.url(), url.QueryEscape(params.Token), offset)
		req, err := http.NewRequest(http.MethodPut, endpoint, bytes.NewReader(chunk))
		if err != nil {
			return offset, err
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode/100 == 2 {
			return offset + int64(len(chunk)), nil
		}
		lastErr = fmt.Errorf("上传分块失败：%s %s", resp.Status, string(body))
		// 4xx 是业务性拒绝（票据无效、位置对不上），重试没有意义。
		if resp.StatusCode/100 == 4 && resp.StatusCode != http.StatusRequestTimeout {
			return offset, lastErr
		}
	}
	return offset, lastErr
}

// startTransferPull 从服务端分块取下来写到本地（会话侧的 push 方向）。
func (s *Server) startTransferPull(params transferParams) error {
	path, err := s.resolveTransferPath(params.Path)
	if err != nil {
		return err
	}
	go func() {
		if err := s.runTransferPull(params, path); err != nil {
			reportTransferFailed(params, err)
			return
		}
		reportTransferComplete(params)
	}()
	return nil
}

func (s *Server) runTransferPull(params transferParams, path string) error {
	// 建目录放在真正创建文件的地方，别让这个函数依赖调用方先铺好路。
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	// 先写临时文件再改名：中途失败不会在目标位置留下半个文件。
	// 名字里带 transfer id：两个 push 打到同一个远程路径时，共用同名临时文件会
	// 互相覆盖，而且一个 rename 之后另一个还在写已经改名的 inode——传输报成功，
	// 内容却是坏的。
	temp := fmt.Sprintf("%s.%s.blade-partial", path, params.TransferID)
	file, err := os.Create(temp)
	if err != nil {
		return err
	}
	defer func() {
		file.Close()
		os.Remove(temp)
	}()

	client := transferClient()
	var offset int64
	for offset < params.Size {
		chunk, err := fetchChunkWithRetry(client, params, offset)
		if err != nil {
			return err
		}
		if len(chunk) == 0 {
			return fmt.Errorf("服务端在 %d 处返回空内容，文件不完整", offset)
		}
		if _, err := file.Write(chunk); err != nil {
			return err
		}
		offset += int64(len(chunk))
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(temp, path); err != nil {
		return err
	}
	return nil
}

func fetchChunkWithRetry(
	client *http.Client, params transferParams, offset int64,
) ([]byte, error) {
	var lastErr error
	for attempt := 0; attempt < transferMaxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
		}
		endpoint := fmt.Sprintf("%s/content?token=%s&offset=%d&length=%d",
			params.url(), url.QueryEscape(params.Token), offset, params.chunkSize())
		resp, err := client.Get(endpoint)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode/100 == 2 && readErr == nil {
			return body, nil
		}
		lastErr = fmt.Errorf("下载分块失败：%s", resp.Status)
		if resp.StatusCode/100 == 4 && resp.StatusCode != http.StatusRequestTimeout {
			return nil, lastErr
		}
	}
	return nil, lastErr
}

// fetchTransferOffset 问服务端已经收到哪儿了。这是续传的权威依据。
func fetchTransferOffset(client *http.Client, params transferParams) (int64, error) {
	endpoint := fmt.Sprintf("%s/state?token=%s", params.url(), url.QueryEscape(params.Token))
	resp, err := client.Get(endpoint)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return 0, fmt.Errorf("查询续传点失败：%s", resp.Status)
	}
	var state struct {
		Received int64 `json:"received"`
	}
	if err := decodeJSON(resp.Body, &state); err != nil {
		return 0, err
	}
	return state.Received, nil
}

func reportTransferFailed(params transferParams, cause error) {
	endpoint := fmt.Sprintf("%s/failed?token=%s&reason=%s",
		params.url(), url.QueryEscape(params.Token), url.QueryEscape(cause.Error()))
	postTransferSignal(endpoint)
}

func reportTransferComplete(params transferParams) {
	endpoint := fmt.Sprintf("%s/complete?token=%s", params.url(), url.QueryEscape(params.Token))
	postTransferSignal(endpoint)
}

// postTransferSignal 尽力回报终态。报不上去也只能算了——服务端有闲置回收兜底，
// 但客户端会一直轮询到超时，所以这里值得多试两次。
func postTransferSignal(endpoint string) {
	client := &http.Client{Timeout: 30 * time.Second}
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
		}
		resp, err := client.Post(endpoint, "application/json", nil)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode/100 == 2 {
				return
			}
		}
	}
}

// resolveTransferPath 与文件类 RPC 用同一套解析：智能体发起的操作按 daemon 进程
// 权限来，不额外设围栏。
func (s *Server) resolveTransferPath(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("path is required")
	}
	return s.resolveAgentPath(raw), nil
}

func decodeJSON(reader io.Reader, out any) error {
	return json.NewDecoder(io.LimitReader(reader, 1<<20)).Decode(out)
}
