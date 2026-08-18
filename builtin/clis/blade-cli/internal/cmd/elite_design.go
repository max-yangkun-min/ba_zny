package cmd

import (
	"context"
	"encoding/json"
	"fmt"
	neturl "net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const (
	// 内置 solution（host/.../solutions/builtin/elite-design）的 id 与角色。
	eliteDesignSolutionID = "elite-design"
	eliteDesignRoleID     = "elite-design-designer"
	// show 推送到右侧「专业设计」面板的原型页面路由前缀（apps/web 内置路由，同源）。
	eliteDesignRoutePrefix  = "/elite-design/"
	eliteDesignPreviewTitle = "专业设计原型"
	// 设计会话工作区里存放原型产物的目录（spec.json + screens/*.html）。
	eliteDesignSpecDir = "product-spec"
)

func newEliteDesignCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "elite-design",
		Short: "专业设计：把需求变成可演示、可独立打开的产品原型",
	}
	command.AddCommand(newEliteDesignCreateCmd())
	command.AddCommand(newEliteDesignSendCmd())
	command.AddCommand(newEliteDesignShowCmd())
	command.AddCommand(newEliteDesignStatusCmd())
	command.AddCommand(newEliteDesignPlayModulesCmd())
	command.AddCommand(newEliteDesignPlayStoryCmd())
	command.AddCommand(newEliteDesignExportCmd())
	return command
}

func newEliteDesignCreateCmd() *cobra.Command {
	var options chatSendOptions
	command := &cobra.Command{
		Use:   "create [prompt]",
		Short: "创建专业设计会话，并可选发送首条需求",
		Example: `blade elite-design create "做一个二手书交易 app"
blade elite-design create              # 只建会话，返回 session_id`,
		Args: cobra.MaximumNArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			prompt := ""
			if len(args) == 1 {
				prompt = strings.TrimSpace(args[0])
			}
			if err := validateChatMode(options.mode); err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			request := map[string]any{
				"solution_id": eliteDesignSolutionID,
				"biz_role_id": eliteDesignRoleID,
			}
			if prompt != "" {
				request["intent"] = prompt
			}
			if options.model != "" {
				request["model"] = options.model
			}
			var created createSessionResponse
			if err := api.Post("/api/sessions", request, &created); err != nil {
				return err
			}
			if created.SessionID == "" {
				return client.NewServerError("create session returned an empty session_id")
			}
			if len(options.files) > 0 {
				if _, err := uploadWorkspaceSpecs(api, created.SessionID, options.files); err != nil {
					return err
				}
			}
			if prompt != "" {
				// 触发首轮生成但不等它跑完（detached）：原型在后台生成，右侧面板会轮询自动刷新。
				if err := startEliteChatTurn(
					command.Context(),
					api,
					created.SessionID,
					prompt,
					options.model,
					options.mode,
					options.timeout,
				); err != nil {
					return err
				}
			}
			// 马上返回 session_id 并推送「专业设计」面板；未生成时面板显示空态，生成后自动刷新。
			return emitEliteDesignShow(created.SessionID)
		},
	}
	command.Flags().StringArrayVar(&options.files, "file", nil, "上传 workspace 文件 LOCAL[=WORKSPACE_PATH]（可重复）")
	command.Flags().StringVar(&options.model, "model", "", "本轮使用的模型")
	command.Flags().StringVar(&options.mode, "mode", "", "本轮模式：planning 或 executing")
	command.Flags().DurationVar(&options.timeout, "timeout", 30*time.Minute, "确认生成开始的最长等待时间")
	return command
}

