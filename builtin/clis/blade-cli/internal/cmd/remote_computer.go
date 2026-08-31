package cmd

import (
	"fmt"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// computer 是一台远程电脑在当前会话眼里的样子。
// online 与 enabled 是两件独立的事：在不在线由心跳决定，
// 本会话能不能用它由这次会话有没有 start 过决定。
type computer struct {
	ID            string   `json:"id"`
	Label         string   `json:"label"`
	Hostname      string   `json:"hostname,omitempty"`
	OS            string   `json:"os,omitempty"`
	Arch          string   `json:"arch,omitempty"`
	Home          string   `json:"home,omitempty"`
	Workspace     string   `json:"workspace,omitempty"`
	BladeHome     string   `json:"blade_home,omitempty"`
	AllowedPaths  []string `json:"allowed_paths,omitempty"`
	DaemonVersion string   `json:"daemon_version,omitempty"`
	CreatedAt     string   `json:"created_at,omitempty"`
	LastSeenAt    string   `json:"last_seen_at,omitempty"`
	Online        bool     `json:"online"`
	Enabled       bool     `json:"enabled"`
	IsPrimary     bool     `json:"is_primary"`
}

type computerList struct {
	Computers []computer `json:"computers"`
}

func newRemoteComputerCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "remote-computer",
		Short: "查看并操作本次会话可用的其他电脑",
		Long: `列出用户接入的电脑，并选择本次会话能操作哪些。

"在线" 指那台电脑此刻连着后端；"本会话可用" 指这次会话已经启动了它。
两者互相独立：离线的电脑也可以先启动，等它上线就直接能用。

列表与详情只查库，不会去探测远程机器，所以电脑离线时同样能看到它的信息。`,
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	c.AddCommand(newRemoteComputerListCmd())
	c.AddCommand(newRemoteComputerInfoCmd())
	c.AddCommand(newRemoteComputerStartCmd())
	c.AddCommand(newRemoteComputerStopCmd())
	for _, sub := range remoteComputerOpsCommands() {
		c.AddCommand(sub)
	}
	return c
}

// computerSessionID 取当前会话。沙盒里由后端注入，--session 用于本地调试。
func computerSessionID(override string) (string, error) {
	sid := strings.TrimSpace(override)
	if sid == "" {
		sid = strings.TrimSpace(os.Getenv(envSessionID))
	}
	if sid == "" {
		return "", client.NewConfigError("缺少 %s，无法确定当前会话", envSessionID)
	}
	return sid, nil
}

func computersPath(sessionID string, parts ...string) string {
	path := "/api/sessions/" + url.PathEscape(sessionID) + "/computers"
	for _, part := range parts {
		path += "/" + url.PathEscape(part)
	}
	return path
}

// addComputerSessionFlag 让每个子命令都能覆盖会话，而不必依赖环境变量。
func addComputerSessionFlag(c *cobra.Command, target *string) {
	c.Flags().StringVar(target, "session", "", "会话 ID，默认取 "+envSessionID)
}

func newRemoteComputerListCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "list",
		Short: "列出所有电脑（含在线与本会话可用两列）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var out computerList
			if err := api.Get(computersPath(sid), nil, &out); err != nil {
				return err
			}
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), out, renderComputerList)
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemoteComputerInfoCmd() *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:   "info <电脑>",
		Short: "查看一台电脑的信息（名字或 id）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var out computer
			if err := api.Get(computersPath(sid, args[0]), nil, &out); err != nil {
				return err
			}
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), out, renderComputerInfo)
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

func newRemoteComputerStartCmd() *cobra.Command {
	return newRemoteComputerToggleCmd(
		"start",
		"在本次会话中启动一台电脑",
		`把一台电脑纳入本次会话。只登记，不会在那台机器上创建任何目录，也不会给它发命令。

电脑离线时同样可以启动，等它上线就直接可用。`,
		true,
	)
}

func newRemoteComputerStopCmd() *cobra.Command {
	return newRemoteComputerToggleCmd(
		"stop",
		"在本次会话中停用一台电脑",
		"把一台电脑移出本次会话。已经在跑的远程命令不受影响。",
		false,
	)
}

func newRemoteComputerToggleCmd(use, short, long string, enabled bool) *cobra.Command {
	var session string
	c := &cobra.Command{
		Use:           use + " <电脑>",
		Short:         short,
		Long:          long,
		Args:          cobra.ExactArgs(1),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]bool{"enabled": enabled}
			var out computer
			if err := api.Put(computersPath(sid, args[0], "enabled"), body, &out); err != nil {
				return err
			}
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), out, renderComputerToggle)
		},
	}
	addComputerSessionFlag(c, &session)
	return c
}

// ---------------- 文本渲染 ----------------

// terminalSafe 剥掉控制字符。
//
// 电脑的名字、路径、系统、版本全部由远程 daemon 上报，是外部输入，直接打进终端
// 可以用 ANSI 转义序列改写整行、也能用换行伪造出一整行不存在的输出。
//
// 只在文本渲染时清洗，--json 输出保持原值：那条路径给程序消费，要的是数据保真。
func terminalSafe(text string) string {
	// 用 unicode.IsControl 而不是自己划范围：它同时覆盖 C0（U+0000–U+001F）、
	// DEL 和 C1（U+0080–U+009F）。C1 里的 U+009B 是单字符 CSI，认它的终端上
	// 一个字符就能起一段转义序列，只挡 0x20 以下会漏掉。
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, text)
}

