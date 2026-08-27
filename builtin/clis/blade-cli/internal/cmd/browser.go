package cmd

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const browserWaitMaxSeconds = 30
const bladeToolDescriptionEnv = "BLADE_TOOL_DESCRIPTION"
const browserLastScreenshotMetadataPath = ".blade/browser-last-screenshot.json"

type browserCommandRequest struct {
	SessionID string         `json:"session_id"`
	Action    string         `json:"action"`
	Args      map[string]any `json:"args"`
}

type browserCommandResp struct {
	OK    bool           `json:"ok"`
	Data  map[string]any `json:"data"`
	Error string         `json:"error"`
	Code  string         `json:"code"`
}

type browserScreenshotMetadata struct {
	ScreenshotWidth  float64 `json:"screenshot_width"`
	ScreenshotHeight float64 `json:"screenshot_height"`
	DisplayedWidth   float64 `json:"displayed_width,omitempty"`
	DisplayedHeight  float64 `json:"displayed_height,omitempty"`
	ViewportWidth    float64 `json:"viewport_width"`
	ViewportHeight   float64 `json:"viewport_height"`
	DevicePixelRatio float64 `json:"device_pixel_ratio,omitempty"`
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
用户也可以在插件中手动把某个页面交给当前会话控制。

参数约定：
- 命令格式为 blade browser <command> [参数]；首次使用子命令前先运行 blade browser <command> --help，不要猜测或混用参数名。
- read 返回的 ref 是完整元素引用，必须原样传给后续命令，例如 ref_12，不能简写为 12。
- 参数名和参数值分开传递；文本、选项、路径等值包含空格时使用引号。

通用示例：
  blade browser read --filter all
  blade browser <command> --help
  blade browser fill --ref ref_12 --text "示例内容"`,
	}
	c.SetFlagErrorFunc(browserFlagError)
	c.AddCommand(
		newBrowserStatusCmd(),
		newBrowserOpenCmd(),
		newBrowserNavigateCmd(),
		newBrowserScreenshotCmd(),
		newBrowserReadCmd(),
		newBrowserClickCmd(),
		newBrowserDragCmd(),
		newBrowserEvaluateCmd(),
		newBrowserIntentCmd(),
		newBrowserSelectCmd(),
		newBrowserFillCmd(),
		newBrowserClearCmd(),
		newBrowserUploadCmd(),
		newBrowserChooseCmd(),
		newBrowserTypeCmd(),
		newBrowserKeyCmd(),
		newBrowserScrollCmd(),
		newBrowserWaitCmd(),
	)
	return c
}

func browserFlagError(cmd *cobra.Command, err error) error {
	message := err.Error()
	name := cmd.Name()
	switch {
	case name == "open" && strings.Contains(message, "unknown flag: --url"):
		return client.NewInputError("%s\n正确写法：blade browser open <url>，例如 blade browser open \"http://localhost:5179/apps/vue-element-plus/\"", message)
	case name == "select" && strings.Contains(message, "unknown flag: --text"):
		return client.NewInputError("%s\n正确写法：blade browser select --ref <ref> --option \"选项文本\"", message)
	case name == "upload" && strings.Contains(message, "unknown flag: --file"):
		return client.NewInputError("%s\n正确写法：blade browser upload --ref <file-input-ref> --path \"C:\\work\\blade agent\\test.txt\"；用户给 Windows 路径时原样传递。", message)
	case name == "drag" && (strings.Contains(message, "unknown flag: --from-ref") ||
		strings.Contains(message, "unknown flag: --to-ref") ||
		strings.Contains(message, "unknown flag: --item-ref") ||
		strings.Contains(message, "unknown flag: --before-ref") ||
		strings.Contains(message, "unknown flag: --after-ref") ||
		strings.Contains(message, "unknown flag: --handle-ref")):
		return client.NewInputError("%s\n正确写法：blade browser drag --from-x <x> --from-y <y> --to-x <x> --to-y <y>。drag 不接受 ref 参数。", message)
	}
	return err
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
	ensureBrowserDescription(action, args)
	var resp browserCommandResp
	if err := cli.Post(
		"/api/browser/command",
		browserCommandRequest{SessionID: sessionID, Action: action, Args: args},
		&resp,
	); err != nil {
		if browserErr := browserHTTPError(err); browserErr != nil {
			return nil, browserErr
		}
		return nil, err
	}
	if !resp.OK {
		return nil, client.NewInputError("页面操作失败：%s", browserErrorMessage(resp.Code, resp.Error))
	}
	return &resp, nil
}

func getBrowserStatus(sessionID string) (*browserStatusResp, error) {
	cli, err := newClient()
	if err != nil {
		return nil, err
	}
	var resp browserStatusResp
	if err := cli.Get("/api/browser/status", map[string]string{"session_id": sessionID}, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func browserHTTPError(err error) error {
	typed := client.AsTypedError(err)
	if typed == nil {
		return nil
	}
	code, message := parseBrowserErrorDetail(typed.Message)
	if code == "" {
		return nil
	}
	return &client.Error{
		Kind:    typed.Kind,
		Status:  typed.Status,
		Message: "页面操作失败：" + browserErrorMessage(code, message),
	}
}

func parseBrowserErrorDetail(message string) (string, string) {
	start := strings.Index(message, "{")
	end := strings.LastIndex(message, "}")
	if start < 0 || end < start {
		return "", ""
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(message[start:end+1]), &payload); err != nil {
		return "", ""
	}
	if detail, ok := payload["detail"].(map[string]any); ok {
		payload = detail
	}
	code, _ := payload["code"].(string)
	detailMessage, _ := payload["message"].(string)
	if detailMessage == "" {
		detailMessage, _ = payload["error"].(string)
	}
	return strings.TrimSpace(code), strings.TrimSpace(detailMessage)
}

func browserErrorMessage(code string, message string) string {
	message = strings.TrimSpace(message)
	if message == "" {
		message = "未知错误"
	}
	hint := browserErrorHint(code, message)
	if hint == "" {
		return message
	}
	return fmt.Sprintf("%s\n建议：%s", message, hint)
}

func browserErrorHint(code string, message string) string {
	switch code {
	case "extension_offline":
		return "请用户连接 Blade 浏览器插件后再继续；插件未连接时不要重复操作页面。"
	case "no_bound_tab":
		return "先用 blade browser open <url> 打开并绑定页面，或请用户在插件中把页面交给本会话。"
	case "stopped_by_user":
		return "用户已收回控制权，停止重试并询问用户是否继续。"
	case "tab_closed":
		return "绑定页面已关闭；如用户仍要继续，可重新 open 目标页面。"
	case "binding_changed":
		return "绑定页面已变化，先运行 status/read 确认当前页面。"
	case "command_timeout":
		return "先 wait 后 screenshot 或 read 判断页面是否卡住，不要盲目重复点击；如果刚点击后出现浏览器原生确认框，需要用户手动确认，或后续使用原生弹窗专项能力处理。"
	case "element_not_found":
		return "元素引用可能已失效，重新 read 获取最新 ref。"
	case "element_not_visible", "element_not_clickable":
		return "元素当前不可见或不可点击，ref 可能已过期；重新全量 read 获取最新页面状态，不要继续点击旧 ref。"
	case "frame_not_found":
		return "iframe 引用可能已失效，重新执行全量 read 获取最新 frame_<id>。"
	case "option_not_found":
		return "重新 read 查看可用选项；如果页面显示 value，可改用 --value 或 --index 精确选择。"
	case "not_selectable":
		return "目标元素不是可选择控件，重新 read 选择下拉框、组合框或选项列表的 ref。"
	case "ambiguous_option":
		return "匹配到多个候选，请使用更完整的选项文本，或改用 --ref / --index 精确选择。"
	case "not_fillable", "not_text_input":
		return "目标元素不是可填写输入框，重新 read 选择 input、textarea 或编辑器区域的 ref。"
	case "not_file_input":
		return "目标不是文件输入控件；先 read 找到 upload_summary 中 type=file_input 的 ref，再使用 upload。"
	case "file_not_found":
		return "请提供明确存在的本地文件路径，不要使用目录、通配符或原生文件选择框。"
	case "permission_denied":
		return "文件路径不可访问或不在允许范围内；请让用户确认可上传的具体文件路径。"
	case "native_dialog_not_supported":
		return "user-browser 不操作系统原生文件选择框；请改用 upload --ref <file-input-ref> --path <path>。"
	case "blade_control_overlay":
		return "该目标属于 user-browser 自身控制层，不是网页业务元素；重新 read 选择业务页面中的 ref。"
	case "element_obscured_by_control_ui":
		return "目标疑似被 user-browser 控制层遮挡；重新 read 获取 fresh ref 后再点击，不要认定为用户主动停止。"
	case "drag_requires_coordinates":
		return "drag 只支持坐标拖动；先 read 获取 rect/drop_before_point/drop_after_point，再使用 --from-x --from-y --to-x --to-y。"
	}
	lower := strings.ToLower(message)
	if strings.Contains(lower, "element") && strings.Contains(lower, "not found") {
		return "元素引用可能已失效，重新 read 获取最新 ref。"
	}
	return ""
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
			resp, err := getBrowserStatus(sessionID)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), *resp, renderBrowserStatus)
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
		b.WriteString("请提示用户安装 Blade 浏览器插件（设置页「设备与连接」区域下载），并在插件中填入 API key 连接。\n")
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
	var forceNew bool
	var description string
	c := &cobra.Command{
		Use:   "open <url>",
		Short: "在用户浏览器打开新页面并绑定到当前会话",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			targetURL := args[0]
			if !forceNew {
				sessionID, err := currentSessionID()
				if err != nil {
					return err
				}
				status, err := getBrowserStatus(sessionID)
				if err != nil {
					return err
				}
				if status.BoundTab != nil && sameBrowserURL(status.BoundTab.URL, targetURL) {
					fmt.Fprint(os.Stdout, "当前会话已绑定该页面，未重新打开，也未重置页面状态。继续当前任务时用 read 或 screenshot 查看现状；如需强制新开页面，请使用 --new。\n")
					return nil
				}
			}
			cmdArgs := map[string]any{"url": args[0]}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("open", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "页面已打开并绑定到当前会话。用 read 或 screenshot 查看页面内容。\n"
			})
		},
	}
	c.SetFlagErrorFunc(browserFlagError)
	c.Flags().BoolVar(&forceNew, "new", false, "即使当前会话已绑定同一 URL，也强制新开页面")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func sameBrowserURL(left string, right string) bool {
	normalize := func(value string) string {
		value = strings.TrimSpace(value)
		value = strings.TrimRight(value, "/")
		return value
	}
	return normalize(left) != "" && normalize(left) == normalize(right)
}

func newBrowserNavigateCmd() *cobra.Command {
	var description string
	c := &cobra.Command{
		Use:   "navigate <url>",
		Short: "让已绑定页面跳转到新地址",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{"url": args[0]}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("navigate", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "页面已跳转。用 read 或 screenshot 查看最新内容。\n"
			})
		},
	}
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserScreenshotCmd() *cobra.Command {
	var outPath string
	var includeControlUI bool
	var description string
	c := &cobra.Command{
		Use:   "screenshot",
		Short: "截取已绑定页面的屏幕截图，保存为 PNG 文件",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			if includeControlUI {
				cmdArgs["include_control_ui"] = true
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("screenshot", cmdArgs)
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
			if err := saveBrowserScreenshotMetadata(resp.Data); err != nil {
				return err
			}
			fmt.Fprintf(os.Stdout, "截图已保存：%s\n用 Read 工具查看该图片。\n", path)
			fmt.Fprint(os.Stdout, renderBrowserScreenshotCoordinateHint(resp.Data))
			return nil
		},
	}
	c.Flags().StringVarP(&outPath, "output", "o", "", "截图保存路径（默认 ./browser-screenshots/shot-<时间>.png）")
	c.Flags().BoolVar(&includeControlUI, "include-control-ui", false, "截图中包含 user-browser 自身控制层")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserReadCmd() *cobra.Command {
	var filter string
	var maxChars int
	var iframe string
	var ref string
	var description string
	c := &cobra.Command{
		Use:   "read",
		Short: "读取已绑定页面的结构（带 ref 标注，供 click/type 引用）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{"filter": filter}
			if maxChars > 0 {
				cmdArgs["maxChars"] = maxChars
			}
			if strings.TrimSpace(iframe) != "" {
				frameID, err := parseBrowserFrameID(iframe)
				if err != nil {
					return err
				}
				cmdArgs["frameId"] = frameID
			}
			if strings.TrimSpace(ref) != "" {
				if frameID, innerRef, ok := parseBrowserFrameRef(ref); ok {
					if existing, ok := cmdArgs["frameId"].(int); ok && existing != frameID {
						return client.NewInputError("--iframe 与 --ref 中的 frame 不一致")
					}
					cmdArgs["frameId"] = frameID
					cmdArgs["refId"] = innerRef
				} else {
					cmdArgs["refId"] = ref
				}
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("read", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserRead)
		},
	}
	c.Flags().StringVar(&filter, "filter", "interactive", "节点过滤：interactive（默认，仅可交互元素）或 all")
	c.Flags().IntVar(&maxChars, "max-chars", 0, "输出字符上限（超出截断并标注）")
	c.Flags().StringVar(&iframe, "iframe", "", "只读取指定 iframe（如 frame_18）")
	c.Flags().StringVar(&ref, "ref", "", "只读取指定元素子树（如 ref_12 或 frame_18:ref_3）")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

var browserFramePattern = regexp.MustCompile(`^frame_(\d+)$`)
var browserFrameRefPattern = regexp.MustCompile(`^frame_(\d+):(ref_\d+)$`)

func parseBrowserFrameID(value string) (int, error) {
	match := browserFramePattern.FindStringSubmatch(strings.TrimSpace(value))
	if match == nil {
		return 0, client.NewInputError("--iframe 需要形如 frame_<id>")
	}
	id, err := strconv.Atoi(match[1])
	if err != nil {
		return 0, client.NewInputError("--iframe 需要形如 frame_<id>")
	}
	return id, nil
}

func parseBrowserFrameRef(value string) (int, string, bool) {
	match := browserFrameRefPattern.FindStringSubmatch(strings.TrimSpace(value))
	if match == nil {
		return 0, "", false
	}
	id, err := strconv.Atoi(match[1])
	if err != nil {
		return 0, "", false
	}
	return id, match[2], true
}

func renderBrowserRead(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	title, _ := payload["title"].(string)
	url, _ := payload["url"].(string)
	if title != "" {
		fmt.Fprintf(&b, "页面：%s\n", title)
	}
	if url != "" {
		fmt.Fprintf(&b, "地址：%s\n", url)
	}
	if summary, ok := payload["summary"].(map[string]any); ok {
		if line := renderBrowserReadSummary(summary); line != "" {
			fmt.Fprintf(&b, "状态：%s\n", line)
		}
	}
	if b.Len() > 0 {
		b.WriteString("\n")
	}
	if content, ok := payload["pageContent"].(string); ok {
		if !strings.HasSuffix(content, "\n") {
			content += "\n"
		}
		b.WriteString(content)
		if strings.Contains(content, "overlay_summary") {
			b.WriteString("提示：浮层 ref 仅对当前页面状态有效；点击、输入、滚动或浮层刷新后请重新 read。\n")
		}
	} else {
		fmt.Fprintf(&b, "%v\n", payload)
	}
	if truncated, _ := payload["truncated"].(bool); truncated {
		b.WriteString("\n提示：页面内容已截断；可增大 --max-chars、使用 screenshot，或先操作已显示的关键控件。\n")
	}
	if hint, _ := payload["hint"].(string); strings.TrimSpace(hint) != "" {
		fmt.Fprintf(&b, "提示：%s\n", strings.TrimSpace(hint))
	}
	return b.String()
}

func renderBrowserReadSummary(summary map[string]any) string {
	parts := []string{}
	if count, ok := summary["interactive_count"]; ok {
		parts = append(parts, fmt.Sprintf("可交互元素 %s 个", formatSummaryNumber(count)))
	}
	if overlayCount, ok := summary["overlay_count"]; ok && formatSummaryNumber(overlayCount) != "0" {
		kind, _ := summary["active_overlay_kind"].(string)
		if strings.TrimSpace(kind) != "" {
			parts = append(parts, "检测到当前浮层："+strings.TrimSpace(kind))
		} else {
			parts = append(parts, "检测到当前浮层")
		}
	}
	if hasDialog, _ := summary["has_dialog"].(bool); hasDialog {
		dialogTitle := ""
		if popupSummary, ok := summary["popup_summary"].(map[string]any); ok {
			dialogTitle = strings.TrimSpace(fmt.Sprint(popupSummary["visible_dialog_title"]))
			if dialogTitle == "<nil>" {
				dialogTitle = ""
			}
		}
		if dialogTitle != "" {
			parts = append(parts, "检测到弹窗："+dialogTitle)
		} else {
			parts = append(parts, "检测到弹窗")
		}
	}
	if hasControlPopup, _ := summary["has_control_popup"].(bool); hasControlPopup {
		popupType, _ := summary["active_popup_type"].(string)
		if strings.TrimSpace(popupType) == "date_picker" {
			parts = append(parts, "检测到日期选择面板")
		} else {
			parts = append(parts, "检测到控件浮层")
		}
	}
	if hasIframe, _ := summary["has_iframe"].(bool); hasIframe {
		parts = append(parts, "检测到 iframe")
	}
	if activeRegion, _ := summary["active_region"].(string); strings.TrimSpace(activeRegion) != "" {
		parts = append(parts, "当前区域："+strings.TrimSpace(activeRegion))
	}
	if focused, ok := summary["focused_editable"].(map[string]any); ok {
		label := strings.TrimSpace(fmt.Sprint(focused["label"]))
		role := strings.TrimSpace(fmt.Sprint(focused["role"]))
		if label == "<nil>" {
			label = ""
		}
		if role == "<nil>" {
			role = ""
		}
		if label != "" {
			parts = append(parts, "当前输入焦点："+label)
		} else if role != "" {
			parts = append(parts, "当前输入焦点："+role)
		}
	}
	if hasContentAbove, _ := summary["has_content_above"].(bool); hasContentAbove {
		parts = append(parts, "页面上方还有内容")
	}
	if hasContentBelow, _ := summary["has_content_below"].(bool); hasContentBelow {
		parts = append(parts, "页面下方还有内容")
	}
	if pageBusy, _ := summary["page_busy"].(bool); pageBusy {
		parts = append(parts, "页面有生成/处理中信号")
	}
	if inputReady, _ := summary["input_ready"].(bool); inputReady {
		parts = append(parts, "页面可输入或可选择")
	}
	if question, _ := summary["latest_question"].(string); strings.TrimSpace(question) != "" {
		parts = append(parts, "最近问题："+strings.TrimSpace(question))
	}
	if options, ok := summary["visible_options"].([]any); ok && len(options) > 0 {
		parts = append(parts, "可见选项："+formatSummaryStringList(options, 5))
	}
	return strings.Join(parts, "；")
}

func formatSummaryNumber(value any) string {
	switch typed := value.(type) {
	case float64:
		return strconv.Itoa(int(typed))
	case int:
		return strconv.Itoa(typed)
	case int64:
		return strconv.FormatInt(typed, 10)
	default:
		return fmt.Sprint(value)
	}
}

func formatSummaryStringList(values []any, limit int) string {
	parts := []string{}
	for _, value := range values {
		text := strings.TrimSpace(fmt.Sprint(value))
		if text == "" {
			continue
		}
		parts = append(parts, text)
		if len(parts) >= limit {
			break
		}
	}
	return strings.Join(parts, " / ")
}

func renderBrowserScreenshotCoordinateHint(data map[string]any) string {
	displayedWidth := formatSummaryNumber(data["displayed_width"])
	displayedHeight := formatSummaryNumber(data["displayed_height"])
	viewportWidth := formatSummaryNumber(data["viewport_width"])
	viewportHeight := formatSummaryNumber(data["viewport_height"])
	if viewportWidth == "<nil>" || viewportHeight == "<nil>" {
		return ""
	}
	if displayedWidth == "<nil>" || displayedHeight == "<nil>" {
		return "截图坐标：读图上像素坐标后，用 blade browser click --x/--y --screenshot-coordinates --expect-text 点击，CLI 会换算为 viewport 坐标。优先用 read → click --ref。\n"
	}
	return fmt.Sprintf(
		"截图坐标：读图上像素坐标后，用 blade browser click --x/--y --screenshot-coordinates --expect-text 点击，CLI 会用截图元数据换算为 viewport 坐标。\n本次图片显示尺寸：%sx%s（与 Read 看到的一致）；viewport：%sx%s。优先用 read → click --ref；截图坐标用于无语义控件（canvas 等）。\n",
		displayedWidth,
		displayedHeight,
		viewportWidth,
		viewportHeight,
	)
}

func saveBrowserScreenshotMetadata(data map[string]any) error {
	meta, ok := browserScreenshotMetadataFromData(data)
	if !ok {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(browserLastScreenshotMetadataPath), 0o755); err != nil {
		return fmt.Errorf("保存截图坐标元数据失败: %w", err)
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return fmt.Errorf("保存截图坐标元数据失败: %w", err)
	}
	if err := os.WriteFile(browserLastScreenshotMetadataPath, raw, 0o644); err != nil {
		return fmt.Errorf("保存截图坐标元数据失败: %w", err)
	}
	return nil
}

func browserScreenshotMetadataFromData(data map[string]any) (browserScreenshotMetadata, bool) {
	screenshotWidth, ok1 := browserNumber(data["screenshot_width"])
	screenshotHeight, ok2 := browserNumber(data["screenshot_height"])
	viewportWidth, ok3 := browserNumber(data["viewport_width"])
	viewportHeight, ok4 := browserNumber(data["viewport_height"])
	if !ok1 || !ok2 || !ok3 || !ok4 || screenshotWidth <= 0 || screenshotHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0 {
		return browserScreenshotMetadata{}, false
	}
	dpr, _ := browserNumber(data["device_pixel_ratio"])
	displayedWidth, _ := browserNumber(data["displayed_width"])
	displayedHeight, _ := browserNumber(data["displayed_height"])
	return browserScreenshotMetadata{
		ScreenshotWidth:  screenshotWidth,
		ScreenshotHeight: screenshotHeight,
		DisplayedWidth:   displayedWidth,
		DisplayedHeight:  displayedHeight,
		ViewportWidth:    viewportWidth,
		ViewportHeight:   viewportHeight,
		DevicePixelRatio: dpr,
	}, true
}

func browserNumber(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case float32:
		return float64(typed), true
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	case json.Number:
		parsed, err := typed.Float64()
		return parsed, err == nil
	case string:
		parsed, err := strconv.ParseFloat(strings.TrimSpace(typed), 64)
		return parsed, err == nil
	default:
		return 0, false
	}
}

func renderBrowserClick(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return "已点击。用 read 或 screenshot 确认页面变化。\n"
	}
	hit, _ := payload["hit"].(map[string]any)
	if len(hit) == 0 {
		return "已点击。用 read 或 screenshot 确认页面变化。\n"
	}
	tag := strings.TrimSpace(fmt.Sprint(hit["tag"]))
	if tag == "" || tag == "<nil>" {
		tag = "element"
	}
	text := strings.TrimSpace(fmt.Sprint(hit["text"]))
	rect := strings.TrimSpace(fmt.Sprint(hit["rect"]))
	label := tag
	if text != "" && text != "<nil>" {
		label += fmt.Sprintf(" %q", text)
	}
	if rect != "" && rect != "<nil>" {
		label += " rect=\"" + rect + "\""
	}
	return fmt.Sprintf("已点击。命中元素：%s。用 read 或 screenshot 确认页面变化。\n", label)
}

func addBrowserDescription(args map[string]any, description string) {
	if text := strings.TrimSpace(description); text != "" {
		args["description"] = text
	}
}

func ensureBrowserDescription(action string, args map[string]any) {
	if action == "intent" {
		return
	}
	if text := strings.TrimSpace(fmt.Sprint(args["description"])); text != "" && text != "<nil>" {
		return
	}
	if text := strings.TrimSpace(os.Getenv(bladeToolDescriptionEnv)); text != "" {
		args["description"] = text
		return
	}
	if text := defaultBrowserDescription(action, args); text != "" {
		args["description"] = text
	}
}

func browserWaitIntent(description string) string {
	if text := strings.TrimSpace(description); text != "" {
		return text
	}
	if text := strings.TrimSpace(os.Getenv(bladeToolDescriptionEnv)); text != "" {
		return text
	}
	return "等待页面稳定"
}

func defaultBrowserDescription(action string, args map[string]any) string {
	switch action {
	case "open":
		return "打开页面"
	case "navigate":
		return "跳转页面"
	case "screenshot":
		return "截图查看页面"
	case "read":
		return "读取页面"
	case "click":
		return "点击页面元素"
	case "drag":
		return "拖动页面元素"
	case "evaluate":
		return "执行用户指定的网页脚本"
	case "select":
		if option := strings.TrimSpace(fmt.Sprint(args["option"])); option != "" && option != "<nil>" {
			return "选择" + option
		}
		if value := strings.TrimSpace(fmt.Sprint(args["value"])); value != "" && value != "<nil>" {
			return "选择" + value
		}
		return "选择选项"
	case "fill":
		if text, ok := args["text"].(string); ok && text == "" {
			return "清空输入框"
		}
		return "填写输入框"
	case "upload":
		if path := strings.TrimSpace(fmt.Sprint(args["path"])); path != "" && path != "<nil>" {
			name := filepath.Base(path)
			if name != "." && name != string(filepath.Separator) {
				return "上传" + name
			}
		}
		return "上传文件"
	case "choose":
		if option := strings.TrimSpace(fmt.Sprint(args["option"])); option != "" && option != "<nil>" {
			return "选择" + option
		}
		return "选择页面选项"
	case "type":
		return "输入文字"
	case "key":
		if key := strings.TrimSpace(fmt.Sprint(args["key"])); key != "" && key != "<nil>" {
			return "按 " + key
		}
		return "按键"
	case "scroll":
		return "滚动页面"
	}
	return ""
}

func newBrowserClickCmd() *cobra.Command {
	var ref string
	var x, y int
	var fromImageWidth, fromImageHeight int
	var expectedText string
	var allowUnknownTarget bool
	var screenshotCoordinates bool
	var description string
	c := &cobra.Command{
		Use:   "click",
		Short: "点击页面元素（--ref 引用 read 输出的元素，或 --x/--y 坐标）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			if ref != "" {
				cmdArgs["ref"] = ref
			} else if cmd.Flags().Changed("x") && cmd.Flags().Changed("y") {
				if err := validateBrowserCoordinateClick(expectedText, allowUnknownTarget); err != nil {
					return err
				}
				clickX, clickY, err := browserClickCoordinatesFromFlags(x, y, fromImageWidth, fromImageHeight, screenshotCoordinates)
				if err != nil {
					return err
				}
				cmdArgs["x"] = clickX
				cmdArgs["y"] = clickY
			} else {
				return client.NewInputError("click 需要 --ref，或同时提供 --x 和 --y")
			}
			if strings.TrimSpace(expectedText) != "" {
				cmdArgs["expected_text"] = strings.TrimSpace(expectedText)
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("click", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserClick)
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "元素引用（read 输出中的 ref_xxx）")
	c.Flags().IntVar(&x, "x", 0, "点击横坐标")
	c.Flags().IntVar(&y, "y", 0, "点击纵坐标")
	c.Flags().IntVar(&fromImageWidth, "from-image-width", 0, "手动覆盖截图显示宽度（会启用截图坐标换算）")
	c.Flags().IntVar(&fromImageHeight, "from-image-height", 0, "手动覆盖截图显示高度（会启用截图坐标换算）")
	c.Flags().StringVar(&expectedText, "expect-text", "", "坐标点击前要求命中元素或最近可点击元素包含该文本")
	c.Flags().BoolVar(&allowUnknownTarget, "allow-unknown-target", false, "显式允许没有目标文本的坐标点击；仅用于无法提供业务文本的低风险目标")
	c.Flags().BoolVar(&screenshotCoordinates, "screenshot-coordinates", false, "x/y 来自最近一次截图；使用截图元数据换算为 viewport 坐标")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func validateBrowserCoordinateClick(expectedText string, allowUnknownTarget bool) error {
	if strings.TrimSpace(expectedText) == "" && !allowUnknownTarget {
		return client.NewInputError("坐标点击需要 --expect-text <目标文字>，让插件在点击前校验命中目标；如果确实没有可描述目标，才显式使用 --allow-unknown-target")
	}
	return nil
}

// browserClickCoordinatesFromFlags 把 click --x/--y 换算为 viewport CSS pixel 坐标。
//   - 默认：x/y 是 viewport CSS pixel（如 read 输出的 rect/point），不受历史截图状态影响。
//   - --screenshot-coordinates：x/y 来自最近截图，按 displayed 尺寸换算为 viewport。
//   - --from-image-*：显式启用截图坐标换算，并手动覆盖截图显示尺寸。
func browserClickCoordinatesFromFlags(x, y, fromImageWidth, fromImageHeight int, screenshotCoordinates bool) (int, int, error) {
	hasImageWidth := fromImageWidth > 0
	hasImageHeight := fromImageHeight > 0
	if hasImageWidth != hasImageHeight {
		return 0, 0, client.NewInputError("--from-image-width 和 --from-image-height 必须同时提供")
	}
	if !screenshotCoordinates && !hasImageWidth {
		return x, y, nil
	}
	raw, err := os.ReadFile(browserLastScreenshotMetadataPath)
	if err != nil {
		return 0, 0, client.NewInputError("缺少最近截图坐标元数据；请先运行 blade browser screenshot，再使用 --screenshot-coordinates")
	}
	var meta browserScreenshotMetadata
	if err := json.Unmarshal(raw, &meta); err != nil {
		return 0, 0, client.NewInputError("最近截图坐标元数据不可读；请重新运行 blade browser screenshot")
	}
	if meta.ViewportWidth <= 0 || meta.ViewportHeight <= 0 {
		return 0, 0, client.NewInputError("最近截图坐标元数据不完整；请重新运行 blade browser screenshot")
	}
	// image 尺寸 = 模型读坐标所依据的图宽高。默认取 displayed（扩展已把最长边压到 ≤1280、host 不再二次缩放）；
	// --from-image-* 手动覆盖。
	imageWidth, imageHeight := meta.DisplayedWidth, meta.DisplayedHeight
	if hasImageWidth {
		imageWidth, imageHeight = float64(fromImageWidth), float64(fromImageHeight)
	}
	if imageWidth <= 0 || imageHeight <= 0 {
		return 0, 0, client.NewInputError("最近截图元数据缺少显示尺寸（displayed_width/height）；请重新运行 blade browser screenshot，或用 --from-image-width/--from-image-height 提供图上尺寸")
	}
	clickX := int(math.Round(float64(x) * meta.ViewportWidth / imageWidth))
	clickY := int(math.Round(float64(y) * meta.ViewportHeight / imageHeight))
	return clickX, clickY, nil
}

func newBrowserDragCmd() *cobra.Command {
	var fromX, fromY, toX, toY int
	var steps, durationMs int
	var description string
	c := &cobra.Command{
		Use:   "drag",
		Short: "按住鼠标从一个坐标拖动到另一个坐标",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			hasFromCoords := cmd.Flags().Changed("from-x") && cmd.Flags().Changed("from-y")
			hasToCoords := cmd.Flags().Changed("to-x") && cmd.Flags().Changed("to-y")
			if !hasFromCoords || !hasToCoords {
				return client.NewInputError("drag 只支持坐标拖动，需要同时提供 --from-x、--from-y、--to-x 和 --to-y；先 read 获取 sortable_summary 中的 rect/drop_before_point/drop_after_point")
			}
			cmdArgs["from_x"] = fromX
			cmdArgs["from_y"] = fromY
			cmdArgs["to_x"] = toX
			cmdArgs["to_y"] = toY
			if steps > 0 {
				cmdArgs["steps"] = steps
			}
			if durationMs > 0 {
				cmdArgs["duration_ms"] = durationMs
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("drag", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				if verified, ok := resp.Data["verified"].(bool); ok && verified {
					return "拖拽已生效，页面顺序或状态已变化。\n"
				}
				if code, ok := resp.Data["code"].(string); ok && code != "" {
					return fmt.Sprintf("已发送拖拽事件，但未确认业务状态变化（%s）。请用 read 验证排序或页面状态。\n", code)
				}
				return "已发送拖拽事件。请用 read 验证排序或页面状态是否变化。\n"
			})
		},
	}
	c.SetFlagErrorFunc(browserFlagError)
	c.Flags().IntVar(&fromX, "from-x", 0, "拖动起点横坐标（viewport CSS pixel）")
	c.Flags().IntVar(&fromY, "from-y", 0, "拖动起点纵坐标（viewport CSS pixel）")
	c.Flags().IntVar(&toX, "to-x", 0, "拖动终点横坐标（viewport CSS pixel）")
	c.Flags().IntVar(&toY, "to-y", 0, "拖动终点纵坐标（viewport CSS pixel）")
	c.Flags().IntVar(&steps, "steps", 0, "拖动移动步数（默认由插件决定）")
	c.Flags().IntVar(&durationMs, "duration-ms", 0, "拖动持续时间毫秒（默认由插件决定）")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserIntentCmd() *cobra.Command {
	var clear bool
	c := &cobra.Command{
		Use:   "intent [文本]",
		Short: "设置或清除虚拟鼠标旁的智能体意图气泡",
		Args:  cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{}
			if clear {
				cmdArgs["clear"] = true
			} else {
				text := strings.TrimSpace(strings.Join(args, " "))
				if text == "" {
					return client.NewInputError("intent 需要提供文本，或使用 --clear")
				}
				cmdArgs["text"] = text
			}
			resp, err := runBrowserCommand("intent", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				if clear {
					return "已清除智能体意图气泡。\n"
				}
				return "已更新智能体意图气泡。\n"
			})
		},
	}
	c.Flags().BoolVar(&clear, "clear", false, "清除当前智能体意图气泡")
	return c
}

func newBrowserSelectCmd() *cobra.Command {
	var ref, option, value string
	var index int
	var description string
	c := &cobra.Command{
		Use:   "select",
		Short: "设置下拉框或组合框的值，并验证是否生效",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(ref) == "" {
				return client.NewInputError("select 需要 --ref")
			}
			changed := 0
			if strings.TrimSpace(option) != "" {
				changed++
			}
			if cmd.Flags().Changed("value") {
				changed++
			}
			if cmd.Flags().Changed("index") {
				changed++
			}
			if changed != 1 {
				return client.NewInputError("select 需要且只能提供 --option、--value、--index 中的一个")
			}
			cmdArgs := map[string]any{"ref": ref}
			if strings.TrimSpace(option) != "" {
				cmdArgs["option"] = option
			}
			if cmd.Flags().Changed("value") {
				cmdArgs["value"] = value
			}
			if cmd.Flags().Changed("index") {
				if index < 0 {
					return client.NewInputError("--index 不能为负数")
				}
				cmdArgs["index"] = index
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("select", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserSelect)
		},
	}
	c.SetFlagErrorFunc(browserFlagError)
	c.Flags().StringVar(&ref, "ref", "", "选择控件引用（read 输出中的 ref_xxx 或 frame_<id>:ref_xxx）")
	c.Flags().StringVar(&option, "option", "", "按可见文本或可访问名称选择")
	c.Flags().StringVar(&value, "value", "", "按 option value 精确选择")
	c.Flags().IntVar(&index, "index", -1, "按候选序号选择（从 0 开始）")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func renderBrowserSelect(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return "已选择。用 read 或 screenshot 确认页面状态。\n"
	}
	selected, _ := payload["selected"].(string)
	value, _ := payload["value"].(string)
	method, _ := payload["method"].(string)
	if selected == "" && value != "" {
		selected = value
	}
	if selected == "" {
		return "已选择。用 read 或 screenshot 确认页面状态。\n"
	}
	if method != "" {
		return fmt.Sprintf("已选择：%s（%s）。用 read 或 screenshot 确认页面状态。\n", selected, method)
	}
	return fmt.Sprintf("已选择：%s。用 read 或 screenshot 确认页面状态。\n", selected)
}

func newBrowserFillCmd() *cobra.Command {
	var ref, text string
	var appendText bool
	var description string
	c := &cobra.Command{
		Use:   "fill",
		Short: "填写输入框，并验证文本是否进入目标控件",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(ref) == "" {
				return client.NewInputError("fill 需要 --ref")
			}
			if !cmd.Flags().Changed("text") {
				return client.NewInputError("fill 需要 --text")
			}
			cmdArgs := map[string]any{
				"ref":    ref,
				"text":   text,
				"append": appendText,
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("fill", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserFill)
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "输入控件引用（read 输出中的 ref_xxx 或 frame_<id>:ref_xxx）")
	c.Flags().StringVar(&text, "text", "", "要填写的完整文本")
	c.Flags().BoolVar(&appendText, "append", false, "追加文本而不是清空后填写")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserClearCmd() *cobra.Command {
	var ref string
	var description string
	c := &cobra.Command{
		Use:   "clear",
		Short: "清空输入框，并验证目标控件为空",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(ref) == "" {
				return client.NewInputError("clear 需要 --ref")
			}
			cmdArgs := map[string]any{
				"ref":  ref,
				"text": "",
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("fill", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, func(any) string {
				return "已清空。用 read 或 screenshot 确认输入结果。\n"
			})
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "输入控件引用（read 输出中的 ref_xxx 或 frame_<id>:ref_xxx）")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserUploadCmd() *cobra.Command {
	var ref, path string
	var description string
	c := &cobra.Command{
		Use:   "upload",
		Short: "给 input[type=file] 设置待上传文件（不操作系统文件选择框）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(ref) == "" {
				return client.NewInputError("upload 需要 --ref")
			}
			path = strings.TrimSpace(path)
			if path == "" {
				return client.NewInputError("upload 需要 --path")
			}
			if strings.HasPrefix(path, "/root/智能助手工作空间/") || strings.HasPrefix(path, "/workspace/") {
				return client.NewInputError("upload 的 --path 应该是浏览器宿主机可访问的本地路径；用户给 Windows 路径时原样传递，不要改成 agent 沙盒路径")
			}
			if strings.ContainsAny(path, "*?") {
				return client.NewInputError("upload 需要单个明确文件路径，不能使用通配符")
			}
			if strings.HasSuffix(path, "/") || strings.HasSuffix(path, "\\") {
				return client.NewInputError("upload 的 --path 必须是单个文件路径，不能是目录")
			}
			cmdArgs := map[string]any{
				"ref_id": ref,
				"path":   path,
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("upload", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserUpload)
		},
	}
	c.SetFlagErrorFunc(browserFlagError)
	c.Flags().StringVar(&ref, "ref", "", "文件输入控件引用（read 输出中的 ref_xxx 或 frame_<id>:ref_xxx）")
	c.Flags().StringVar(&path, "path", "", "用户明确提供的本地文件路径")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func renderBrowserUpload(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return "已设置上传文件。用 read 或页面状态确认上传结果。\n"
	}
	files, _ := payload["uploaded"].([]any)
	if len(files) == 0 {
		return "已设置上传文件。用 read 或页面状态确认上传结果。\n"
	}
	names := []string{}
	for _, item := range files {
		if file, ok := item.(map[string]any); ok {
			if name, _ := file["name"].(string); strings.TrimSpace(name) != "" {
				names = append(names, name)
			}
		}
	}
	if len(names) == 0 {
		return "已设置上传文件。用 read 或页面状态确认上传结果。\n"
	}
	return fmt.Sprintf("已设置上传文件：%s。用 read 或页面状态确认上传结果。\n", strings.Join(names, " / "))
}

func renderBrowserFill(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return "已填写。用 read 或 screenshot 确认输入结果。\n"
	}
	preview, _ := payload["filled_text_preview"].(string)
	if preview == "" {
		preview, _ = payload["current_text"].(string)
	}
	method, _ := payload["method"].(string)
	if len([]rune(preview)) > 80 {
		preview = string([]rune(preview)[:80]) + "..."
	}
	if preview == "" {
		return "已填写。用 read 或 screenshot 确认输入结果。\n"
	}
	if method != "" {
		return fmt.Sprintf("已填写：%s（%s）。用 read 或 screenshot 确认输入结果。\n", preview, method)
	}
	return fmt.Sprintf("已填写：%s。用 read 或 screenshot 确认输入结果。\n", preview)
}

func newBrowserChooseCmd() *cobra.Command {
	var ref, option string
	var description string
	c := &cobra.Command{
		Use:   "choose",
		Short: "选择单选、复选、卡片选项或 ARIA 选项，并验证是否生效",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(ref) == "" && strings.TrimSpace(option) == "" {
				return client.NewInputError("choose 需要 --ref 或 --option")
			}
			cmdArgs := map[string]any{}
			if strings.TrimSpace(ref) != "" {
				cmdArgs["ref"] = ref
			}
			if strings.TrimSpace(option) != "" {
				cmdArgs["option"] = option
			}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("choose", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp.Data, renderBrowserChoose)
		},
	}
	c.Flags().StringVar(&ref, "ref", "", "选项或容器引用（read 输出中的 ref_xxx 或 frame_<id>:ref_xxx）")
	c.Flags().StringVar(&option, "option", "", "按可见文本或可访问名称选择")
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func renderBrowserChoose(data any) string {
	payload, ok := data.(map[string]any)
	if !ok {
		return "已选择。用 read 或 screenshot 确认页面状态。\n"
	}
	choice, _ := payload["selected"].(string)
	method, _ := payload["method"].(string)
	if choice == "" {
		choice, _ = payload["label"].(string)
	}
	if choice == "" {
		return "已选择。用 read 或 screenshot 确认页面状态。\n"
	}
	if method != "" {
		return fmt.Sprintf("已选择：%s（%s）。用 read 或 screenshot 确认页面状态。\n", choice, method)
	}
	return fmt.Sprintf("已选择：%s。用 read 或 screenshot 确认页面状态。\n", choice)
}

func newBrowserTypeCmd() *cobra.Command {
	var ref, text string
	var clearFirst bool
	var description string
	c := &cobra.Command{
		Use:   "type",
		Short: "向输入框输入文字",
		Args: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 {
				return client.NewInputError("type 不接受位置文本参数；正确写法：blade browser type --text %q，或 blade browser type --ref <ref> --text %q", strings.Join(args, " "), strings.Join(args, " "))
			}
			return nil
		},
		RunE: func(cmd *cobra.Command, args []string) error {
			if text == "" {
				return client.NewInputError("type 需要 --text")
			}
			cmdArgs := map[string]any{"text": text, "clearFirst": clearFirst}
			if ref != "" {
				cmdArgs["ref"] = ref
			}
			addBrowserDescription(cmdArgs, description)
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
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserKeyCmd() *cobra.Command {
	var description string
	c := &cobra.Command{
		Use:   "key <按键>",
		Short: "按下键盘按键（如 Enter、Tab、Escape、ArrowDown）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{"key": args[0]}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("key", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return "已按键。用 read 或 screenshot 确认页面变化。\n"
			})
		},
	}
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserEvaluateCmd() *cobra.Command {
	var description string
	c := &cobra.Command{
		Use:   "evaluate <JavaScript>",
		Short: "在当前绑定网页执行用户明确要求的 JavaScript",
		Long: `在当前绑定网页的主执行上下文运行 JavaScript。

仅当用户在当前任务中明确要求使用 JavaScript 时调用。脚本会包在 async 函数中，
因此可以使用顶层 await；使用 return 返回需要输出的可 JSON 序列化结果。

示例：
  blade browser evaluate 'return document.title'
  blade browser evaluate 'return [...document.querySelectorAll("table tr")].map(row => row.innerText)'`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cmdArgs := map[string]any{"script": args[0]}
			addBrowserDescription(cmdArgs, description)
			resp, err := runBrowserCommand("evaluate", cmdArgs)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return formatBrowserEvaluateResult(resp.Data)
			})
		},
	}
	c.Flags().StringVar(&description, "description", "", "展示在页面上的本次脚本用途")
	return c
}

func formatBrowserEvaluateResult(data map[string]any) string {
	if data == nil || data["result_type"] == "undefined" {
		return "undefined\n"
	}
	value, ok := data["result"]
	if !ok {
		return "undefined\n"
	}
	if text, ok := value.(string); ok {
		return text + "\n"
	}
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return fmt.Sprintf("%v\n", value)
	}
	return string(raw) + "\n"
}

func newBrowserScrollCmd() *cobra.Command {
	var ref string
	var dy int
	var description string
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
			addBrowserDescription(cmdArgs, description)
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
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}

func newBrowserWaitCmd() *cobra.Command {
	var description string
	c := &cobra.Command{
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
			intentText := browserWaitIntent(description)
			if intentText != "" {
				_, _ = runBrowserCommand("intent", map[string]any{"text": intentText})
			}
			time.Sleep(time.Duration(seconds * float64(time.Second)))
			fmt.Fprintf(os.Stdout, "已等待 %.1f 秒。\n", seconds)
			return nil
		},
	}
	c.Flags().StringVar(&description, "description", "", "展示在虚拟鼠标旁的本次动作意图")
	return c
}
