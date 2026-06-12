package cmd

import (
	"encoding/base64"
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

const browserWaitMaxSeconds = 30

type browserCommandRequest struct {
	SessionID string         `json:"session_id"`
	Action    string         `json:"action"`
	Args      map[string]any `json:"args"`
}

type browserCommandResp struct {
	OK    bool           `json:"ok"`
	Data  map[string]any `json:"data"`
	Error string         `json:"error"`
}

type browserStatusResp struct {
	Online  bool `json:"online"`
	Clients []struct {
		ClientID    string `json:"client_id"`
		ConnectedAt string `json:"connected_at"`
	} `json:"clients"`
	BoundTab *struct {
		TabID    int    `json:"tab_id"`
		ClientID string `json:"client_id"`
		URL      string `json:"url"`
		Title    string `json:"title"`
	} `json:"bound_tab"`
}

func newBrowserCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "browser",
		Short: "控制用户浏览器中绑定到当前会话的页面",
		Long: `通过用户安装的 Blade 浏览器插件控制网页。

典型流程：status 确认插件在线 → open 打开页面（自动绑定当前会话）
→ read/screenshot 感知页面 → click/type/key/scroll 操作 → 再次感知验证。
用户也可以在插件中手动把某个页面交给当前会话控制。`,
	}
	c.AddCommand(
		newBrowserStatusCmd(),
		newBrowserOpenCmd(),
		newBrowserNavigateCmd(),
		newBrowserScreenshotCmd(),
		newBrowserReadCmd(),
		newBrowserClickCmd(),
		newBrowserTypeCmd(),
		newBrowserKeyCmd(),
		newBrowserScrollCmd(),
		newBrowserWaitCmd(),
	)
	return c
}

// runBrowserCommand 统一处理：取会话 → 发指令 → 返回结果（含工具级错误）。
func runBrowserCommand(action string, args map[string]any) (*browserCommandResp, error) {
	sessionID, err := currentSessionID()
	if err != nil {
		return nil, err
	}
	cli, err := newClient()
	if err != nil {
		return nil, err
	}
	if args == nil {
		args = map[string]any{}
	}
	var resp browserCommandResp
	if err := cli.Post(
		"/api/browser/command",
		browserCommandRequest{SessionID: sessionID, Action: action, Args: args},
		&resp,
	); err != nil {
		return nil, err
	}
	if !resp.OK {
		return nil, client.NewInputError("页面操作失败：%s", resp.Error)
	}
	return &resp, nil
}

func newBrowserStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "查看插件连接状态与当前会话绑定的页面",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp browserStatusResp
			if err := cli.Get("/api/browser/status", map[string]string{"session_id": sessionID}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderBrowserStatus)
		},
	}
}

func renderBrowserStatus(data any) string {
	resp, ok := data.(browserStatusResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	if !resp.Online {
		b.WriteString("浏览器插件：未连接\n")
		b.WriteString("请提示用户安装 Blade 浏览器插件（设置页「高级」区域下载），并在插件中填入 API key 连接。\n")
		return b.String()
	}
	fmt.Fprintf(&b, "浏览器插件：已连接（%d 个实例）\n", len(resp.Clients))
	if resp.BoundTab == nil {
		b.WriteString("当前会话未绑定页面。用 open <url> 打开新页面，或请用户在插件中把页面交给本会话。\n")
	} else {
		desc := resp.BoundTab.Title
		if resp.BoundTab.URL != "" {
			if desc != "" {
				desc += " — "
			}
			desc += resp.BoundTab.URL
		}
		if desc == "" {
			desc = fmt.Sprintf("tab %d", resp.BoundTab.TabID)
		}
		fmt.Fprintf(&b, "已绑定页面：%s（插件实例 %s）\n", desc, resp.BoundTab.ClientID)
	}
	return b.String()
}

func newBrowserOpenCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "open <url>",
		Short: "在用户浏览器打开新页面并绑定到当前会话",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			resp, err := runBrowserCommand("open", map[string]any{"url": args[0]})
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "页面已打开并绑定到当前会话。用 read 或 screenshot 查看页面内容。\n"
			})
		},
	}
}

func newBrowserNavigateCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "navigate <url>",
		Short: "让已绑定页面跳转到新地址",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			resp, err := runBrowserCommand("navigate", map[string]any{"url": args[0]})
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "页面已跳转。用 read 或 screenshot 查看最新内容。\n"
			})
		},
	}
}

