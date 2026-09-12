// app.go：目标应用相关的纯函数（校验/进程探活/有界 stderr 捕获）+
// /internal/launch、/internal/status 两个只服务 computer CLI 的内部接口
// （不对外发布，见 main.go 头注释）。目标进程本身的生命周期编排现在归
// actor.go（launchWorker/applyLaunchResult 等），这里只留没有并发正确性
// 问题的纯逻辑。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// stderrCaptureLimit 是启动阶段 stderr 诊断信息保留的字节上限。目标应用一旦
// 扛过宽限期就判定为启动成功、可能要跑一整个会话那么久——os/exec 会把它写到
// stderr 的所有内容持续拷贝进这个 buffer，直到进程退出才停，如果不设上限，
// 一个长期运行、stderr 比较啰嗦的 GUI 应用会让这个 buffer 随会话时长无限增长，
// 把 appmirrord 自己的内存占用拖爆，触发沙盒容器的内存限制/OOM，把镜像的
// 应用和 appmirrord 自己一起带走。这段 stderr 只在宽限期内退出（判定为启动
// 失败）时才用来拼诊断信息，宽限期后完全不再读它，早丢晚丢没区别，干脆从
// 写入这一步就设上限。
const stderrCaptureLimit = 2000

// boundedWriter 只保留写入的前 limit 字节，之后的写入直接丢弃（但仍返回写入
// 成功，不能让调用方——这里是 os/exec 内部拷贝 stderr 管道的 goroutine——把
// "丢弃"误判成"写入失败"进而中断拷贝，那样会导致管道另一端（目标进程的
// stderr fd）写满阻塞，反过来卡住目标应用本身）。写入方是 os/exec 内部
// goroutine，读取方（String/Len）可能在目标进程还没退出时就被调用，两者
// 并发，必须加锁。
type boundedWriter struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (w *boundedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if remaining := w.limit - w.buf.Len(); remaining > 0 {
		if remaining > len(p) {
			remaining = len(p)
		}
		w.buf.Write(p[:remaining])
	}
	return len(p), nil
}

func (w *boundedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

func (w *boundedWriter) Len() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Len()
}

const (
	// 用户实际上不会自己传 --width/--height（这两个参数只有 agent 会用，而 agent
	// 默认不会主动指定分辨率），所以这个默认值就是绝大多数会话实际用到的分辨率，
	// 不是"给不指定的人兜底"的次要值——直接给到常见桌面分辨率而不是刻意保守。
	defaultWidth  = 1920
	defaultHeight = 1080

	// maxWidth/maxHeight：拒绝不合理的超大分辨率，不是"越大越好、全部转发给
	// Xvnc 让它自己处理"。agent 手滑传错一个数量级（比如 --width 30000）会
	// 让 Xvnc 尝试分配以 GB 计的帧缓冲，在内存有限的沙盒里直接把这个用户
	// 正在跑的其它工作一起 OOM 掉，而不是拿到一个可恢复的校验错误（Codex
	// review 指出）。8K（7680x4320）已经远超这块虚拟屏幕实际会被拿来做什么
	// （截图给模型看、人工围观），留了足够余量给任何真实需求。
	maxWidth  = 7680
	maxHeight = 4320
)

// launchGrace 是"拉起后等多久判断有没有立刻退出"的宽限期，太短会把仍在初始化
// 的正常进程误判为失败，太长会让一次失败的 launch 请求久久不返回。定义成 var
// 而不是 const 是为了单测能调小，不必真等 2s。
var launchGrace = 2 * time.Second

// processGroupPollInterval 是 watchProcessGroupExit 轮询进程组存活状态的间隔
// ——daemonizing 启动器交接成功后，直接子进程的 cmd.Wait() 一次性 channel 已经
// 在宽限期检查时被消费掉，没法继续复用它侦测进程组之后真正退出的时刻，只能
// 换成轮询。这不是操作路径，晚一点感知到退出不影响用户体验，不用跟
// fitWindowRetryDelay 那种要紧跟画面变化的场景一样密集。定义成 var 是为了
// 单测能调小。
var processGroupPollInterval = 1 * time.Second

