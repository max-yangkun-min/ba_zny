package cmd

import (
	"fmt"
	neturl "net/url"
	"os"
	"path/filepath"
	"strconv"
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
	// 专业设计工作台的内置路由（apps/web 同源相对路径）。左侧对话列表里那条
	// 设计任务点开的就是它，这里只把地址打印出来，不再推送右侧面板。
	eliteDesignRoutePrefix = "/elite-design/"
	// 设计会话工作区里存放原型产物的目录（spec.json + screens/*.html）。
	eliteDesignSpecDir = "product-spec"
	// 卡片标题的兜底长度：从需求首行截出来的短名，只为看板上一眼能认出来。
	eliteDesignTitleMaxRunes = 24
	// 专业设计很慢，补充内容那一轮同样可能跑很久，默认等待放宽到 30 分钟。
	eliteDesignSendTimeout = 30 * time.Minute
)

func newEliteDesignCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "elite-design",
		Short: "专业设计：派一张看板任务，把需求变成可演示的产品原型",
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

// eliteDesignTask 是本命令族要用到的看板卡片字段，使用平台看板 API。
type eliteDesignTask struct {
	ID         int    `json:"id"`
	ProjectID  int    `json:"project_id"`
	Title      string `json:"title"`
	Status     string `json:"status"`
	SolutionID string `json:"solution_id,omitempty"`
	SessionID  string `json:"session_id,omitempty"`
	// 卡片状态不区分成败：任何终态的 run 都会把卡片置成 review。真正的结果只有
	// runtime_state 说得准（queued / running / success / error / interrupted）。
	RuntimeState  string `json:"runtime_state,omitempty"`
	RuntimeErrMsg string `json:"runtime_err_msg,omitempty"`
}

type eliteDesignCreateOutput struct {
	ProjectID string `json:"project_id"`
	TaskID    int    `json:"task_id"`
	Title     string `json:"title"`
	Status    string `json:"status"`
}

type eliteDesignStatusOutput struct {
	TaskID       int    `json:"task_id"`
	Status       string `json:"status"`
	RuntimeState string `json:"runtime_state,omitempty"`
	ErrMsg       string `json:"err_msg,omitempty"`
	SessionID    string `json:"session_id,omitempty"`
	// 设计会话此刻的状态。交付之后用户还能在工作台里继续改原型，那些轮次不产生
	// 新的 run，卡片会一直停在 success——只看卡片会在改到一半时说"已就绪"。
	SessionStatus string `json:"session_status,omitempty"`
	StudioURL     string `json:"studio_url,omitempty"`
	// Editing 表示原型还在生成/修改中——播放和导出前先看它。
	Editing bool `json:"editing"`
	// Ready 表示设计智能体已经交付，可以播放或导出。
	Ready bool `json:"ready"`
}

type eliteDesignURLOutput struct {
	TaskID    int    `json:"task_id"`
	SessionID string `json:"session_id"`
	URL       string `json:"url"`
}

// eliteDesignTitle 从需求里截一个短标题当卡片名：取首个非空行，超长再截断。
// 显式 --title 永远优先——调用方给的业务名比任何截断都准。
func eliteDesignTitle(title, prompt string) string {
	if trimmed := strings.TrimSpace(title); trimmed != "" {
		return trimmed
	}
	for _, line := range strings.Split(prompt, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > eliteDesignTitleMaxRunes {
			return string(runes[:eliteDesignTitleMaxRunes]) + "…"
		}
		return line
	}
	return "专业设计"
}

func newEliteDesignCreateCmd() *cobra.Command {
	var projectID, title string
	command := &cobra.Command{
		Use:   "create <需求>",
		Short: "派一张专业设计看板任务，交给产品设计智能体做原型",
		Example: `blade elite-design create "做一个二手书交易 app"
blade elite-design create "$(cat 需求.md)" --title "二手书交易"`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			prompt := strings.TrimSpace(args[0])
			if prompt == "" {
				return client.NewInputError("需求不能为空")
			}
			// 只有真的要派任务时才允许顺带把对话自己的看板建出来。
			board, err := resolveBoardID(projectID, true)
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]any{
				"title":         eliteDesignTitle(title, prompt),
				"description":   prompt,
				"assignee_type": "agent",
				"assignee_name": eliteDesignRoleID,
				"solution_id":   eliteDesignSolutionID,
				"biz_role_id":   eliteDesignRoleID,
			}
			if originSID := strings.TrimSpace(os.Getenv("BLADE_SESSION_ID")); originSID != "" {
				body["origin_session_id"] = originSID
			}
			var task eliteDesignTask
			if err := api.Post(kanbanTasksPath(board), body, &task); err != nil {
				return err
			}
			out := eliteDesignCreateOutput{
				ProjectID: board,
				TaskID:    task.ID,
				Title:     task.Title,
				Status:    task.Status,
			}
			return format.Render(os.Stdout, currentFormatOptions(), out, renderEliteDesignCreate)
		},
	}
	addProjectIDFlag(command, &projectID)
	command.Flags().StringVar(&title, "title", "", "看板卡片标题（不填则从需求首行截取）")
	return command
}