func newBrowserScreenshotCmd() *cobra.Command {
	var outPath string
	c := &cobra.Command{
		Use:   "screenshot",
		Short: "截取已绑定页面的屏幕截图，保存为 PNG 文件",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resp, err := runBrowserCommand("screenshot", nil)
			if err != nil {
				return err
			}
			image, _ := resp.Data["image"].(string)
			if image == "" {
				return client.NewInputError("插件未返回截图数据")
			}
			raw, err := base64.StdEncoding.DecodeString(image)
			if err != nil {
				return client.NewInputError("截图数据解码失败：%v", err)
			}
			path := outPath
			if path == "" {
				path = filepath.Join("browser-screenshots",
					fmt.Sprintf("shot-%s.png", time.Now().Format("150405")))
			}
			if dir := filepath.Dir(path); dir != "." {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					return fmt.Errorf("创建截图目录失败: %w", err)
				}
			}
			if err := os.WriteFile(path, raw, 0o644); err != nil {
				return fmt.Errorf("写入截图文件失败: %w", err)
			}
			fmt.Fprintf(os.Stdout, "截图已保存：%s\n用 Read 工具查看该图片。\n", path)
			return nil
		},
	}
	c.Flags().StringVarP(&outPath, "output", "o", "", "截图保存路径（默认 ./browser-screenshots/shot-<时间>.png）")
	return c
}

func newBrowserReadCmd() *cobra.Command {
	var filter string
	var maxChars int
	c := &cobra.Command{
		Use:   "read",
		Short: "读取已绑定页面的结构（带 ref 标注，供 click/type 引用）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{"filter": filter}
			if maxChars > 0 {
				cmdArgs["maxChars"] = maxChars
			}
			resp, err := runBrowserCommand("read", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserRead)
		},
	}
	c.Flags().StringVar(&filter, "filter", "interactive", "节点过滤：interactive（默认，仅可交互元素）或 all")
	c.Flags().IntVar(&maxChars, "max-chars", 0, "输出字符上限（超出截断并标注）")
	return c
}

func renderBrowserRead(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if content, ok := payload["pageContent"].(string); ok {
		if !strings.HasSuffix(content, "\n") {
			content += "\n"
		}
		return content
	}
	return fmt.Sprintf("%v\n", payload)
}

func newBrowserClickCmd() *cobra.Command {
	var ref string
	var x, y int
	c := &cobra.Command{
		Use:   "click",
		Short: "点击页面元素（--ref 引用 read 输出的元素，或 --x/--y 坐标）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			if ref != "" {
				cmdArgs["ref"] = ref
			} else if cmd.Flags().Changed("x") && cmd.Flags().Changed("y") {
				cmdArgs["x"] = x
				cmdArgs["y"] = y
			} else {
				return client.NewInputError("click 需要 --ref，或同时提供 --x 和 --y")
			}
			resp, err := runBrowserCommand("click", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "已点击。用 read 或 screenshot 确认页面变化。\n"
			})
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "元素引用（read 输出中的 ref_xxx）")
	c.Flags().IntVar(&x, "x", 0, "点击横坐标")
	c.Flags().IntVar(&y, "y", 0, "点击纵坐标")
	return c
}

func newBrowserTypeCmd() *cobra.Command {
	var ref, text string
	var clearFirst bool
	c := &cobra.Command{
		Use:   "type",
		Short: "向输入框输入文字",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if text == "" {
				return client.NewInputError("type 需要 --text")
			}
			cmdArgs := map[string]any{"text": text, "clearFirst": clearFirst}
			if ref != "" {
				cmdArgs["ref"] = ref
			}
			resp, err := runBrowserCommand("type", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "已输入。用 read 或 screenshot 确认输入结果。\n"
			})
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "元素引用（read 输出中的 ref_xxx；缺省时输入到当前聚焦元素）")
	c.Flags().StringVar(&text, "text", "", "要输入的文字")
	c.Flags().BoolVar(&clearFirst, "clear", false, "输入前清空原有内容")
	return c
}

func newBrowserKeyCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "key <按键>",
		Short: "按下键盘按键（如 Enter、Tab、Escape、ArrowDown）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			resp, err := runBrowserCommand("key", map[string]any{"key": args[0]})
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "已按键。用 read 或 screenshot 确认页面变化。\n"
			})
		},
	}
}

func newBrowserScrollCmd() *cobra.Command {
	var ref string
	var dy int
	c := &cobra.Command{
		Use:   "scroll",
		Short: "滚动页面（--ref 滚动到元素，或 --dy 像素值）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			if ref != "" {
				cmdArgs["ref"] = ref
			} else {
				cmdArgs["pixels"] = dy
			}
			resp, err := runBrowserCommand("scroll", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "已滚动。用 read 或 screenshot 查看新内容。\n"
			})
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "滚动到该元素（read 输出中的 ref_xxx）")
	c.Flags().IntVar(&dy, "dy", 300, "向下滚动的像素值（负数向上）")
	return c
}

func newBrowserWaitCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "wait <秒数>",
		Short: "等待页面加载（本地等待，不超过 30 秒）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			seconds, err := strconv.ParseFloat(args[0], 64)
			if err != nil || seconds <= 0 {
				return client.NewInputError("等待秒数必须是正数")
			}
			if seconds > browserWaitMaxSeconds {
				seconds = browserWaitMaxSeconds
			}
			time.Sleep(time.Duration(seconds * float64(time.Second)))
			fmt.Fprintf(os.Stdout, "已等待 %.1f 秒。\n", seconds)
			return nil
		},
	}
}
