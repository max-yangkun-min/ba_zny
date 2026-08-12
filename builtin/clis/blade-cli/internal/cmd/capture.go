package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type captureWindow struct {
	ID      int    `json:"id"`
	App     string `json:"app"`
	Title   string `json:"title"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Visible bool   `json:"visible"`
}

func newCaptureCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "capture",
		Short: "捕获运行窗口画面并推送到当前会话",
		Long: `通过 daemon 本地运行时捕获应用运行窗口。

常用流程：
  blade capture list
  blade capture start --name 飞书 --fps 3
  blade capture status
  blade capture stop cap_xxx

说明：start/status/stop 需要在 daemon 运行时会话中执行。Linux/Windows 的 list 也应在 daemon
运行时会话中执行，以读取对应机器的运行窗口。start 会快速返回 stream_id，
随后 daemon 通过 WebSocket 向当前会话推送 daemon:capture_frame 事件。`,
	}
	c.AddCommand(newCaptureListCmd())
	c.AddCommand(newCaptureStartCmd())
	c.AddCommand(newCaptureStopCmd())
	c.AddCommand(newCaptureStatusCmd())
	return c
}

func newCaptureListCmd() *cobra.Command {
	var name string
	c := &cobra.Command{
		Use:   "list",
		Short: "列出可捕获的窗口",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			windows, err := listCaptureWindows()
			if err != nil {
				return err
			}
			if strings.TrimSpace(name) != "" {
				windows = filterCaptureWindows(windows, name)
			}
			return format.Render(os.Stdout, currentFormatOptions(), windows, renderCaptureWindowList)
		},
	}
	c.Flags().StringVar(&name, "name", "", "按应用名或窗口标题过滤")
	return c
}

func newCaptureStartCmd() *cobra.Command {
	var id int
	var name string
	var fps int
	var replace bool

	c := &cobra.Command{
		Use:   "start",
		Short: "开始捕获窗口并向当前会话推送画面",
		Long: `开始捕获指定窗口。该命令在 daemon 运行时会话中执行时，会快速返回 stream_id，
后台画面帧通过 daemon:capture_frame 事件推送到当前会话。`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if id <= 0 && strings.TrimSpace(name) == "" {
				return client.NewInputError("必须指定 --id 或 --name")
			}
			if fps <= 0 || fps > 30 {
				return client.NewInputError("--fps 必须在 1 到 30 之间")
			}
			return client.NewInputError(
				"capture start 需要在 daemon 运行时会话中执行；示例：blade capture start --name 飞书 --fps %d%s",
				fps,
				captureReplaceHint(replace),
			)
		},
	}
	c.Flags().IntVar(&id, "id", 0, "窗口 ID，来自 blade capture list")
	c.Flags().StringVar(&name, "name", "", "按应用名或窗口标题选择窗口，例如 飞书、Feishu、Lark")
	c.Flags().IntVar(&fps, "fps", 3, "捕获帧率，daemon 模式最大 30")
	c.Flags().BoolVar(&replace, "replace", false, "替换同一窗口已有录制流")
	return c
}

func newCaptureStopCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "stop <stream_id>",
		Short: "停止窗口捕获流",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return client.NewInputError("capture stop 需要在 daemon 运行时会话中执行；示例：blade capture stop %s", args[0])
		},
	}
}

func newCaptureStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "列出当前正在录制的窗口流",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return client.NewInputError("capture status 需要在 daemon 运行时会话中执行；示例：blade capture status")
		},
	}
}

func captureReplaceHint(replace bool) string {
	if replace {
		return " --replace"
	}
	return ""
}

func filterCaptureWindows(windows []captureWindow, query string) []captureWindow {
	needle := strings.ToLower(strings.TrimSpace(query))
	if needle == "" {
		return windows
	}
	var matches []captureWindow
	for _, window := range windows {
		haystack := strings.ToLower(window.App + " " + window.Title)
		if strings.Contains(haystack, needle) {
			matches = append(matches, window)
		}
	}
	return matches
}

func renderCaptureWindowList(data any) string {
	windows, _ := data.([]captureWindow)
	if len(windows) == 0 {
		return "未找到可捕获窗口\n"
	}
	var b strings.Builder
	for _, window := range windows {
		fmt.Fprintf(&b, "id=%d app=%s title=%s size=%dx%d pos=%d,%d\n",
			window.ID, window.App, emptyAsDash(window.Title), window.Width, window.Height, window.X, window.Y)
	}
	return b.String()
}

func emptyAsDash(value string) string {
	if strings.TrimSpace(value) == "" {
		return "-"
	}
	return value
}