func renderEliteDesignCreate(data any) string {
	out, ok := data.(eliteDesignCreateOutput)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "专业设计任务 #%d 已派出（看板 %s）\n", out.TaskID, out.ProjectID)
	format.PrependLabel(&b, "Title", out.Title)
	format.PrependLabel(&b, "Status", out.Status)
	b.WriteString("--\n")
	b.WriteString("设计智能体会在后台开始做原型。左侧对话列表里会出现这条专业设计任务，\n")
	b.WriteString("点它进入专业设计工作台，可以看原型、看演示，也可以直接在里面继续聊、细化设计。\n")
	return b.String()
}

// loadEliteDesignTask 按任务号读卡片。本命令族对外只暴露"任务号"这一个标识，
// 设计会话 id 在这里由卡片解析出来——返工和接管会把 session_id 换成最新一次，
// 让调用方记任务号才不会指向一个已经不干活的旧会话。
func loadEliteDesignTask(projectID, taskID string) (*client.Client, string, eliteDesignTask, error) {
	var task eliteDesignTask
	board, err := resolveProjectID(projectID)
	if err != nil {
		return nil, "", task, err
	}
	id, err := requireTaskID(taskID)
	if err != nil {
		return nil, "", task, err
	}
	api, err := newClient()
	if err != nil {
		return nil, "", task, err
	}
	if err := api.Get(kanbanTaskPath(board, id), nil, &task); err != nil {
		return nil, "", task, err
	}
	// 任务号是整个看板共用的编号空间。不认一下 solution，`show`/`play-*` 会把一条
	// 普通任务会话带进专业设计工作台，`export` 还会去下别的任务会话的 product-spec。
	if strings.TrimSpace(task.SolutionID) != eliteDesignSolutionID {
		return nil, "", task, client.NewInputError(
			"任务 #%d 不是专业设计任务（solution %q），请通过 lazy_tool_inspect / lazy_tool_run 的 kanban 能力操作它",
			task.ID,
			task.SolutionID,
		)
	}
	return api, board, task, nil
}

// requireEliteDesignSession 取卡片当前的设计会话；还没开始跑的任务没有会话。
func requireEliteDesignSession(task eliteDesignTask) (string, error) {
	sessionID := strings.TrimSpace(task.SessionID)
	if sessionID == "" {
		return "", client.NewInputError(
			"任务 #%d 还没开始，暂时没有设计会话（当前状态 %s）", task.ID, task.Status,
		)
	}
	return sessionID, nil
}

func eliteDesignStudioURL(sessionID, query string) string {
	uri := eliteDesignRoutePrefix + pathEscape(sessionID)
	if query != "" {
		uri += "?" + query
	}
	return uri
}

func newEliteDesignSendCmd() *cobra.Command {
	var options chatSendOptions
	var projectID string
	command := &cobra.Command{
		Use:   "send <task_id> <content>",
		Short: "向这条专业设计任务补充内容并等待本轮完成",
		Example: `blade elite-design send 12 "把首页改成面向企业采购"
blade elite-design send 12 "补充这个参考图" --file ./ref.png=refs/ref.png`,
		Args: cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			content := strings.TrimSpace(args[1])
			if content == "" {
				return client.NewInputError("content must not be empty")
			}
			if err := validateChatMode(options.mode); err != nil {
				return err
			}
			api, _, task, err := loadEliteDesignTask(projectID, args[0])
			if err != nil {
				return err
			}
			sessionID, err := requireEliteDesignSession(task)
			if err != nil {
				return err
			}
			return runChatSend(command.Context(), api, sessionID, content, options)
		},
	}
	addProjectIDFlag(command, &projectID)
	command.Flags().StringArrayVar(&options.files, "file", nil, "上传 workspace 文件 LOCAL[=WORKSPACE_PATH]（可重复）")
	command.Flags().StringVar(&options.model, "model", "", "本轮使用的模型")
	command.Flags().StringVar(&options.mode, "mode", "", "本轮模式：planning 或 executing")
	command.Flags().BoolVarP(&options.detach, "detach", "d", false, "确认运行开始后退出")
	command.Flags().DurationVar(&options.timeout, "timeout", eliteDesignSendTimeout, "最长等待时间")
	return command
}