// apiError 是统一的结构化错误响应体。Code/Retryable 供调用方（主要是
// computer CLI）判断"该不该自动重试"，不再依赖对 Message 文案做字符串
// 匹配——谁改一下措辞，判断逻辑就会静默失效。HTTP 状态码不因错误类型区分，
// 仍统一走 409（launch 类）或对应现状语义，只新增这两个字段。
type apiError struct {
	Message   string `json:"message"`
	Code      string `json:"code"`
	Retryable bool   `json:"retryable"`
}

func (e *apiError) Error() string { return e.Message }

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, err *apiError) {
	writeJSON(w, status, map[string]any{"error": err})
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

// processGroupAlive 探测某个进程组里是否还有进程存活。daemonizing 启动器
// 常见模式：父进程 fork 出真正的 GUI 子进程后自己退出——Setpgid 建的进程组
// 不会因为组长退出就跟着消失，只要被 fork 出来的子进程还在同一个组里就还
// 活着，判定"直接子进程退出=启动失败"时要先排除这种正常交接的情况。
func processGroupAlive(pgid int) bool {
	if pgid <= 0 {
		return false
	}
	err := syscall.Kill(-pgid, 0)
	return err == nil || err == syscall.EPERM
}

// watchProcessGroupExit 轮询进程组是否还有存活成员，组变空时往返回的 channel
// 发一次值再关闭，签名对齐 cmd.Wait() 那种一次性 <-chan error，方便替换进
// launchWorkerDone.targetExited 这类原本假设"直接子进程退出=目标退出"的位置。
// 用在 daemonizing 启动器交接成功之后——那次 cmd.Wait() 的结果已经在宽限期
// 检查时被消费掉，没法继续复用同一个 channel。
func watchProcessGroupExit(pgid int) <-chan error {
	ch := make(chan error, 1)
	go func() {
		ticker := time.NewTicker(processGroupPollInterval)
		defer ticker.Stop()
		for range ticker.C {
			if !processGroupAlive(pgid) {
				ch <- nil
				close(ch)
				return
			}
		}
	}()
	return ch
}

// processGroupMemberPIDs 枚举 /proc 下当前哪些 PID 属于给定进程组——daemonizing
// 启动器交接场景要用到：真正的 GUI 窗口属于 fork 出来的子进程，不是已经退出的
// 启动器本身那个 PID（fitWindow 按 pid 搜窗口会找不到任何窗口，见 xvnc.go
// fitWindow 头注释；Codex review 指出）。只要子进程还在同一个 Setpgid 建出来
// 的进程组里，这里就能枚举到它。读取失败（权限/进程刚好退出）的条目直接跳过，
// 不当作错误——这本来就是"尽力而为"的快照，调用方（fitWindow）会每隔
// fitWindowRetryDelay 重新枚举一次，漏一轮不影响最终收敛。
func processGroupMemberPIDs(pgid int) []int {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var pids []int
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			continue
		}
		// /proc/[pid]/stat 格式是 "pid (comm) state ppid pgrp ..."——comm 字段
		// 本身可能含空格或右括号，不能直接按空格切分，从最后一个 ')' 之后开始
		// 数字段才安全（同 Linux proc(5) 文档推荐的解析方式）。state/ppid/pgrp
		// 依次是右括号之后的第 1/2/3 个字段。
		idx := bytes.LastIndexByte(data, ')')
		if idx < 0 {
			continue
		}
		fields := strings.Fields(string(data[idx+1:]))
		if len(fields) < 3 {
			continue
		}
		pgrp, err := strconv.Atoi(fields[2])
		if err != nil || pgrp != pgid {
			continue
		}
		pids = append(pids, pid)
	}
	return pids
}

type launchRequest struct {
	SessionID string   `json:"session_id"`
	Exec      string   `json:"exec"`
	Args      []string `json:"args"`
	Width     int      `json:"width"`
	Height    int      `json:"height"`
	// Cwd 是发起这次 launch 请求的 computer CLI 进程当时的工作目录（调用方
	// 用 os.Getwd() 现取，见 cmd/computer/launch.go、interact.go 的
	// ensureAlive）。appmirrord 是常驻进程，同一个持久沙盒容器会被多个不同
	// session 复用，不能让目标进程默认继承 appmirrord 自己启动时那一刻的
	// cwd（那是某个更早、可能完全不相关的 session 的工作目录）——目标程序
	// 如果用相对路径读写文件（真实撞过：AFSIM 的想定/回放文件），会读写
	// 到错误 session 的工作区（Codex review 指出）。空字符串（旧版本 CLI
	// 没有这个字段）时不强制要求，交给 actor 侧走原来的默认行为。
	Cwd string `json:"cwd"`
}

