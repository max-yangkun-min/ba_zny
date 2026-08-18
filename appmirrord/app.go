// app.go：被镜像的目标应用进程管理 + /internal/launch、/internal/status 两个
// 只服务 computer CLI 的内部接口（不对外发布，见 main.go 头注释）。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// 用户实际上不会自己传 --width/--height（这两个参数只有 agent 会用，而 agent
	// 默认不会主动指定分辨率），所以这个默认值就是绝大多数会话实际用到的分辨率，
	// 不是"给不指定的人兜底"的次要值——直接给到常见桌面分辨率而不是刻意保守。
	defaultWidth  = 1920
	defaultHeight = 1080
)

// launchGrace 是"拉起后等多久判断有没有立刻退出"的宽限期，太短会把仍在初始化
// 的正常进程误判为失败，太长会让一次失败的 launch 请求久久不返回。定义成 var
// 而不是 const 是为了单测能调小，不必真等 2s（见 app_test.go）。
var launchGrace = 2 * time.Second

type target struct {
	exec   string
	args   []string
	cmd    *exec.Cmd
	pid    int
	width  int
	height int
}

var (
	targetMu sync.Mutex
	current  *target
	// launching：占位标记，挡住"当前没有目标在跑，两个 /internal/launch 并发到达"
	// 这个真实存在的竞态——见 launchTarget 里的用法注释。
	launching bool
)