func newEliteDesignShowCmd() *cobra.Command {
	var projectID string
	command := &cobra.Command{
		Use:     "show <task_id>",
		Short:   "打印这条设计任务的专业设计工作台地址",
		Example: `blade elite-design show 12`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			return emitEliteDesignURL(projectID, args[0], "")
		},
	}
	addProjectIDFlag(command, &projectID)
	return command
}

func emitEliteDesignURL(projectID, taskID, query string) error {
	_, _, task, err := loadEliteDesignTask(projectID, taskID)
	if err != nil {
		return err
	}
	sessionID, err := requireEliteDesignSession(task)
	if err != nil {
		return err
	}
	out := eliteDesignURLOutput{
		TaskID:    task.ID,
		SessionID: sessionID,
		URL:       eliteDesignStudioURL(sessionID, query),
	}
	return format.Render(os.Stdout, currentFormatOptions(), out, renderEliteDesignURL)
}

func renderEliteDesignURL(data any) string {
	out, ok := data.(eliteDesignURLOutput)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf("专业设计任务 #%d 的工作台：%s\n", out.TaskID, out.URL)
}

func newEliteDesignStatusCmd() *cobra.Command {
	var projectID string
	command := &cobra.Command{
		Use:     "status <task_id>",
		Short:   "查询原型当前是否还在编辑（生成/修改）中——播放或导出前先确认",
		Example: `blade elite-design status 12`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			api, _, task, err := loadEliteDesignTask(projectID, args[0])
			if err != nil {
				return err
			}
			sessionID := strings.TrimSpace(task.SessionID)
			runtimeState := strings.TrimSpace(task.RuntimeState)
			// 卡片说这一轮的结果，会话说此刻有没有人在改。两个都要看：交付之后
			// 用户在工作台里继续聊，卡片一直停在 success，只看卡片会在原型改到
			// 一半时报"已就绪"，让播放和导出拿到半成品。
			sessionStatus := ""
			if sessionID != "" {
				detail, detailErr := getSessionDetail(api, sessionID)
				if detailErr != nil {
					return detailErr
				}
				sessionStatus = strings.TrimSpace(detail.Status)
			}
			// 就绪要会话明确停在 completed，不是"不在 running 就算好了"：交付后
			// 的追加轮次可能停在 waiting_for_input / failed / interrupted，卡片
			// 却一直是 success，那几种状态下原型都可能只改了一半。
			sessionEditing := sessionStatus == "running" || sessionStatus == "created"
			sessionSettled := sessionStatus == "completed"
			out := eliteDesignStatusOutput{
				TaskID:        task.ID,
				Status:        task.Status,
				RuntimeState:  runtimeState,
				ErrMsg:        strings.TrimSpace(task.RuntimeErrMsg),
				SessionID:     sessionID,
				SessionStatus: sessionStatus,
				// 只认 success 为就绪。卡片状态 review 只说明这一轮跑完了，
				// 失败和被停也会落到 review，拿它当就绪会把残缺原型当成交付。
				Ready: runtimeState == "success" && sessionSettled,
				Editing: sessionEditing || runtimeState == "queued" || runtimeState == "running" ||
					(runtimeState == "" && (task.Status == "todo" || task.Status == "running")),
			}
			if sessionID != "" {
				out.StudioURL = eliteDesignStudioURL(sessionID, "")
			}
			return format.Render(os.Stdout, currentFormatOptions(), out, renderEliteDesignStatus)
		},
	}
	addProjectIDFlag(command, &projectID)
	return command
}

func renderEliteDesignStatus(data any) string {
	out, ok := data.(eliteDesignStatusOutput)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	detail := out.Status
	if out.RuntimeState != "" {
		detail += "/" + out.RuntimeState
	}
	if out.SessionStatus != "" {
		detail += "，会话 " + out.SessionStatus
	}
	switch {
	case out.Editing:
		fmt.Fprintf(&b, "任务 #%d：原型正在设计中（%s）——先别播放或导出，等它完成\n", out.TaskID, detail)
	case out.Ready:
		fmt.Fprintf(&b, "任务 #%d：原型已就绪（%s）——可以播放或导出\n", out.TaskID, detail)
	default:
		fmt.Fprintf(
			&b,
			"任务 #%d：%s，既不在设计中也没有成功交付，如实告诉用户，不要播放或导出\n",
			out.TaskID,
			detail,
		)
	}
	if out.ErrMsg != "" {
		format.PrependLabel(&b, "Error", out.ErrMsg)
	}
	if out.StudioURL != "" {
		format.PrependLabel(&b, "Studio", out.StudioURL)
	}
	return b.String()
}

