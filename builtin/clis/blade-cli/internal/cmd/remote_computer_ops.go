package cmd

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 这些子命令都要求电脑先被本次会话 start 过，且当前在线；两个前提由服务端强制。

const (
	remoteExecDefaultTimeout = 120 * time.Second
	remoteExecHTTPGrace      = 30 * time.Second
)

type execResult struct {
	Output      string `json:"output"`
	ExitCode    int    `json:"exit_code"`
	TimedOut    bool   `json:"timed_out"`
	ExecutionID string `json:"execution_id"`
	Cwd         string `json:"cwd"`
}

type dirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size"`
}

type listDirResult struct {
	Path    string     `json:"path"`
	Entries []dirEntry `json:"entries"`
}

type statResult struct {
	Path          string `json:"path"`
	Exists        bool   `json:"exists"`
	IsDir         bool   `json:"is_dir"`
	Size          int64  `json:"size"`
	CanonicalPath string `json:"canonical_path"`
}

type readResult struct {
	Path          string `json:"path"`
	Size          int64  `json:"size"`
	ContentBase64 string `json:"content_base64"`
}

type okResult struct {
	OK   bool   `json:"ok"`
	Path string `json:"path"`
}

type computerReport struct {
	OS string `json:"os"`; User string `json:"user"`; Hostname string `json:"hostname"`; Arch string `json:"arch"`
	CPUCores int `json:"cpu_cores"`; MemoryBytes uint64 `json:"memory_bytes"`; Locale string `json:"locale"`; Timezone string `json:"timezone"`
	Volumes []map[string]any `json:"volumes"`; FileTree []map[string]any `json:"file_tree"`; Applications []string `json:"applications"`
	Sections map[string]map[string]any `json:"sections"`; Warnings []string `json:"warnings"`
}

// remoteComputerOpsCommands 挂在 remote-computer 下，与 list/info/start/stop 平级。
func remoteComputerOpsCommands() []*cobra.Command {
	return []*cobra.Command{
		newRemoteExecCmd(),
		newRemoteReportCmd(),
		newRemoteLsCmd(),
		newRemoteStatCmd(),
		newRemoteCatCmd(),
		newRemoteWriteCmd(),
		newRemoteMkdirCmd(),
		newRemoteRmCmd(),
		newRemoteMvCmd(),
		newRemoteCpCmd(),
		newRemotePushCmd(),
		newRemotePullCmd(),
	}
}

func newRemoteReportCmd() *cobra.Command {
	var session string
	c := &cobra.Command{Use: "report <电脑>", Short: "查看一台电脑的机器信息摘要", Args: cobra.ExactArgs(1), SilenceUsage: true, SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			sid, err := computerSessionID(session); if err != nil { return err }; api, err := newClient(); if err != nil { return err }
			var out computerReport; if err := api.PostWithTimeout(computersPath(sid, args[0], "report"), map[string]any{}, &out, 20*time.Second); err != nil { return err }
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), out, renderComputerReport)
		},}
	addComputerSessionFlag(c, &session); return c
}

func renderComputerReport(data any) string {
	r, ok := data.(computerReport); if !ok { return "" }
	var b strings.Builder
	fmt.Fprintf(&b, "操作系统\t%s\n用户名\t%s\n主机名\t%s\n架构\t%s\nCPU 核数\t%d\n内存\t%d 字节\n语言\t%s\n时区\t%s\n", r.OS, r.User, r.Hostname, r.Arch, r.CPUCores, r.MemoryBytes, r.Locale, r.Timezone)
	b.WriteString("本地卷:\n"); for _, v := range r.Volumes { fmt.Fprintf(&b, "  %v（总计 %v 字节，可用 %v 字节）\n", v["path"], v["total_bytes"], v["free_bytes"]) }
	b.WriteString("文件树:\n"); for _, e := range r.FileTree { fmt.Fprintf(&b, "  %v\n", e["path"]) }
	b.WriteString("可启动应用:\n  "); b.WriteString(strings.Join(r.Applications, ", ")); b.WriteString("\n")
	return b.String()
}

