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

// stderrCaptureLimit 是启动阶段 stderr 诊断信息保留的字节上限。目标应用一旦
// 扛过宽限期就判定为启动成功、可能要跑一整个会话那么久——os/exec 会把它写到
// stderr 的所有内容持续拷贝进这个 buffer，直到进程退出才停，如果不设上限，
// 一个长期运行、stderr 比较啰嗦的 GUI 应用会让这个 buffer 随会话时长无限增长，
// 把 appmirrord 自己的内存占用拖爆，触发沙盒容器的内存限制/OOM，把镜像的
// 应用和 appmirrord 自己一起带走（Codex review 指出）。这段 stderr 只在宽限期
// 内退出（判定为启动失败）时才用来拼诊断信息，宽限期后完全不再读它，早丢晚丢
// 没区别，干脆从写入这一步就设上限。
const stderrCaptureLimit = 2000

// boundedWriter 只保留写入的前 limit 字节，之后的写入直接丢弃（但仍返回写入
// 成功，不能让调用方——这里是 os/exec 内部拷贝 stderr 管道的 goroutine——把
// "丢弃"误判成"写入失败"进而中断拷贝，那样会导致管道另一端（目标进程的
// stderr fd）写满阻塞，反过来卡住目标应用本身）。写入方是 os/exec 内部
// goroutine，读取方（String/Len）可能在目标进程还没退出时就被调用（比如
// 诊断/调试路径），两者并发，必须加锁——不能只依赖"launchTarget 目前只在
// cmd.Wait() 返回之后才读"这个当前调用方式当隐含的同步保证，那样任何新增的
// 读取路径都会静默踩中数据竞争。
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

// teardownTargetIfCurrent 在 guard 仍然是 current 时，原子地清空 current 并
// 关掉 Xvnc/websockify——真实复现过的竞态：这几个动作（判断+清 current+关闭
// 显示器）如果不是同一个不可分割的临界区，一个几乎同时到达的新 launch 可能
// 趁着中间的空隙看到 Xvnc 还活着直接复用，把新目标记成 current，这边才姗姗
// 来迟地把这块共享显示器关掉，新目标记录着"在跑"却连不上任何画面（Codex
// review 精确指出的竞态，先后在 launchTarget 的自然退出清理、shutdownTarget
// 的主动关闭两条路径上都真实存在）。guard 传 nil 表示"清理时 current 原本
// 就该是 nil"（launchTarget 里两条早期失败路径，launching 占住期间没有别的
// 请求能把 current 改成别的值）；传具体 *target 表示"只在这次要关的仍然是它
// 时才动手"，避免误杀一个刚顶上来、正共用这块显示器的新目标。
func teardownTargetIfCurrent(guard *target) {
	targetMu.Lock()
	defer targetMu.Unlock()
	if current != guard {
		return
	}
	current = nil
	shutdownWebsockify()
	shutdownXvnc()
}