func newEliteDesignSendCmd() *cobra.Command {
	var options chatSendOptions
	command := &cobra.Command{
		Use:   "send <session_id> <content>",
		Short: "向已有专业设计会话补充内容并等待本轮完成",
		Example: `blade elite-design send SESSION_ID "把首页改成面向企业采购"
blade elite-design send SESSION_ID "补充这个参考图" --file ./ref.png=refs/ref.png`,
		Args: cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			content := strings.TrimSpace(args[1])
			if sessionID == "" || content == "" {
				return client.NewInputError("session-id and content must not be empty")
			}
			if err := validateChatMode(options.mode); err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			return runChatSend(command.Context(), api, sessionID, content, options)
		},
	}
	command.Flags().StringArrayVar(&options.files, "file", nil, "上传 workspace 文件 LOCAL[=WORKSPACE_PATH]（可重复）")
	command.Flags().StringVar(&options.model, "model", "", "本轮使用的模型")
	command.Flags().StringVar(&options.mode, "mode", "", "本轮模式：planning 或 executing")
	command.Flags().BoolVarP(&options.detach, "detach", "d", false, "确认运行开始后退出")
	command.Flags().DurationVar(&options.timeout, "timeout", 30*time.Minute, "最长等待时间")
	return command
}

// startEliteChatTurn 触发专业设计首轮生成并在服务端确认开始后返回（detached：不等这一轮跑完）。
func startEliteChatTurn(
	parent context.Context,
	api *client.Client,
	sessionID, prompt, model, mode string,
	timeout time.Duration,
) error {
	ctx, cancel := chatCommandContext(parent, timeout)
	defer cancel()
	socket, err := dispatchChatTurn(ctx, api, sessionID, prompt, model, mode)
	if err != nil {
		return err
	}
	defer socket.Close()
	_, err = waitForStart(ctx, api, socket, sessionID, 0)
	return err
}

// emitEliteDesignShow 打印带 _meta.ui(target=preview) 的纯 JSON，让 host 抽取后在右侧
// 「专业设计」面板以 iframe 渲染该会话的原型。create 与 show 共用。
func emitEliteDesignShow(sessionID string) error {
	return emitEliteDesignPreview(sessionID, "")
}

// emitEliteDesignPreview 同上，但可带查询串驱动面板初始播放状态（tab/play/stories）。
// show 传空串；play-modules / play-story 传对应的播放参数。
func emitEliteDesignPreview(sessionID, query string) error {
	// 同源相对路径：apps/web 的 ResourceIframe 会以 window.location.origin 兜底，
	// 天然适配离线部署与换机访问，不硬编码 localhost。
	uri := eliteDesignRoutePrefix + pathEscape(sessionID)
	if query != "" {
		uri += "?" + query
	}
	out := eliteShowOutput{
		SessionID: sessionID,
		URL:       uri,
		Meta: eliteShowMeta{UI: eliteShowUI{
			Target:      "preview",
			ResourceURI: uri,
			Title:       eliteDesignPreviewTitle,
			Height:      720,
		}},
	}
	// 整段 stdout 必须是纯 JSON：host 的 _tool_ui_meta 会把命令工具结果的 output 字段
	// 当 JSON 解析，才能扫描到 _meta.ui。不要在前后加人类可读文本。
	encoded, err := json.Marshal(out)
	if err != nil {
		return client.NewServerError("encode show output: %v", err)
	}
	fmt.Fprintln(os.Stdout, string(encoded))
	return nil
}

// eliteShowUI 对应 host 端 _meta.ui 契约：target=preview + resourceUri 会被
// host 抽取并让 apps/web 在右侧「专业设计」面板以 iframe 渲染该原型。
type eliteShowUI struct {
	Target      string `json:"target"`
	ResourceURI string `json:"resourceUri"`
	Title       string `json:"title"`
	Height      int    `json:"height"`
}

type eliteShowMeta struct {
	UI eliteShowUI `json:"ui"`
}

type eliteShowOutput struct {
	SessionID string        `json:"session_id"`
	URL       string        `json:"url"`
	Meta      eliteShowMeta `json:"_meta"`
}