func newRemoteExecCmd() *cobra.Command {
	var session, cwd string
	var timeout int
	var envPairs []string

	c := &cobra.Command{
		Use:   "exec <电脑> -- <命令>",
		Short: "在某台电脑上执行命令",
		Long: `在指定电脑上执行一条命令，返回合并后的输出和退出码。

不传 --cwd 时在那台电脑的用户主目录下执行。要去别处，传绝对路径。

示例:
  blade remote-computer exec mac-studio -- ls -la
  blade remote-computer exec mac-studio --cwd /Users/kim/proj -- npm test`,
		Args:          cobra.MinimumNArgs(2),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			command := strings.TrimSpace(strings.Join(args[1:], " "))
			if command == "" {
				return client.NewInputError("请在 -- 之后给出要执行的命令")
			}
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			env := map[string]string{}
			for _, pair := range envPairs {
				key, value, found := strings.Cut(pair, "=")
				if !found || strings.TrimSpace(key) == "" {
					return client.NewInputError("--env 需要 KEY=VALUE 形式：%s", pair)
				}
				env[key] = value
			}

			executionID := newExecutionID()
			// 本地被 Ctrl-C 时把取消送到那台电脑去，别把远程进程留在那儿跑。
			stop := onInterrupt(func() {
				_ = api.Delete(
					computersPath(sid, args[0], "exec", executionID), nil,
				)
			})
			defer stop()

			body := map[string]any{
				"command":      command,
				"execution_id": executionID,
				"env":          env,
			}
			if strings.TrimSpace(cwd) != "" {
				body["cwd"] = cwd
			}
			if timeout > 0 {
				body["timeout_sec"] = timeout
			}
			var out execResult
			if err := api.PostWithTimeout(
				computersPath(sid, args[0], "exec"),
				body,
				&out,
				remoteExecHTTPTimeout(timeout),
			); err != nil {
				return err
			}
			if err := format.Render(
				cmd.OutOrStdout(), currentFormatOptions(), out, renderExecResult,
			); err != nil {
				return err
			}
			if out.TimedOut {
				return client.NewTimeoutError("命令超时")
			}
			if out.ExitCode != 0 {
				// 退出码原样透传，让调用方能按远程命令的成败分支。
				return &client.Error{Kind: client.ErrUnknown, Status: out.ExitCode,
					Message: fmt.Sprintf("远程命令退出码 %d", out.ExitCode)}
			}
			return nil
		},
	}
	addComputerSessionFlag(c, &session)
	c.Flags().StringVar(&cwd, "cwd", "", "工作目录，默认是那台电脑的用户主目录")
	c.Flags().IntVar(&timeout, "timeout", 0, "超时秒数，默认 120")
	c.Flags().StringArrayVar(&envPairs, "env", nil, "注入环境变量 KEY=VALUE，可重复")
	return c
}

func remoteExecHTTPTimeout(timeoutSeconds int) time.Duration {
	if timeoutSeconds <= 0 {
		return remoteExecDefaultTimeout + remoteExecHTTPGrace
	}
	return time.Duration(timeoutSeconds)*time.Second + remoteExecHTTPGrace
}

func renderExecResult(data any) string {
	r, ok := data.(execResult)
	if !ok {
		return ""
	}
	var b strings.Builder
	b.WriteString(r.Output)
	if r.Output != "" && !strings.HasSuffix(r.Output, "\n") {
		b.WriteString("\n")
	}
	if r.TimedOut {
		b.WriteString("（命令超时，已终止）\n")
	}
	return b.String()
}

// onInterrupt 在 SIGINT/SIGTERM 时跑一次 fn。返回值用于解除监听。
func onInterrupt(fn func()) func() {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	done := make(chan struct{})
	go func() {
		select {
		case <-signals:
			fn()
			os.Exit(130)
		case <-done:
		}
	}()
	return func() {
		signal.Stop(signals)
		close(done)
	}
}

func newRemoteLsCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "ls <电脑> [路径]",
		Short: "列出某台电脑上的目录",
		Args:  cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "list",
				map[string]any{"path": optionalArg(args, 1)},
				new(listDirResult), renderRemoteLs)
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func renderRemoteLs(data any) string {
	r, ok := data.(listDirResult)
	if !ok {
		return ""
	}
	if len(r.Entries) == 0 {
		return fmt.Sprintf("%s 是空目录\n", terminalSafe(r.Path))
	}
	var b strings.Builder
	for _, e := range r.Entries {
		if e.IsDir {
			b.WriteString(terminalSafe(e.Name) + "/\n")
			continue
		}
		b.WriteString(fmt.Sprintf("%s\t%d\n", terminalSafe(e.Name), e.Size))
	}
	return b.String()
}

func newRemoteStatCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "stat <电脑> <路径>",
		Short: "查看某台电脑上一个路径的信息",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "stat",
				map[string]any{"path": args[1]},
				new(statResult), renderRemoteStat)
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func renderRemoteStat(data any) string {
	r, ok := data.(statResult)
	if !ok {
		return ""
	}
	if !r.Exists {
		return fmt.Sprintf("%s 不存在\n", terminalSafe(r.Path))
	}
	kind := "文件"
	if r.IsDir {
		kind = "目录"
	}
	return fmt.Sprintf("%s\t%s\t%d 字节\n", terminalSafe(r.Path), kind, r.Size)
}

func newRemoteCatCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "cat <电脑> <路径>",
		Short: "读取某台电脑上的文本文件",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var out readResult
			if err := api.Post(
				computersPath(sid, args[0], "fs", "read"),
				map[string]any{"path": args[1]}, &out,
			); err != nil {
				return err
			}
			raw, decodeErr := base64.StdEncoding.DecodeString(out.ContentBase64)
			if decodeErr != nil {
				return client.NewServerError("远程返回的内容不是合法 base64")
			}
			if !utf8.Valid(raw) {
				return client.NewInputError(
					"%s 看起来是二进制文件，cat 只处理文本；需要它的内容就在那台电脑上就地处理",
					args[1],
				)
			}
			_, writeErr := cmd.OutOrStdout().Write(raw)
			return writeErr
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemoteWriteCmd() *cobra.Command {
	var session, from string
	c := &cobra.Command{
		Use:   "write <电脑> <路径>",
		Short: "把内容写到某台电脑上的文件（默认读 stdin）",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			var content []byte
			var err error
			if strings.TrimSpace(from) != "" {
				content, err = os.ReadFile(from)
			} else {
				content, err = readAllStdin(cmd)
			}
			if err != nil {
				return client.NewInputError("读取要写入的内容失败：%v", err)
			}
			return runRemoteFsCall(cmd, session, args[0], "write",
				map[string]any{
					"path":           args[1],
					"content_base64": base64.StdEncoding.EncodeToString(content),
				},
				new(okResult), renderRemoteOk("已写入"))
		},
	}
	addComputerSessionFlag(c, &session)
	c.Flags().StringVar(&from, "from", "", "从本地文件读取内容，默认读 stdin")
	return c
}

func newRemoteMkdirCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "mkdir <电脑> <路径>",
		Short: "在某台电脑上创建目录（含父目录）",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "mkdir",
				map[string]any{"path": args[1]},
				new(okResult), renderRemoteOk("已创建"))
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemoteRmCmd() *cobra.Command {
	var session string
	var recursive bool
	c := &cobra.Command{
		Use:   "rm <电脑> <路径>",
		Short: "删除某台电脑上的文件或目录",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "remove",
				map[string]any{"path": args[1], "recursive": recursive},
				new(okResult), renderRemoteOk("已删除"))
		},
	}
	addComputerSessionFlag(c, &session)
	c.Flags().BoolVarP(&recursive, "recursive", "r", false, "连同目录内容一起删")
	return c
}

func newRemoteMvCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "mv <电脑> <源> <目标>",
		Short: "在某台电脑上移动或重命名",
		Args:  cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "move",
				map[string]any{"source": args[1], "target": args[2]},
				new(okResult), renderRemoteOk("已移动到"))
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemoteCpCmd() *cobra.Command {
	var session string
	var recursive bool
	c := &cobra.Command{
		Use:   "cp <电脑> <源> <目标>",
		Short: "在某台电脑上复制（同一台机器内）",
		Args:  cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runRemoteFsCall(cmd, session, args[0], "copy",
				map[string]any{
					"source": args[1], "target": args[2], "recursive": recursive,
				},
				new(okResult), renderRemoteOk("已复制到"))
		},
	}
	addComputerSessionFlag(c, &session)
	c.Flags().BoolVarP(&recursive, "recursive", "r", false, "复制整个目录")
	return c
}

// runRemoteFsCall 把"取会话 → 建客户端 → POST → 渲染"这段收在一处，
// 免得九个子命令各抄一遍。
func runRemoteFsCall(
	cmd *cobra.Command,
	session string,
	computerRef string,
	op string,
	body map[string]any,
	out any,
	textFn func(any) string,
) error {
	sid, err := computerSessionID(session)
	if err != nil {
		return err
	}
	api, err := newClient()
	if err != nil {
		return err
	}
	if err := api.Post(computersPath(sid, computerRef, "fs", op), body, out); err != nil {
		return err
	}
	return format.Render(cmd.OutOrStdout(), currentFormatOptions(), derefAny(out), textFn)
}

func renderRemoteOk(verb string) func(any) string {
	return func(data any) string {
		r, ok := data.(okResult)
		if !ok {
			return ""
		}
		return fmt.Sprintf("%s %s\n", verb, terminalSafe(r.Path))
	}
}

func optionalArg(args []string, index int) string {
	if len(args) > index {
		return args[index]
	}
	return ""
}

func derefAny(pointer any) any {
	switch v := pointer.(type) {
	case *listDirResult:
		return *v
	case *statResult:
		return *v
	case *readResult:
		return *v
	case *okResult:
		return *v
	default:
		return pointer
	}
}

// newExecutionID 只需要在一台 daemon 的并发执行之间唯一，不引第三方依赖。
func newExecutionID() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("exec-%d", os.Getpid())
	}
	return hex.EncodeToString(buf)
}

func readAllStdin(cmd *cobra.Command) ([]byte, error) {
	if in := cmd.InOrStdin(); in != nil {
		return io.ReadAll(in)
	}
	return io.ReadAll(os.Stdin)
}