func newEliteDesignExportCmd() *cobra.Command {
	var projectID, outputPath string
	command := &cobra.Command{
		Use:   "export <task_id>",
		Short: "把这条设计任务的原型（product-spec）导出成 zip 到本地，供主会话基于它开发",
		Example: `blade elite-design export 12
blade elite-design export 12 --out ./prototype.zip`,
		Args: cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			api, _, task, err := loadEliteDesignTask(projectID, args[0])
			if err != nil {
				return err
			}
			sessionID, err := requireEliteDesignSession(task)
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
	addProjectIDFlag(command, &projectID)
	command.Flags().StringVar(&outputPath, "out", "", "输出 zip 路径（默认当前目录 prototype.zip）")
	return command
}

func newEliteDesignPlayModulesCmd() *cobra.Command {
	var projectID string
	command := &cobra.Command{
		Use:     "play-modules <task_id>",
		Short:   "打印模块导览的播放地址（打开即自动播放）",
		Example: `blade elite-design play-modules 12`,
		Args:    cobra.ExactArgs(1),
		RunE: func(command *cobra.Command, args []string) error {
			return emitEliteDesignURL(projectID, args[0], "mode=demo&tab=module&play=1&chat=0&controls=0")
		},
	}
	addProjectIDFlag(command, &projectID)
	return command
}

func newEliteDesignPlayStoryCmd() *cobra.Command {
	var projectID string
	command := &cobra.Command{
		Use:   "play-story <task_id> [story_id]",
		Short: "打印用户故事的播放地址（可指定某个故事）",
		Example: `blade elite-design play-story 12
blade elite-design play-story 12 us-checkout`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(command *cobra.Command, args []string) error {
			query := "mode=demo&tab=story&play=1&chat=0&controls=0"
			if len(args) == 2 {
				if storyID := strings.TrimSpace(args[1]); storyID != "" {
					query += "&stories=" + neturl.QueryEscape(storyID)
				}
			}
			return emitEliteDesignURL(projectID, args[0], query)
		},
	}
	addProjectIDFlag(command, &projectID)
	return command
}

// Board API helpers belong to the remaining elite-design commands.
func addProjectIDFlag(c *cobra.Command, target *string) {
	c.Flags().StringVar(target, "project-id", "", "项目 ID（不填则用当前对话自己的看板）")
}

func requireProjectID(projectID string) (string, error) {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return "", client.NewInputError("--project-id 不能为空")
	}
	if _, err := strconv.Atoi(projectID); err != nil {
		return "", client.NewInputError("--project-id 必须是整数")
	}
	return projectID, nil
}

func requireTaskID(taskID string) (string, error) {
	taskID = strings.TrimSpace(taskID)
	if taskID == "" {
		return "", client.NewInputError("task-id 不能为空")
	}
	if _, err := strconv.Atoi(taskID); err != nil {
		return "", client.NewInputError("task-id 必须是整数")
	}
	return taskID, nil
}

func kanbanTasksPath(projectID string) string {
	return "/api/agent-board/projects/" + pathEscape(projectID) + "/board-tasks"
}

func kanbanTaskPath(projectID, taskID string) string {
	return kanbanTasksPath(projectID) + "/" + pathEscape(taskID)
}

func resolveProjectID(projectID string) (string, error) {
	return resolveBoardID(projectID, false)
}

func resolveBoardID(projectID string, create bool) (string, error) {
	if strings.TrimSpace(projectID) != "" {
		return requireProjectID(projectID)
	}
	sessionID, err := currentSessionID()
	if err != nil {
		return "", err
	}
	cli, err := newClient()
	if err != nil {
		return "", err
	}
	query := map[string]string{}
	if !create {
		query["create"] = "false"
	}
	var project struct {
		ID int `json:"id"`
	}
	if err := cli.Get("/api/agent-board/sessions/"+pathEscape(sessionID)+"/task-container", query, &project); err != nil {
		return "", err
	}
	return fmt.Sprintf("%d", project.ID), nil
}
