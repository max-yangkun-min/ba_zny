// client.go：computer CLI ↔ appmirrord 的内部通信（懒启动 + 状态查询两个请求），
// 不是对外文档化的接口，只有这个 CLI 二进制知道怎么问 appmirrord 要状态。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"time"
)

var appmirrordBase = envOr("BLADE_APPMIRRORD", "http://127.0.0.1:9224")

// sessionToken 由宿主侧 compose_blade_cli_env（server/deps.py）按当前
// session_id 现算注入，appmirrord 用同一份派生算法独立算出应该匹配的值
// （见 appmirrord/auth.go 头注释）——多会话共享同一个持久容器时，loopback
// 网络命名空间是共享的，appmirrord 光凭"这条请求来自 loopback"分不出这次
// 请求到底是不是这个 session 自己发起的，必须带上这个值证明身份。没有
// BLADE_SESSION_ID（手动终端调试）时这个值本来就取不到，appmirrord 那边对
// 空 session 的请求也不会要求这个头，两边行为对得上。
var sessionTokenHeader = envOr("BLADE_APPMIRRORD_SESSION_TOKEN", "")

var httpClient = &http.Client{Timeout: 15 * time.Second}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

// currentCwd 供 launch.go/interact.go 构造 launchRequest.Cwd 时调用——最佳
// 努力，取不到（极少见，比如当前目录被并发删掉）就返回空字符串，appmirrord
// 侧把空字符串当"没带这个字段"处理，不阻断 launch 本身。
func currentCwd() string {
	wd, err := os.Getwd()
	if err != nil {
		return ""
	}
	return wd
}

type launchRequest struct {
	SessionID string   `json:"session_id"`
	Exec      string   `json:"exec"`
	Args      []string `json:"args"`
	Width     int      `json:"width"`
	Height    int      `json:"height"`
	// Cwd 是这次 launch 应该使用的工作目录，appmirrord 侧用它设置目标进程的
	// cmd.Dir，也把它算进"这是不是同一次 launch"的判据——appmirrord 是常驻
	// 进程，同一个持久沙盒容器会被多个 session 复用，不带上这个字段的话
	// 目标进程会默认继承 appmirrord 自己启动那一刻的 cwd（某个更早、不相关
	// session 的工作目录），用相对路径读写文件的目标程序会读写错工作区
	// （Codex review 指出）。launch.go 的 cmdLaunch 用 os.Getwd() 现取并存进
	// 缓存；interact.go 的 ensureAlive 用来做静默唤醒时必须复用缓存里那份，
	// 不能重新取一次当前 cwd——交互命令自己的 cwd 跟最初 launch 的 cwd
	// 完全可能不一样，带错了会被当成一次新的 launch 请求，把正在跑的目标
	// 收掉重启（同样是 Codex review 指出，见 cachedTarget.Cwd 头注释）。
	Cwd string `json:"cwd"`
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

// apiErrorInfo 是 appmirrord 结构化错误响应体的客户端镜像（见服务端
// app.go 的 apiError）。实现 error 接口，Code/Retryable 供上层（主要是
// interact.go 的 ensureAlive）判断"该不该自动重试"，不再依赖对 Message
// 文案做字符串匹配——谁改一下服务端措辞，判断逻辑就会静默失效。
type apiErrorInfo struct {
	Message   string `json:"message"`
	Code      string `json:"code"`
	Retryable bool   `json:"retryable"`
}

func (e *apiErrorInfo) Error() string { return e.Message }

type apiEnvelope struct {
	Data  json.RawMessage `json:"data"`
	Error *apiErrorInfo   `json:"error"`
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
		return env.Error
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
	u := appmirrordBase + "/internal/launch"
	if req.SessionID != "" {
		// requireAuth（appmirrord/auth.go）按 URL 查询参数里的 session 做
		// per-session token 校验，跟请求体里业务用的 session_id 是两件事——
		// 必须两处都带、且值一致（服务端会交叉校验），见 auth.go/app.go
		// 头注释。
		u += "?session=" + url.QueryEscape(req.SessionID)
	}
	httpReq, err := http.NewRequest(http.MethodPost, u, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if sessionTokenHeader != "" {
		httpReq.Header.Set("X-Appmirrord-Session-Token", sessionTokenHeader)
	}
	resp, err := httpClient.Do(httpReq)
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

func callStatus(sessionID string) (*statusResponse, error) {
	u := appmirrordBase + "/internal/status"
	if sessionID != "" {
		u += "?session=" + url.QueryEscape(sessionID)
	}
	httpReq, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	if sessionTokenHeader != "" {
		httpReq.Header.Set("X-Appmirrord-Session-Token", sessionTokenHeader)
	}
	resp, err := httpClient.Do(httpReq)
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
