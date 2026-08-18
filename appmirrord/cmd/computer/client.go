// client.go：computer CLI ↔ appmirrord 的内部通信（懒启动 + 状态查询两个请求），
// 不是对外文档化的接口，只有这个 CLI 二进制知道怎么问 appmirrord 要状态。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

var appmirrordBase = envOr("BLADE_APPMIRRORD", "http://127.0.0.1:9224")

var httpClient = &http.Client{Timeout: 15 * time.Second}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

type launchRequest struct {
	Exec   string   `json:"exec"`
	Args   []string `json:"args"`
	Width  int      `json:"width"`
	Height int      `json:"height"`
}

type launchResponse struct {
	Display string `json:"display"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

type statusResponse struct {
	Running bool     `json:"running"`
	Exec    string   `json:"exec,omitempty"`
	Args    []string `json:"args,omitempty"`
	Display string   `json:"display,omitempty"`
	Width   int      `json:"width,omitempty"`
	Height  int      `json:"height,omitempty"`
}

type apiEnvelope struct {
	Data  json.RawMessage `json:"data"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func decodeEnvelope(body io.Reader, out any) error {
	b, err := io.ReadAll(body)
	if err != nil {
		return fmt.Errorf("读取 appmirrord 响应失败: %w", err)
	}
	var env apiEnvelope
	if err := json.Unmarshal(b, &env); err != nil {
		return fmt.Errorf("解析 appmirrord 响应失败: %w", err)
	}
	if env.Error != nil {
		return fmt.Errorf("%s", env.Error.Message)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(env.Data, out)
}

func callLaunch(req launchRequest) (*launchResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Post(appmirrordBase+"/internal/launch", "application/json", bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("连接 appmirrord 失败: %w（appmirrord 是否已随沙盒启动？）", err)
	}
	defer resp.Body.Close()
	var out launchResponse
	if err := decodeEnvelope(resp.Body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func callStatus() (*statusResponse, error) {
	resp, err := httpClient.Get(appmirrordBase + "/internal/status")
	if err != nil {
		return nil, fmt.Errorf("连接 appmirrord 失败: %w（appmirrord 是否已随沙盒启动？）", err)
	}
	defer resp.Body.Close()
	var out statusResponse
	if err := decodeEnvelope(resp.Body, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