type launchResponse struct {
	Display string `json:"display"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

func handleLaunch(w http.ResponseWriter, r *http.Request) {
	var req launchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, errInvalidRequest(fmt.Sprintf("解析请求体失败: %v", err)))
		return
	}
	// requireAuth（auth.go）校验的是 URL 查询参数里的 session（跟 status/
	// stream 用同一套按 session 校验的方式）；请求体另外带了一份 session_id
	// 是因为 launch 本来就要用它做业务参数。两处必须一致——不一致说明调用方
	// 故意让"鉴权校验的那个 session"和"实际要操作的那个 session"对不上，
	// 试图绕过刚才已经做过的那次 per-session token 校验（Codex review 指出
	// 的跨 session 伪造问题，堵的就是这条路）。
	if querySession := r.URL.Query().Get("session"); querySession != req.SessionID {
		writeError(w, http.StatusForbidden, errInvalidRequest("session 参数与请求体 session_id 不一致"))
		return
	}
	reply := make(chan launchReply, 1)
	globalActor.inbox <- launchReq{
		sessionID: req.SessionID, exec: req.Exec, args: req.Args,
		width: req.Width, height: req.Height, cwd: req.Cwd, reply: reply,
	}
	res := <-reply
	if res.err != nil {
		writeError(w, http.StatusConflict, res.err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data": launchResponse{Display: res.display, Width: res.width, Height: res.height},
	})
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
	sessionID := r.URL.Query().Get("session")
	reply := make(chan statusReply, 1)
	globalActor.inbox <- statusReq{sessionID: sessionID, reply: reply}
	res := <-reply
	if !res.running {
		writeJSON(w, http.StatusOK, map[string]any{"data": statusResponse{Running: false}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": statusResponse{
		Running: true, Exec: res.exec, Args: res.args,
		Display: res.display, Width: res.width, Height: res.height,
	}})
}

type registerSessionTokenRequest struct {
	SessionID string `json:"session_id"`
	Token     string `json:"token"`
}

// handleRegisterSessionToken 只服务宿主侧一个调用方（见 auth.go 头注释，
// 这个路径本身无条件要求全局 token，不区分 loopback）：宿主侧生成一个
// per-session 随机 token 之后，用这个接口告诉 appmirrord"这个 session 对应
// 这个 token"，后续该 session 经 loopback 发起的 launch/status/stream 请求
// 都要带上它才放行。
func handleRegisterSessionToken(w http.ResponseWriter, r *http.Request) {
	var req registerSessionTokenRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, errInvalidRequest(fmt.Sprintf("解析请求体失败: %v", err)))
		return
	}
	if req.SessionID == "" || req.Token == "" {
		writeError(w, http.StatusBadRequest, errInvalidRequest("session_id 和 token 都不能为空"))
		return
	}
	// registerSessionToken 不允许把一个已经登记过的 session 换成不同的值
	// （见 auth.go 头注释）——这里返回 409 而不是静默成功或者报别的错误，
	// 让调用方（正常情况下只有宿主侧，见 requireAuth 对这条路径的校验）
	// 能明确分辨出"这个 session 已经有人登记过、且值不一样"这种情况，而不是
	// 误以为自己这次登记生效了。
	if !registerSessionToken(req.SessionID, req.Token) {
		writeError(w, http.StatusConflict, &apiError{
			Message: "这个 session 已经登记过不同的 token，拒绝覆盖",
			Code:    "session_token_already_registered",
		})
		return
	}
	// boot_id 与登记结果在同一个 daemon 响应中返回，让宿主能把 token 原子绑定
	// 到真正接受它的实例；不能依赖登记前的 /health，因为两次请求之间进程可能重启。
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{
		"ok": true, "boot_id": bootID,
	}})
}
