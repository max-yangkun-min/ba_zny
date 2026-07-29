package cmd

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/so2liu/blade-agent/cli/internal/pbclient"
	"github.com/spf13/cobra"
)

// 每个项目在自己目录下起一份 PocketBase：动态端口、独立 pb_data，一个沙盒可并存多份。
// 状态放项目内 .pb/（已 gitignore），凭据只留本地不进制品。

const (
	pbStateDirName   = ".pb"
	pbSuperuserEmail = "admin@example.com"
)

type pbInstanceState struct {
	Port int `json:"port"`
	PID  int `json:"pid"`
}

type pbSuperuserCreds struct {
	Identity string `json:"identity"`
	Password string `json:"password"`
}

const pbServeScript = `
set -eu
state_tmp=".pb/instance.json.tmp.$$"
trap 'rm -f "$state_tmp"' EXIT
printf '{"port":%s,"pid":%s}\n' "$1" "$$" > "$state_tmp"
chmod 0644 "$state_tmp"
mv "$state_tmp" .pb/instance.json
trap - EXIT
exec pocketbase serve \
  --http="127.0.0.1:$1" \
  --dir=pb_data \
  --migrationsDir=pb_migrations \
  --automigrate
`

func pbStateDir(projectDir string) string { return filepath.Join(projectDir, pbStateDirName) }

func readPBInstance(projectDir string) (*pbInstanceState, error) {
	data, err := os.ReadFile(filepath.Join(pbStateDir(projectDir), "instance.json"))
	if err != nil {
		return nil, err
	}
	var s pbInstanceState
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

func writePBInstance(projectDir string, s *pbInstanceState) error {
	data, _ := json.Marshal(s)
	return os.WriteFile(filepath.Join(pbStateDir(projectDir), "instance.json"), data, 0o644)
}

func readPBSuperuser(projectDir string) (*pbSuperuserCreds, error) {
	data, err := os.ReadFile(filepath.Join(pbStateDir(projectDir), "superuser.json"))
	if err != nil {
		return nil, err
	}
	var s pbSuperuserCreds
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, err
	}
	if strings.TrimSpace(s.Identity) == "" || strings.TrimSpace(s.Password) == "" {
		return nil, fmt.Errorf("管理员 identity/password 不能为空")
	}
	return &s, nil
}

func writePBSuperuser(projectDir string, s *pbSuperuserCreds) error {
	data, _ := json.Marshal(s)
	// 0600：凭据只有本人可读
	return os.WriteFile(filepath.Join(pbStateDir(projectDir), "superuser.json"), data, 0o600)
}

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

// pbProcIsOurs 校验 pid 确实是本项目的 pocketbase 进程（防 pid 复用误判/误杀）：
// 进程命令行须含 pocketbase 且监听记录的端口（端口每项目唯一，近乎铁证），
// 且工作目录就是本项目目录。容器重启后 .pb/instance.json 陈旧、pid 被别的进程占用时，
// 这里会返回 false，从而正确判定"未在跑"。
func pbProcIsOurs(pid, port int, projectDir string) bool {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return false
	}
	cmdline := strings.ReplaceAll(string(raw), "\x00", " ")
	if !strings.Contains(cmdline, "pocketbase") ||
		!strings.Contains(cmdline, fmt.Sprintf("--http=127.0.0.1:%d", port)) {
		return false
	}
	cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
	if err != nil {
		return false
	}
	cwdInfo, err := os.Stat(cwd)
	if err != nil {
		return false
	}
	projectInfo, err := os.Stat(projectDir)
	if err != nil || !os.SameFile(cwdInfo, projectInfo) {
		return false
	}
	return true
}

// instanceRunning 读本项目实例状态，并确认它确实还在跑（经 pid + 进程校验）。
// 返回 (实例状态, 是否真在跑)。陈旧记录返回 (inst, false)。
func instanceRunning(projectDir string) (*pbInstanceState, bool) {
	inst, err := readPBInstance(projectDir)
	if err != nil {
		return nil, false
	}
	if pidAlive(inst.PID) && pbProcIsOurs(inst.PID, inst.Port, projectDir) {
		return inst, true
	}
	return inst, false
}