// daemonVersionOf 是那台电脑上 blade daemon 的版本。
//
// 服务端存的就是 daemon 上报的完整串（dev 构建带 commit），这里原样显示，
// 不在客户端另拼一套格式。
func daemonVersionOf(c computer) string {
	if strings.TrimSpace(c.DaemonVersion) == "" {
		return "未知"
	}
	return c.DaemonVersion
}

func computerPlatform(c computer) string {
	switch {
	case c.OS != "" && c.Arch != "":
		return c.OS + "/" + c.Arch
	case c.OS != "":
		return c.OS
	default:
		return "-"
	}
}

func yesNo(value bool) string {
	if value {
		return "是"
	}
	return "否"
}

func computerAvailability(c computer) string {
	if c.IsPrimary {
		return "是（主运行时）"
	}
	return yesNo(c.Enabled)
}

// humanizeSince 把时间戳说成人话。列表里"3 天前"比 ISO 时间戳好读得多。
func humanizeSince(timestamp string, now time.Time) string {
	if strings.TrimSpace(timestamp) == "" {
		return "从未"
	}
	seen, err := time.Parse(time.RFC3339, timestamp)
	if err != nil {
		return timestamp
	}
	elapsed := now.Sub(seen)
	switch {
	case elapsed < time.Minute:
		return "刚刚"
	case elapsed < time.Hour:
		return fmt.Sprintf("%d 分钟前", int(elapsed.Minutes()))
	case elapsed < 24*time.Hour:
		return fmt.Sprintf("%d 小时前", int(elapsed.Hours()))
	default:
		return fmt.Sprintf("%d 天前", int(elapsed.Hours()/24))
	}
}

// padRight 按显示宽度补齐。中文按两格算，否则中文名字会把列对不齐。
func padRight(text string, width int) string {
	pad := width - displayWidth(text)
	if pad <= 0 {
		return text
	}
	return text + strings.Repeat(" ", pad)
}

func displayWidth(text string) int {
	width := 0
	for _, r := range text {
		if r > 0x2E80 {
			width += 2
		} else {
			width++
		}
	}
	return width
}

func renderComputerList(data any) string {
	list, ok := data.(computerList)
	if !ok || len(list.Computers) == 0 {
		return "还没有连接任何电脑。在 Blade 设置页的「设备与连接」里下载并连接一台，再回来运行本命令。\n"
	}
	rows := append([]computer(nil), list.Computers...)
	// 能用的排前面，其次在线的，最后按名字——一眼先看到手边有什么。
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].Enabled != rows[j].Enabled {
			return rows[i].Enabled
		}
		if rows[i].Online != rows[j].Online {
			return rows[i].Online
		}
		return rows[i].Label < rows[j].Label
	})

	headers := []string{"名字", "在线", "本会话可用", "系统", "连接程序", "最后在线"}
	cells := make([][]string, 0, len(rows))
	now := time.Now()
	for _, row := range rows {
		cells = append(cells, []string{
			row.Label,
			yesNo(row.Online),
			computerAvailability(row),
			computerPlatform(row),
			daemonVersionOf(row),
			humanizeSince(row.LastSeenAt, now),
		})
	}

	widths := make([]int, len(headers))
	for i, header := range headers {
		widths[i] = displayWidth(header)
	}
	for _, row := range cells {
		for i, cell := range row {
			if w := displayWidth(cell); w > widths[i] {
				widths[i] = w
			}
		}
	}

	var b strings.Builder
	// 在这一个出口清洗，而不是指望每个字段都记得自己调一次——逐字段清洗必然漏。
	writeRow := func(values []string) {
		parts := make([]string, len(values))
		for i, value := range values {
			value = terminalSafe(value)
			if i == len(values)-1 {
				parts[i] = value
			} else {
				parts[i] = padRight(value, widths[i])
			}
		}
		b.WriteString(strings.TrimRight(strings.Join(parts, "  "), " "))
		b.WriteString("\n")
	}
	writeRow(headers)
	for _, row := range cells {
		writeRow(row)
	}
	return b.String()
}

func renderComputerInfo(data any) string {
	c, ok := data.(computer)
	if !ok {
		return ""
	}
	var b strings.Builder
	// 同上：在这里收口，调用方不必逐个记得清洗。
	write := func(label, value string) {
		value = terminalSafe(value)
		if strings.TrimSpace(value) == "" {
			return
		}
		b.WriteString(padRight(label, 12))
		b.WriteString(value)
		b.WriteString("\n")
	}
	write("名字", c.Label)
	write("id", c.ID)
	write("在线", yesNo(c.Online))
	write("本会话可用", computerAvailability(c))
	write("系统", computerPlatform(c))
	write("主目录", c.Home)
	write("工作目录", c.Workspace)
	if len(c.AllowedPaths) > 0 {
		write("可访问", strings.Join(c.AllowedPaths, "、"))
	}
	write("连接程序", daemonVersionOf(c))
	write("最后在线", humanizeSince(c.LastSeenAt, time.Now()))
	if c.Home != "" {
		b.WriteString("\n命令默认在主目录下执行；要去别处，传绝对路径。\n")
	}
	return b.String()
}

func renderComputerToggle(data any) string {
	c, ok := data.(computer)
	if !ok {
		return ""
	}
	label := terminalSafe(c.Label)
	if !c.Enabled {
		return fmt.Sprintf("已停用「%s」，本次会话不再能操作它。\n", label)
	}
	if !c.Online {
		return fmt.Sprintf("已启动「%s」，但它当前离线，等它连上后即可操作。\n", label)
	}
	return fmt.Sprintf("已启动「%s」，本次会话可以操作它了。\n", label)
}