// killAndClearTargetIfCurrent 在 guard 仍然是 current 时，杀掉它的进程组并
// 清空 current——不动 Xvnc/websockify，留给调用方决定要不要一并关（Xvnc 自己
// 意外死亡这条路径见 xvnc.go 的 ensureXvnc 收尸 goroutine：这时 Xvnc 已经
// 死了，不需要再调用 shutdownXvnc，只需要顺手关掉可能还在空转的 websockify）。
// 从 teardownTargetIfCurrent 拆出来单独提供，是因为那条自然退出/主动关闭的
// 收尾路径里目标进程要么已经自己退出、要么已经被显式杀过，不需要再杀一次；
// 而 Xvnc 意外死亡这条路径里，依赖它的目标进程可能还活着、只是没有显示器可用
// 了，必须显式杀掉，否则变成一个孤儿进程继续占资源。
func killAndClearTargetIfCurrent(guard *target) {
	targetMu.Lock()
	defer targetMu.Unlock()
	if current != guard {
		return
	}
	current = nil
	if guard.cmd != nil && guard.cmd.Process != nil {
		_ = syscall.Kill(-guard.pid, syscall.SIGKILL)
	}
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
	//
	// 真实存在的竞态（Codex review 指出）：旧目标是自然退出的（不是通过
	// shutdownTarget 主动杀），它的收尾 goroutine 要等 <-done 触发之后才会去
	// 抢 targetMu 调用 teardownTargetIfCurrent 关掉 Xvnc——这次 launchTarget
	// 拿到 targetMu 可能刚好抢在它前面，看到 current 已经不在跑就直接往下走。
	// 如果不在这里主动关掉旧显示器，下面 ensureXvnc 的"存活就跳过"逻辑会看到
	// 那块还没来得及关的旧 Xvnc 仍然活着，直接复用——新请求如果带了不同的
	// width/height，新目标记录的分辨率和实际显示器的分辨率就对不上，坐标校验/
	// 截图/镜像画面三者互相矛盾。这里主动关一次，保证接下来的 ensureXvnc 一定
	// 会用这次请求的宽高重新拉起；即使旧目标本来就是通过 shutdownTarget 关掉的
	// （显示器已经不在了），再关一次也是幂等空操作。
	if current != nil {
		shutdownWebsockify()
		shutdownXvnc()
	}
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
		// ensureXvnc 自己的失败路径已经会清理它启动失败/卡住的那个进程（见
		// xvnc.go），这里不需要额外收尸。
		return nil, err
	}

	stderr := &boundedWriter{limit: stderrCaptureLimit}
	cmd := exec.Command(resolved, args...)
	cmd.Env = append(os.Environ(), "DISPLAY="+display)
	cmd.Stdout = nil
	cmd.Stderr = stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		// 真实复现过的资源泄漏：目标应用拉不起来时，ensureXvnc 已经成功拉起的
		// Xvnc 早期实现完全没管，会在持久沙盒里一直跑到容器销毁——current 从
		// 未被置成非 nil，idleReaper 的 targetRunning() 检查永远是 false，
		// 整轮直接跳过，这两个孤儿进程谁都不会去收。
		teardownTargetIfCurrent(nil)
		return nil, fmt.Errorf("拉起目标应用失败(%s): %w", resolved, err)
	}

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	select {
	case err := <-done:
		msg := stderr.String()
		if stderr.Len() >= stderrCaptureLimit {
			msg += "...(截断)"
		}
		// 真实复现过的另一半：不少桌面启动器（launcher）自己会先 fork 出真正的
		// GUI 子进程再退出，Setpgid 建的进程组不会因为这个直接子进程退出就
		// 跟着消失——子进程可能继续在显示器上跑，但 current 从未被置成非 nil，
		// status/shutdown 都够不着它，每次重试都可能再多拉起一份。跟
		// shutdownTarget 同样的手法：杀掉整个进程组，不只是这一个直接子进程。
		//
		// 直接用 cmd.Process.Pid 当 pgid，不再现查 syscall.Getpgid：这里是
		// <-done 已经触发之后，直接子进程（进程组 leader）已经被 cmd.Wait()
		// 回收，syscall.Getpgid(已回收的 pid) 会返回 ESRCH——这个 pid 早已失效，
		// 查不到任何东西，导致这段清理代码整体变成静默空操作，真实测试过、
		// 直接踩中了这个坑。Setpgid: true 建组时保证了 pgid 就是这个直接子进程
		// 自己的 pid，这个等式关系在它退出之后依然成立、不需要也不能再现查——
		// kill 的目标是"这个数值代表的进程组"，不要求 leader 本身还活着。
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		teardownTargetIfCurrent(nil)
		return nil, fmt.Errorf("目标应用启动后随即退出: %w\nstderr: %s", err, msg)
	case <-time.After(launchGrace):
		// 宽限期内没退出，视为启动成功；后续真正退出由下面的 goroutine 收尾清理状态。
	}

	// 宽限期这两秒里 Xvnc 有可能自己死掉（崩溃、被系统 OOM killer 杀掉）——这时
	// current 还是 nil（要等下面这几行才会赋值），xvnc.go 那边的收尸 goroutine
	// 发现 current==nil 会直接跳过、什么都不做（它只处理"已经发布成 current
	// 之后 Xvnc 才死"这种情况）。如果这里不管，接下来会把这个目标发布成
	// current，之后同一条 exec/args 的每次调用都会 idempotent 复用它、永远
	// 不会再检查 Xvnc 是否还活着，镜像永久卡在"记成在跑但连不上画面"的坏状态
	// （Codex review 指出）。发布之前重新确认一次 Xvnc 还活着；死了的话按跟
	// 宽限期内直接退出同样的失败语义处理，不单独造一种新状态——只是把窗口从
	// 两秒缩到这几行代码的执行时间，不是彻底消除竞态：如果 Xvnc 恰好在这次
	// 检查通过、发布 current 之间的极短间隙死掉，依然可能重现同样的问题，
	// 但这个窗口已经小到可以忽略。
	if !xvncAlive() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		teardownTargetIfCurrent(nil)
		return nil, fmt.Errorf("虚拟显示器在目标应用启动过程中意外退出，请重试")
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
		// 真实复现过的资源泄漏：目标应用自己退出（不是通过 shutdownTarget
		// 主动杀）时，早期实现只清了 current，Xvnc/websockify 留着继续跑——
		// idleReaper 一看 targetRunning()==false 就整轮直接跳过，永远不会去
		// 收这两个孤儿进程，已经打开的镜像面板会一直连着一块空桌面，直到
		// 整个沙盒容器被销毁。teardownTargetIfCurrent 内部只在这次退出的目标
		// 确实还是 current（没有被新一次 launch 顶替）时才动手，避免误杀一个
		// 刚顶上来、正共用这块显示器的新目标。
		//
		// 杀进程组这一步不能省（Codex review 指出）：上面 launchGrace 那段注释
		// 已经写明"不少桌面启动器自己会先 fork 出真正的 GUI 子进程再退出"，早期
		// 实现只在启动器宽限期内就退出（判定为失败）那条分支杀了整个进程组，
		// 这里——启动器扛过宽限期（判定为成功）之后才 fork 子进程再退出——完全
		// 没杀，子进程会继续留在这块虚拟屏幕上跑，但 current 已经被清空，
		// status/shutdown 都够不着它，每次重新 launch 都可能再堆一个这样的孤儿。
		// 跟 shutdownTarget、launchTarget 早退分支同样的手法：直接用 t.pid 当
		// pgid（Setpgid: true 建组时保证的等式），不查 Getpgid；即使这个进程组
		// 早已经被 shutdownTarget 杀过一次，再杀一次只是拿到 ESRCH，无副作用。
		_ = syscall.Kill(-t.pid, syscall.SIGKILL)
		teardownTargetIfCurrent(t)
	}()

	return t, nil
}