func freeTCPPort() (int, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port, nil
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func newPBServeCommand(projectDir string, port int) *exec.Cmd {
	cmd := exec.Command("sh", "-c", pbServeScript, "blade-pocketbase", strconv.Itoa(port))
	cmd.Dir = projectDir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	return cmd
}

// 把 pb_data/ 和 .pb/ 加进项目 .gitignore（避免运行数据、凭据进 git）。
func ensurePBGitignore(projectDir string) error {
	path := filepath.Join(projectDir, ".gitignore")
	existing, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	text := string(existing)
	exactEntries := map[string]bool{}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		exactEntries[line] = true
	}
	var add []string
	for _, entry := range []string{"pb_data/", ".pb/"} {
		if !exactEntries[entry] {
			add = append(add, entry)
		}
	}
	if len(add) == 0 {
		return nil
	}
	if len(text) > 0 && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	text += "# PocketBase 本地运行数据与凭据\n" + strings.Join(add, "\n") + "\n"
	return os.WriteFile(path, []byte(text), 0o644)
}

func pbBaseURL(port int) string { return fmt.Sprintf("http://127.0.0.1:%d", port) }

// --- 跨项目实例注册表：一个沙盒里所有 start 过的项目登记在此，供 ls / stop --all 总览 ---

func pbRegistryPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = os.Getenv("HOME")
	}
	return filepath.Join(home, ".blade", "pb", "projects.list")
}

func acquirePBRegistryLock() (*os.File, error) {
	dir := filepath.Dir(pbRegistryPath())
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "registry.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		_ = lock.Close()
		return nil, err
	}
	return lock, nil
}

func releasePBRegistryLock(lock *os.File) {
	if lock == nil {
		return
	}
	_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
	_ = lock.Close()
}

