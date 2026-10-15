package cmd

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

func newCaptureCmd() *cobra.Command {
	var computer, session string
	c := &cobra.Command{
		Use: "capture", Short: "查看用户电脑上的应用窗口",
		Long: `从沙盒查看已接入电脑上的应用窗口。先用 blade remote-computer start <电脑> 为本会话启用电脑。

示例：
  blade capture --computer mac-studio list
  blade capture --computer mac-studio screenshot --name 飞书 --output /tmp/window.png
  # 用 Read 查看保存到沙盒的 PNG
  blade capture --computer mac-studio start --name 飞书 --fps 3
  blade capture --computer mac-studio status
  blade capture --computer mac-studio stop cap_xxx

screenshot 获取单张图片供智能体读取；start 向会话预览面板持续推送窗口画面，最长 10 分钟。
电脑需要授予系统屏幕录制权限。`,
	}
	c.PersistentFlags().StringVar(&computer, "computer", "", "电脑名称或 ID，来自 blade remote-computer list")
	c.PersistentFlags().StringVar(&session, "session", "", "会话 ID，默认取 "+envSessionID)
	for _, action := range []string{"list", "screenshot", "start", "status", "stop"} {
		var id, fps int
		var name, output string
		var replace bool
		sub := &cobra.Command{Use: action, Args: cobra.NoArgs}
		switch action {
		case "list":
			sub.Short = "列出可捕获窗口"
		case "screenshot":
			sub.Short = "将窗口截图保存到沙盒，供 Read 查看"
		case "start":
			sub.Short = "开始向会话预览面板推送窗口画面"
		case "status":
			sub.Short = "查看本会话正在采集的窗口"
		case "stop":
			sub.Use = "stop <stream_id>"
			sub.Args = cobra.ExactArgs(1)
			sub.Short = "停止窗口采集"
		}
		if action == "start" || action == "screenshot" {
			sub.Flags().IntVar(&id, "id", 0, "窗口 ID，来自 capture list")
			sub.Flags().StringVar(&name, "name", "", "按应用名或窗口标题选择窗口")
		}
		if action == "start" {
			sub.Flags().IntVar(&fps, "fps", 3, "每秒帧数，1 到 30")
			sub.Flags().BoolVar(&replace, "replace", false, "替换本会话对同一窗口的采集")
		}
		if action == "screenshot" {
			sub.Flags().StringVar(&output, "output", "", "保存 PNG 的沙盒路径（必填）")
		}
		sub.RunE = func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(computer) == "" {
				return client.NewInputError("请用 --computer 指定要查看的电脑")
			}
			if action == "start" || action == "screenshot" {
				if id <= 0 && strings.TrimSpace(name) == "" {
					return client.NewInputError("必须指定 --id 或 --name")
				}
			}
			if action == "start" && (fps < 1 || fps > 30) {
				return client.NewInputError("--fps 必须在 1 到 30 之间")
			}
			if action == "screenshot" && strings.TrimSpace(output) == "" {
				return client.NewInputError("请用 --output 指定保存 PNG 的沙盒路径")
			}
			command := "blade capture " + action
			if id > 0 {
				command += " --id " + strconv.Itoa(id)
			}
			if name != "" {
				command += " --name " + shellQuote(name)
			}
			if action == "start" {
				command += " --fps " + strconv.Itoa(fps)
				if replace {
					command += " --replace"
				}
			}
			for _, arg := range args {
				command += " " + shellQuote(arg)
			}
			sid, err := computerSessionID(session)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var result execResult
			if err := api.PostWithTimeout(computersPath(sid, computer, "exec"), map[string]any{
				"command": command, "timeout_sec": 30,
			}, &result, 50*time.Second); err != nil {
				return err
			}
			if result.ExitCode != 0 || result.TimedOut {
				return fmt.Errorf("窗口采集失败：%s", strings.TrimSpace(result.Output))
			}
			var data any
			if err := json.Unmarshal([]byte(result.Output), &data); err != nil {
				return fmt.Errorf("读取窗口采集结果：%w", err)
			}
			if action == "screenshot" {
				var frame struct {
					Data string `json:"data_base64"`
				}
				if err := json.Unmarshal([]byte(result.Output), &frame); err != nil {
					return err
				}
				raw, err := base64.StdEncoding.DecodeString(frame.Data)
				if err != nil || len(raw) == 0 {
					return fmt.Errorf("窗口截图没有有效图片")
				}
				path, err := filepath.Abs(output)
				if err != nil {
					return err
				}
				if err := os.WriteFile(path, raw, 0o600); err != nil {
					return err
				}
				data = map[string]any{"path": path, "mime": "image/png", "hint": "用 Read 查看此截图"}
			}
			return format.Render(cmd.OutOrStdout(), currentFormatOptions(), data, func(v any) string {
				raw, _ := json.MarshalIndent(v, "", "  ")
				return string(raw) + "\n"
			})
		}
		c.AddCommand(sub)
	}
	return c
}