type apiError struct {
	Message string `json:"message"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, format string, a ...any) {
	writeJSON(w, status, map[string]any{"error": apiError{Message: fmt.Sprintf(format, a...)}})
}

// validateExec 校验 exec 落在允许挂载的应用目录内（防止 agent 传入任意宿主机路径
// 执行任意二进制），返回解析后的绝对路径。见 design.md 第 10 节安全考虑。
func validateExec(execPath string) (string, error) {
	if execPath == "" {
		return "", fmt.Errorf("exec 不能为空")
	}
	abs, err := filepath.Abs(execPath)
	if err != nil {
		return "", fmt.Errorf("解析 exec 路径失败: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", fmt.Errorf("exec 路径不存在或不可访问: %s", execPath)
	}
	rootResolved, err := filepath.EvalSymlinks(appRoot)
	if err != nil {
		rootResolved = appRoot // appRoot 本身不存在时按原样比较，仍能给出清晰拒绝原因
	}
	rel, err := filepath.Rel(rootResolved, resolved)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("exec 必须落在允许挂载的应用目录内(%s): %s", appRoot, execPath)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("exec 路径不存在: %s", execPath)
	}
	if info.IsDir() {
		return "", fmt.Errorf("exec 必须是文件，不能是目录: %s", execPath)
	}
	if info.Mode()&0o111 == 0 {
		return "", fmt.Errorf("exec 不可执行(检查文件权限): %s", execPath)
	}
	return resolved, nil
}

func argsEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// processAlive 探测目标进程是否仍存活（signal 0 不实际发送信号，只做存在性检查）。
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}

func targetRunning() bool {
	targetMu.Lock()
	defer targetMu.Unlock()
	return current != nil && processAlive(current.pid)
}

// launchTarget 懒启动虚拟显示器 + 幂等 spawn 目标进程。
//
// 幂等策略（见 requirements.md 需求 2 验收标准 3、tasks.md 任务 1）：同一
// exec/args 重复调用直接复用；不同 exec/args 但已有目标在运行时拒绝并提示先
// 处理旧目标——不静默杀掉用户可能还在用的进程。
func launchTarget(execPath string, args []string, width, height int) (t *target, err error) {
	resolved, err := validateExec(execPath)
	if err != nil {
		return nil, err
	}
	if width <= 0 {
		width = defaultWidth
	}
	if height <= 0 {
		height = defaultHeight
	}

	targetMu.Lock()
	if current != nil && processAlive(current.pid) {
		if current.exec == resolved && argsEqual(current.args, args) {
			existing := current
			targetMu.Unlock()
			touchBusy()
			return existing, nil
		}
		existingDesc := fmt.Sprintf("%s %v", current.exec, current.args)
		targetMu.Unlock()
		return nil, fmt.Errorf("已有其他目标在运行: %s，请先处理旧目标再启动新的", existingDesc)
	}
	if launching {
		// 真实复现过的竞态：当前没有目标在跑时，两个 /internal/launch 请求几乎
		// 同时到达——旧实现在这里直接清空 current 就放行，两个请求都会各自走完
		// ensureXvnc/cmd.Start/两秒宽限期这段慢路径，各自真的拉起一个进程，最后
		// 谁写 current 谁赢，另一个进程从此账不上（status 查不到、shutdown 杀不掉，
		// 变成真正的泄漏）。占住这个标记，挡住第二个请求在慢路径期间重复启动。
		targetMu.Unlock()
		return nil, fmt.Errorf("已有一个 launch 请求正在处理中，请稍后重试")
	}
	// 旧记录（若有）已确认不在运行，清空后继续走全新启动；launching 占位到
	// 下面 defer 或成功路径清掉为止。
	current = nil
	launching = true
	targetMu.Unlock()

	// 慢路径（ensureXvnc/cmd.Start/两秒宽限期）上任何一条错误返回都要清掉
	// launching，否则这个标记永久卡死，后续所有 launch 请求都会被"正在处理中"
	// 挡住。用 defer + 命名返回值统一收口，不用在每个 return 前手写一遍。
	defer func() {
		if err != nil {
			targetMu.Lock()
			launching = false
			targetMu.Unlock()
		}
	}()

	if err := ensureXvnc(width, height); err != nil {
		return nil, err
	}

	var stderr bytes.Buffer
	cmd := exec.Command(resolved, args...)
	cmd.Env = append(os.Environ(), "DISPLAY="+display)
	cmd.Stdout = nil
	cmd.Stderr = &stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("拉起目标应用失败(%s): %w", resolved, err)
	}

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	select {
	case err := <-done:
		msg := stderr.String()
		if len(msg) > 2000 {
			msg = msg[:2000] + "...(截断)"
		}
		return nil, fmt.Errorf("目标应用启动后随即退出: %w\nstderr: %s", err, msg)
	case <-time.After(launchGrace):
		// 宽限期内没退出，视为启动成功；后续真正退出由下面的 goroutine 收尾清理状态。
	}

	t = &target{exec: resolved, args: args, cmd: cmd, pid: cmd.Process.Pid, width: width, height: height}
	targetMu.Lock()
	current = t
	launching = false
	targetMu.Unlock()
	touchBusy()

	go fitWindow(xdotoolBin, t.pid, width, height)
	go func() {
		<-done // 进程真正退出后回收；不影响上面已经返回给调用方的成功结果
		targetMu.Lock()
		stillCurrent := current == t
		if stillCurrent {
			current = nil
		}
		targetMu.Unlock()
		if stillCurrent {
			// 真实复现过的资源泄漏：目标应用自己退出（不是通过 shutdownTarget
			// 主动杀）时，早期实现只清了 current，Xvnc/websockify 留着继续跑——
			// idleReaper 一看 targetRunning()==false 就整轮直接跳过，永远不会去
			// 收这两个孤儿进程，已经打开的镜像面板会一直连着一块空桌面，直到
			// 整个沙盒容器被销毁。只在这次退出的目标确实还是 current（没有被
			// 新一次 launch 顶替）时才顺手清理，避免误杀一个刚顶上来、正共用
			// 这块显示器的新目标。
			shutdownWebsockify()
			shutdownXvnc()
		}
	}()

	return t, nil
}

func shutdownTarget() {
	targetMu.Lock()
	t := current
	current = nil
	targetMu.Unlock()
	if t != nil && t.cmd != nil && t.cmd.Process != nil {
		if pgid, err := syscall.Getpgid(t.pid); err == nil {
			_ = syscall.Kill(-pgid, syscall.SIGKILL)
		} else {
			_ = t.cmd.Process.Kill()
		}
	}
	shutdownWebsockify()
	shutdownXvnc()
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

func handleLaunch(w http.ResponseWriter, r *http.Request) {
	var req launchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "解析请求体失败: %v", err)
		return
	}
	t, err := launchTarget(req.Exec, req.Args, req.Width, req.Height)
	if err != nil {
		writeError(w, http.StatusConflict, "%s", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": launchResponse{Display: display, Width: t.width, Height: t.height}})
}

type statusResponse struct {
	Running bool     `json:"running"`
	Exec    string   `json:"exec,omitempty"`
	Args    []string `json:"args,omitempty"`
	Display string   `json:"display,omitempty"`
	Width   int      `json:"width,omitempty"`
	Height  int      `json:"height,omitempty"`
}

func handleStatus(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	targetMu.Lock()
	defer targetMu.Unlock()
	if current == nil || !processAlive(current.pid) {
		writeJSON(w, http.StatusOK, map[string]any{"data": statusResponse{Running: false}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": statusResponse{
		Running: true, Exec: current.exec, Args: current.args,
		Display: display, Width: current.width, Height: current.height,
	}})
}