func newEliteDesignShowCmd() *cobra.Command {
	command := &cobra.Command{
		Use:     "show <session_id>",
		Short:   "把该会话生成的原型推到右侧「专业设计」面板",
		Example: `blade elite-design show SESSION_ID`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return client.NewInputError("session-id must not be empty")
			}
			return emitEliteDesignShow(sessionID)
		},
	}
	return command
}

type eliteStatusOutput struct {
	SessionID string `json:"session_id"`
	Status    string `json:"status"`
	Editing   bool   `json:"editing"`
}

func newEliteDesignStatusCmd() *cobra.Command {
	command := &cobra.Command{
		Use:     "status <session_id>",
		Short:   "查询原型当前是否还在编辑（生成/修改）中——播放前先确认",
		Example: `blade elite-design status SESSION_ID`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return client.NewInputError("session-id must not be empty")
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			detail, err := getSessionDetail(api, sessionID)
			if err != nil {
				return err
			}
			out := eliteStatusOutput{
				SessionID: sessionID,
				Status:    detail.Status,
				// running/created 视为「编辑中」（正在生成或修改原型）。
				Editing: detail.Status == "running" || detail.Status == "created",
			}
			return format.Render(os.Stdout, currentFormatOptions(), out, renderEliteStatus)
		},
	}
	return command
}

func renderEliteStatus(data any) string {
	out, ok := data.(eliteStatusOutput)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if out.Editing {
		return fmt.Sprintf("session %s：原型正在编辑中（状态 %s）——先别播放，等它完成\n", out.SessionID, out.Status)
	}
	return fmt.Sprintf("session %s：原型已就绪（状态 %s）——可以播放\n", out.SessionID, out.Status)
}

func newEliteDesignExportCmd() *cobra.Command {
	var outputPath string
	command := &cobra.Command{
		Use:   "export <session_id>",
		Short: "把该会话的原型（product-spec）导出成 zip 到本地，供主会话基于它开发",
		Example: `blade elite-design export SESSION_ID
blade elite-design export SESSION_ID --out ./prototype.zip`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return client.NewInputError("session-id must not be empty")
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			target, err := deduplicateOutputPath(outputPath, "prototype.zip")
			if err != nil {
				return err
			}
			// 复用 session copy-dir 的服务端打包：下载设计会话 product-spec/ 目录为 zip。
			if err := downloadToFile(
				api,
				sessionDirectoryDownloadPath(sessionID, eliteDesignSpecDir),
				target,
			); err != nil {
				return err
			}
			absolute, err := filepath.Abs(target)
			if err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				copyFileResp{Path: absolute},
				renderCopyFile,
			)
		},
	}
	command.Flags().StringVar(&outputPath, "out", "", "输出 zip 路径（默认当前目录 prototype.zip）")
	return command
}

func newEliteDesignPlayModulesCmd() *cobra.Command {
	command := &cobra.Command{
		Use:     "play-modules <session_id>",
		Short:   "在「专业设计」面板里播放模块导览",
		Example: `blade elite-design play-modules SESSION_ID`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return client.NewInputError("session-id must not be empty")
			}
			return emitEliteDesignPreview(sessionID, "mode=demo&tab=module&play=1&chat=0&controls=0")
		},
	}
	return command
}

func newEliteDesignPlayStoryCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "play-story <session_id> [story_id]",
		Short: "在「专业设计」面板里播放用户故事（可指定某个故事）",
		Example: `blade elite-design play-story SESSION_ID
blade elite-design play-story SESSION_ID us-checkout`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(command *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return client.NewInputError("session-id must not be empty")
			}
			query := "mode=demo&tab=story&play=1&chat=0&controls=0"
			if len(args) == 2 {
				if storyID := strings.TrimSpace(args[1]); storyID != "" {
					query += "&stories=" + neturl.QueryEscape(storyID)
				}
			}
			return emitEliteDesignPreview(sessionID, query)
		},
	}
	return command
}
