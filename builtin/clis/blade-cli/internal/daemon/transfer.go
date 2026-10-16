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

	baseURL string `json:"-"`
}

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
	if info, err := file.Stat(); err == nil && info.Size() == 0 {
		_, sendErr := s.sendChunkWithRetry(client, params, 0, nil)
		return sendErr
	}

	buf := make([]byte, params.chunkSize())
	var offset int64
	for {
		n, readErr := file.ReadAt(buf, offset)
		if n > 0 {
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

func (s *Server) sendChunkWithRetry(
	client *http.Client, params transferParams, offset int64, chunk []byte,
) (int64, error) {
	var lastErr error
	for attempt := 0; attempt < transferMaxAttempts; attempt++ {
		if attempt > 0 {
			time.Sleep(transferRetryBase * time.Duration(1<<uint(attempt-1)))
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
		if resp.StatusCode/100 == 4 && resp.StatusCode != http.StatusRequestTimeout {
			return offset, lastErr
		}
	}
	return offset, lastErr
}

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
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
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

func (s *Server) resolveTransferPath(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("path is required")
	}
	return s.resolveAgentPath(raw), nil
}

func decodeJSON(reader io.Reader, out any) error {
	return json.NewDecoder(io.LimitReader(reader, 1<<20)).Decode(out)
}