// shutdownTarget 主动关闭当前目标（idleReaper 空闲回收时调用）。真实复现过
// 的坑：早期实现先在一次持锁里清空 current、放锁，再在锁外杀进程/关显示器——
// 放锁之后到真正关闭之间有个窗口，这个窗口里如果一个新 launch 恰好挤进来，
// 会看到 current 已经是 nil、Xvnc 还活着，直接复用把新目标记成 current，这边
// 才姗姗来迟地把这块共享显示器关掉，新目标记录着"在跑"却连不上任何画面（跟
// launchTarget 自然退出清理路径同一个竞态，见 teardownTargetIfCurrent 注释）。
// 杀进程这一步也并进同一把锁、同一个临界区，不再分两段。
func shutdownTarget() {
	targetMu.Lock()
	defer targetMu.Unlock()
	t := current
	if t != nil {
		current = nil
		if t.cmd != nil && t.cmd.Process != nil {
			// 直接用 t.pid 当 pgid，不查 syscall.Getpgid：Setpgid: true 建组时
			// 就保证了 pgid 等于这个直接子进程自己的 pid，这里进程通常还活着、
			// 查得到，但没有必要为了"查一遍再确认"多一次系统调用和一条可能
			// 失败的分支（同 launchTarget 里踩过的 ESRCH 坑，见那边注释）。
			_ = syscall.Kill(-t.pid, syscall.SIGKILL)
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