func readPBRegisteredProjectsUnlocked() ([]string, error) {
	data, err := os.ReadFile(pbRegistryPath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	seen := map[string]bool{}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		p := strings.TrimSpace(line)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out, nil
}

func writePBRegistryUnlocked(dirs []string) error {
	return os.WriteFile(pbRegistryPath(), []byte(strings.Join(dirs, "\n")+"\n"), 0o644)
}

func pbRegisteredProjects() ([]string, error) {
	lock, err := acquirePBRegistryLock()
	if err != nil {
		return nil, err
	}
	defer releasePBRegistryLock(lock)
	return readPBRegisteredProjectsUnlocked()
}

func pbRegisterProject(dir string) error {
	lock, err := acquirePBRegistryLock()
	if err != nil {
		return err
	}
	defer releasePBRegistryLock(lock)

	projects, err := readPBRegisteredProjectsUnlocked()
	if err != nil {
		return err
	}
	for _, p := range projects {
		if p == dir {
			return nil
		}
	}
	return writePBRegistryUnlocked(append(projects, dir))
}

// acquirePBInstanceLock serializes start and stop for one project. State checks
// must happen after this lock is held; otherwise overlapping lifecycle commands
// can run two processes against the same SQLite-backed pb_data directory.
func acquirePBInstanceLock(projectDir string) (*os.File, error) {
	stateDir := pbStateDir(projectDir)
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Chmod(stateDir, 0o700)
	lock, err := os.OpenFile(filepath.Join(stateDir, "instance.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		_ = lock.Close()
		return nil, err
	}
	return lock, nil
}

func releasePBInstanceLock(lock *os.File) {
	if lock == nil {
		return
	}
	_ = syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
	_ = lock.Close()
}

// startPBInstance 幂等启动当前项目的 PocketBase：已在跑则复用，否则挑端口、建超管、后台起。
// 返回 (实例, 超管凭据, 是否本次新起)。
func startPBInstance(projectDir string, port int) (*pbInstanceState, *pbSuperuserCreds, bool, error) {
	lock, err := acquirePBInstanceLock(projectDir)
	if err != nil {
		return nil, nil, false, fmt.Errorf("锁定 PocketBase 启动失败：%w", err)
	}
	defer releasePBInstanceLock(lock)

	if err := pbRegisterProject(projectDir); err != nil {
		return nil, nil, false, fmt.Errorf("登记 PocketBase 项目失败：%w", err)
	}
	// 必须在项目锁内重查；等待锁期间，另一个 start 可能已经完成启动。
	if inst, ok := instanceRunning(projectDir); ok {
		su, err := readPBSuperuser(projectDir)
		if err != nil {
			return nil, nil, false, fmt.Errorf(
				"PocketBase 已运行，但管理员凭据缺失或损坏：%w；请先执行 `blade pocketbase stop`，再重新 start 生成凭据",
				err,
			)
		}
		pb, err := pbclient.New(pbBaseURL(inst.Port))
		if err != nil || pb.AuthSuperuser(su.Identity, su.Password) != nil {
			return nil, nil, false, fmt.Errorf(
				"PocketBase 已运行，但已存管理员凭据无法登录；请先执行 `blade pocketbase stop`，再重新 start 生成凭据",
			)
		}
		return inst, su, false, nil
	}

	for _, d := range []string{"pb_data", "pb_migrations", "pb_public", pbStateDirName} {
		if err := os.MkdirAll(filepath.Join(projectDir, d), 0o755); err != nil {
			return nil, nil, false, err
		}
	}
	_ = os.Chmod(pbStateDir(projectDir), 0o700)
	if err := ensurePBGitignore(projectDir); err != nil {
		return nil, nil, false, fmt.Errorf("写入 .gitignore 安全规则失败：%w", err)
	}

	// 超管：复用已存凭据（无则新生成），并**每次都 upsert** 到 pb_data。
	// 关键：pb_data 可能被重置而 .pb/superuser.json 还在——只读到缓存不重建的话，
	// 新库里没有管理员、后续鉴权全失败。upsert 幂等，重建/更新都安全。
	su, err := readPBSuperuser(projectDir)
	if err != nil {
		su = &pbSuperuserCreds{Identity: pbSuperuserEmail, Password: randomHex(16)}
	}
	{
		up := exec.Command("pocketbase", "superuser", "upsert", su.Identity, su.Password, "--dir=pb_data")
		up.Dir = projectDir
		if out, e := up.CombinedOutput(); e != nil {
			return nil, nil, false, fmt.Errorf("创建管理员失败：%v：%s", e, strings.TrimSpace(string(out)))
		}
		if err := writePBSuperuser(projectDir, su); err != nil {
			return nil, nil, false, err
		}
	}

	if port == 0 {
		if port, err = freeTCPPort(); err != nil {
			return nil, nil, false, err
		}
	}

	logFile, _ := os.OpenFile(filepath.Join(pbStateDir(projectDir), "pocketbase.log"),
		os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	// 子进程先原子发布自己的 PID/端口，再 exec PocketBase。即使 CLI 在
	// cmd.Start 后立刻退出，也不会留下已打开 pb_data 却没有状态记录的孤儿。
	cmd := newPBServeCommand(projectDir, port)
	if logFile != nil {
		cmd.Stdout = logFile
		cmd.Stderr = logFile
	}
	// 独立会话，脱离 CLI 生命周期，命令返回后仍在跑
	if err := cmd.Start(); err != nil {
		return nil, nil, false, fmt.Errorf("启动 PocketBase 失败：%v", err)
	}
	inst := &pbInstanceState{Port: port, PID: cmd.Process.Pid}
	_ = cmd.Process.Release()

	// 等健康：起不来（端口被别的进程抢了/绑定失败）就报错，别谎报成功
	pb, _ := pbclient.New(pbBaseURL(port))
	healthy := false
	for i := 0; i < 40; i++ {
		runningInst, running := instanceRunning(projectDir)
		spawnedOwnsPort := running &&
			runningInst.PID == inst.PID &&
			runningInst.Port == inst.Port
		if spawnedOwnsPort && pb != nil && pb.Health() == nil {
			healthy = true
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	if !healthy {
		if stopErr := terminatePBProcess(inst, projectDir); stopErr != nil {
			return nil, nil, false, fmt.Errorf(
				"PocketBase 起后 6s 内未就绪，且清理失败：%w；保留实例状态以阻止重复启动",
				stopErr,
			)
		}
		_ = os.Remove(filepath.Join(pbStateDir(projectDir), "instance.json"))
		return nil, nil, false, fmt.Errorf("PocketBase 起后 6s 内未就绪（端口 %d 可能被占用），已清理；请重试", port)
	}
	return inst, su, true, nil
}

func waitPBProcessExit(inst *pbInstanceState, projectDir string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		if !pidAlive(inst.PID) || !pbProcIsOurs(inst.PID, inst.Port, projectDir) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func terminatePBProcess(inst *pbInstanceState, projectDir string) error {
	if !pidAlive(inst.PID) || !pbProcIsOurs(inst.PID, inst.Port, projectDir) {
		return nil
	}
	if syscall.Kill(-inst.PID, syscall.SIGTERM) != nil {
		_ = syscall.Kill(inst.PID, syscall.SIGTERM)
	}
	if waitPBProcessExit(inst, projectDir, 6*time.Second) {
		return nil
	}

	// 生命周期命令必须守住单进程不变量；优雅退出超时后终止已确认属于本项目的进程。
	if pbProcIsOurs(inst.PID, inst.Port, projectDir) {
		if syscall.Kill(-inst.PID, syscall.SIGKILL) != nil {
			_ = syscall.Kill(inst.PID, syscall.SIGKILL)
		}
	}
	if waitPBProcessExit(inst, projectDir, time.Second) {
		return nil
	}
	return fmt.Errorf("PocketBase 进程 %d 未能停止", inst.PID)
}

func stopPBInstance(projectDir string) (bool, error) {
	lock, err := acquirePBInstanceLock(projectDir)
	if err != nil {
		return false, fmt.Errorf("锁定 PocketBase 停止失败：%w", err)
	}
	defer releasePBInstanceLock(lock)

	inst, ok := instanceRunning(projectDir)
	if !ok {
		// 未在跑或记录陈旧（pid 已被别的进程占用）——只清记录，绝不 kill，避免误杀无关进程
		_ = os.Remove(filepath.Join(pbStateDir(projectDir), "instance.json"))
		return false, nil
	}
	if err := terminatePBProcess(inst, projectDir); err != nil {
		return false, fmt.Errorf("%w，保留实例状态以阻止重复启动", err)
	}
	_ = os.Remove(filepath.Join(pbStateDir(projectDir), "instance.json"))
	return true, nil
}

type pbStopFailure struct {
	Project string `json:"project"`
	Error   string `json:"error"`
}

func stopAllPBInstances(projects []string) ([]string, []pbStopFailure) {
	var stopped []string
	var failures []pbStopFailure
	for _, dir := range projects {
		ok, err := stopPBInstance(dir)
		if err != nil {
			failures = append(failures, pbStopFailure{Project: dir, Error: err.Error()})
			continue
		}
		if ok {
			stopped = append(stopped, dir)
		}
	}
	return stopped, failures
}

// --- commands ---

func cwdProject() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", client.NewInputError("无法确定当前目录：%v", err)
	}
	return dir, nil
}

type pbStartResult struct {
	OK        bool   `json:"ok"`
	URL       string `json:"url"`
	Port      int    `json:"port"`
	PID       int    `json:"pid"`
	Admin     string `json:"admin_identity"`
	Reused    bool   `json:"reused"`
	Bootstrap bool   `json:"bootstrapped"`
}

func newPbStartCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "start",
		Short:   "在当前项目目录启动 PocketBase（自动挑端口、建管理员，幂等）",
		Long:    "为当前项目起一份独立的 PocketBase：自动分配空闲端口、建好 pb_data/pb_migrations/pb_public、首次生成管理员。\n一个沙盒里多个项目各起各的、端口互不冲突。前端用 `blade pocketbase url` 拿到端口配进 Vite 代理。",
		Example: `blade pocketbase start`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			proj, err := cwdProject()
			if err != nil {
				return err
			}
			inst, su, fresh, err := startPBInstance(proj, 0)
			if err != nil {
				return client.NewServerError("%v", err)
			}
			res := pbStartResult{
				OK: true, URL: pbBaseURL(inst.Port), Port: inst.Port, PID: inst.PID,
				Reused: !fresh, Bootstrap: fresh,
			}
			if su != nil {
				res.Admin = su.Identity
			}
			return format.Render(os.Stdout, currentFormatOptions(), res, renderPbStart)
		},
	}
	return c
}

func renderPbStart(data any) string {
	r, ok := data.(pbStartResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	if r.Reused {
		fmt.Fprintf(&b, "PocketBase 已在运行：%s\n", r.URL)
	} else {
		fmt.Fprintf(&b, "PocketBase 已启动：%s\n", r.URL)
	}
	fmt.Fprintf(&b, "端口：%d  PID：%d\n", r.Port, r.PID)
	fmt.Fprintf(&b, "管理员：%s（口令在 .pb/superuser.json，仅本地）\n", r.Admin)
	b.WriteString("前端：Vite 代理 target 指到本 URL；创建数据表用 `TOKEN=$(blade pocketbase token)` 拿管理 token。\n")
	return b.String()
}

func newPbStopCmd() *cobra.Command {
	var all bool
	c := &cobra.Command{
		Use:     "stop",
		Short:   "停止 PocketBase：默认只停当前项目，--all 停本沙盒所有项目",
		Example: "blade pocketbase stop\nblade pocketbase stop --all",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if all {
				projects, err := pbRegisteredProjects()
				if err != nil {
					return client.NewServerError("读取 PocketBase 项目登记失败：%v", err)
				}
				stoppedDirs, failures := stopAllPBInstances(projects)
				result := map[string]any{
					"ok":       len(failures) == 0,
					"stopped":  stoppedDirs,
					"failures": failures,
				}
				if err := format.Render(os.Stdout, currentFormatOptions(), result, func(any) string {
					return fmt.Sprintf(
						"已停止 %d 个项目的 PocketBase，失败 %d 个\n",
						len(stoppedDirs),
						len(failures),
					)
				}); err != nil {
					return err
				}
				if len(failures) > 0 {
					var details []string
					for _, failure := range failures {
						details = append(details, failure.Project+"："+failure.Error)
					}
					return client.NewServerError(
						"有 %d 个项目的 PocketBase 未能停止：%s",
						len(failures),
						strings.Join(details, "；"),
					)
				}
				return nil
			}
			proj, err := cwdProject()
			if err != nil {
				return err
			}
			stopped, err := stopPBInstance(proj)
			if err != nil {
				return client.NewServerError("%v", err)
			}
			msg := "本项目没有在运行的 PocketBase"
			if stopped {
				msg = "已停止本项目的 PocketBase"
			}
			return format.Render(os.Stdout, currentFormatOptions(),
				map[string]any{"ok": true, "stopped": stopped}, func(any) string { return msg + "\n" })
		},
	}
	c.Flags().BoolVar(&all, "all", false, "停止本沙盒里所有项目的 PocketBase")
	return c
}

// newPbListCmd 列出本沙盒所有项目的 PocketBase 实例（跨项目总览），顺带清理僵尸登记。
func newPbListCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "列出本沙盒所有项目的 PocketBase 实例（哪个项目、端口、是否在跑）",
		Example: `blade pocketbase ls`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			type row struct {
				Project string `json:"project"`
				Running bool   `json:"running"`
				URL     string `json:"url,omitempty"`
				Port    int    `json:"port,omitempty"`
				PID     int    `json:"pid,omitempty"`
			}
			var rows []row
			var keep []string
			registryLock, err := acquirePBRegistryLock()
			if err != nil {
				return client.NewServerError("锁定 PocketBase 项目登记失败：%v", err)
			}
			defer releasePBRegistryLock(registryLock)
			projects, err := readPBRegisteredProjectsUnlocked()
			if err != nil {
				return client.NewServerError("读取 PocketBase 项目登记失败：%v", err)
			}
			for _, dir := range projects {
				inst, ok := instanceRunning(dir)
				if inst == nil {
					if _, err := os.Stat(pbStateDir(dir)); os.IsNotExist(err) {
						continue // 项目状态目录确实已删除，从登记里清掉
					}
					// 启动中可能已登记但尚未写 instance.json；保留，避免并发 ls 丢登记。
					keep = append(keep, dir)
					rows = append(rows, row{Project: dir})
					continue
				}
				keep = append(keep, dir)
				r := row{Project: dir, Running: ok}
				if ok {
					r.URL, r.Port, r.PID = pbBaseURL(inst.Port), inst.Port, inst.PID
				}
				rows = append(rows, r)
			}
			if err := writePBRegistryUnlocked(keep); err != nil {
				return client.NewServerError("更新 PocketBase 项目登记失败：%v", err)
			}
			return format.Render(os.Stdout, currentFormatOptions(),
				map[string]any{"ok": true, "instances": rows}, func(any) string {
					if len(rows) == 0 {
						return "本沙盒没有 PocketBase 实例（在项目里 `blade pocketbase start` 起一个）\n"
					}
					var b strings.Builder
					b.WriteString("本沙盒 PocketBase 实例：\n")
					for _, r := range rows {
						state := "已停"
						if r.Running {
							state = fmt.Sprintf("运行中 :%d (PID %d)", r.Port, r.PID)
						}
						fmt.Fprintf(&b, "  %-8s %s\n", state, r.Project)
					}
					return b.String()
				})
		},
	}
	return c
}

func newPbStatusCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "status",
		Short:   "查看当前项目 PocketBase 状态",
		Example: `blade pocketbase status --json`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			proj, err := cwdProject()
			if err != nil {
				return err
			}
			inst, running := instanceRunning(proj)
			out := map[string]any{"ok": true, "running": running}
			text := "PocketBase：未运行（`blade pocketbase start` 启动）\n"
			if running {
				url := pbBaseURL(inst.Port)
				healthy := false
				if pb, _ := pbclient.New(url); pb != nil {
					healthy = pb.Health() == nil
				}
				out["url"], out["port"], out["pid"], out["healthy"] = url, inst.Port, inst.PID, healthy
				if su, _ := readPBSuperuser(proj); su != nil {
					out["admin_identity"] = su.Identity
				}
				text = fmt.Sprintf("PocketBase：运行中 %s（PID %d，健康=%v）\n", url, inst.PID, healthy)
			}
			return format.Render(os.Stdout, currentFormatOptions(), out, func(any) string { return text })
		},
	}
	return c
}

func newPbURLCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "url",
		Short:   "打印当前项目 PocketBase 的地址（给 Vite 代理 target 用）",
		Example: `blade pocketbase url`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			proj, err := cwdProject()
			if err != nil {
				return err
			}
			inst, ok := instanceRunning(proj)
			if !ok {
				return client.NewInputError("本项目 PocketBase 未运行，先 `blade pocketbase start`")
			}
			fmt.Fprintln(os.Stdout, pbBaseURL(inst.Port))
			return nil
		},
	}
	return c
}

func newPbTokenCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "token",
		Short:   "打印当前项目的管理 token（建表/管数据用，免去手动登录倒 token）",
		Example: `TOKEN=$(blade pocketbase token)`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			proj, err := cwdProject()
			if err != nil {
				return err
			}
			inst, ok := instanceRunning(proj)
			if !ok {
				return client.NewInputError("本项目 PocketBase 未运行，先 `blade pocketbase start`")
			}
			su, serr := readPBSuperuser(proj)
			if serr != nil {
				return client.NewConfigError("未找到管理员凭据（.pb/superuser.json）")
			}
			pb, _ := pbclient.New(pbBaseURL(inst.Port))
			if err := pb.AuthSuperuser(su.Identity, su.Password); err != nil {
				return client.NewAuthError("鉴权失败：%v", err)
			}
			fmt.Fprintln(os.Stdout, pb.Token())
			return nil
		},
	}
	return c
}
