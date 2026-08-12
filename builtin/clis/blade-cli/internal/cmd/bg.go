package cmd

import (
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type bgTask struct {
	OK               bool     `json:"ok,omitempty"`
	ID               string   `json:"id"`
	Description      string   `json:"description,omitempty"`
	Status           string   `json:"status"`
	LegacyStatus     string   `json:"legacy_status,omitempty"`
	PID              *int     `json:"pid"`
	PGID             *int     `json:"pgid"`
	ElapsedSeconds   *float64 `json:"elapsed_seconds,omitempty"`
	ExitCode         *int     `json:"exit_code"`
	StartedAt        *float64 `json:"started_at,omitempty"`
	FinishedAt       *float64 `json:"finished_at"`
	RecentOutput     []string `json:"recent_output,omitempty"`
	OutputLinesCount *int     `json:"output_lines_count,omitempty"`

	TaskID      string `json:"task_id,omitempty"`
	Command     string `json:"command,omitempty"`
	LogPath     string `json:"log_path,omitempty"`
	HeartbeatAt any    `json:"heartbeat_at,omitempty"`
}

type bgLogsResp struct {
	bgTask
	Tail   int      `json:"tail"`
	Lines  []string `json:"lines"`
	Output string   `json:"output,omitempty"`
}

type bgListResp struct {
	OK    bool     `json:"ok"`
	Tasks []bgTask `json:"tasks"`
}

func newBgCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "bg",
		Short: "后台任务：列出、查看状态、读取日志",
	}
	c.AddCommand(newBgListCmd())
	c.AddCommand(newBgStatusCmd())
	c.AddCommand(newBgLogsCmd())
	c.AddCommand(newBgStopCmd())
	return c
}

func newBgListCmd() *cobra.Command {
	var debug bool
	c := &cobra.Command{
		Use:     "list",
		Short:   "列出当前会话的后台任务",
		Example: `blade bg list --json`,
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var tasks []bgTask
			if err := cli.Get(
				"/api/sessions/"+pathEscape(sessionID)+"/background-tasks",
				debugQuery(debug),
				&tasks,
			); err != nil {
				return err
			}
			resp := bgListResp{OK: true, Tasks: tasks}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderBgList)
		},
	}
	c.Flags().BoolVar(&debug, "debug", false, "输出内部诊断字段")
	return c
}

func newBgStatusCmd() *cobra.Command {
	var debug bool
	c := &cobra.Command{
		Use:     "status [task-id]",
		Short:   "查看当前会话后台任务状态",
		Example: `blade bg status BG01 --json`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			taskID, err := resolveBgTaskID(cli, sessionID, args)
			if err != nil {
				return err
			}
			var task bgTask
			if err := cli.Get(
				bgTaskPath(sessionID, taskID),
				debugQuery(debug),
				&task,
			); err != nil {
				return err
			}
			task.OK = true
			return format.Render(os.Stdout, currentFormatOptions(), task, renderBgStatus)
		},
	}
	c.Flags().BoolVar(&debug, "debug", false, "输出内部诊断字段")
	return c
}

func newBgLogsCmd() *cobra.Command {
	var tail int
	var debug bool
	c := &cobra.Command{
		Use:     "logs [task-id]",
		Short:   "读取当前会话后台任务日志",
		Example: `blade bg logs BG01 --tail 80 --json`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if tail < 0 {
				return client.NewInputError("--tail 不能为负数")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			taskID, err := resolveBgTaskID(cli, sessionID, args)
			if err != nil {
				return err
			}
			var resp bgLogsResp
			query := debugQuery(debug)
			query["tail"] = strconv.Itoa(tail)
			if err := cli.Get(bgTaskPath(sessionID, taskID), query, &resp); err != nil {
				return err
			}
			if resp.Lines == nil {
				resp.Lines = []string{}
			}
			resp.OK = true
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderBgLogs)
		},
	}
	c.Flags().IntVar(&tail, "tail", 80, "返回最近 N 行日志")
	c.Flags().BoolVar(&debug, "debug", false, "输出内部诊断字段")
	return c
}

func newBgStopCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "stop [task-id]",
		Short:   "停止当前会话后台任务",
		Example: `blade bg stop BG01`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			taskID, err := resolveBgTaskID(cli, sessionID, args)
			if err != nil {
				return err
			}
			var resp bgStopResp
			if err := cli.Post(bgTaskPath(sessionID, taskID)+"/stop", nil, &resp); err != nil {
				return err
			}
			if resp.Task.ID == "" {
				resp.Task.ID = taskID
			}
			resp.OK = true
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderBgStop)
		},
	}
	return c
}

func resolveBgTaskID(cli *client.Client, sessionID string, args []string) (string, error) {
	if len(args) == 1 && strings.TrimSpace(args[0]) != "" {
		return strings.TrimSpace(args[0]), nil
	}
	var tasks []bgTask
	if err := cli.Get(
		"/api/sessions/"+pathEscape(sessionID)+"/background-tasks",
		nil,
		&tasks,
	); err != nil {
		return "", err
	}
	if len(tasks) == 0 {
		return "", client.NewInputError("当前会话没有后台任务")
	}
	if len(tasks) == 1 {
		return tasks[0].ID, nil
	}
	var taskIDs []string
	for _, task := range tasks {
		taskIDs = append(taskIDs, task.ID)
	}
	return "", client.NewInputError(
		"当前有多个后台任务，请指定任务 ID：%s",
		strings.Join(taskIDs, ", "),
	)
}

func debugQuery(debug bool) map[string]string {
	if !debug {
		return map[string]string{}
	}
	return map[string]string{"debug": "true"}
}

func bgTaskPath(sessionID, taskID string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/background-tasks/" + pathEscape(taskID)
}

func renderBgList(data any) string {
	resp, ok := data.(bgListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Tasks) == 0 {
		return "后台任务：无\n"
	}
	var b strings.Builder
	b.WriteString("后台任务：\n")
	for i, task := range resp.Tasks {
		fmt.Fprintf(&b, "\n%d. [%s] %s\n", i+1, task.ID, bgDescription(task))
		fmt.Fprintf(&b, "   状态：%s\n", task.Status)
		if task.ElapsedSeconds != nil {
			fmt.Fprintf(&b, "   已运行：%.1f 秒\n", *task.ElapsedSeconds)
		}
		if task.PID != nil {
			fmt.Fprintf(&b, "   PID：%d\n", *task.PID)
		}
		if task.PGID != nil {
			fmt.Fprintf(&b, "   PGID：%d\n", *task.PGID)
		}
		if task.ExitCode != nil {
			fmt.Fprintf(&b, "   退出码：%d\n", *task.ExitCode)
		}
	}
	return b.String()
}

func renderBgStatus(data any) string {
	task, ok := data.(bgTask)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "[%s] %s\n", task.ID, bgDescription(task))
	fmt.Fprintf(&b, "状态：%s\n", task.Status)
	if task.ElapsedSeconds != nil {
		fmt.Fprintf(&b, "已运行：%.1f 秒\n", *task.ElapsedSeconds)
	}
	if task.PID != nil {
		fmt.Fprintf(&b, "PID：%d\n", *task.PID)
	}
	if task.PGID != nil {
		fmt.Fprintf(&b, "PGID：%d\n", *task.PGID)
	}
	if task.ExitCode != nil {
		fmt.Fprintf(&b, "退出码：%d\n", *task.ExitCode)
	}
	if len(task.RecentOutput) > 0 {
		b.WriteString("最近输出：\n")
		for _, line := range task.RecentOutput {
			fmt.Fprintf(&b, "  %s\n", line)
		}
	}
	return b.String()
}

func renderBgLogs(data any) string {
	resp, ok := data.(bgLogsResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "[%s] %s\n", resp.ID, bgDescription(resp.bgTask))
	fmt.Fprintf(&b, "状态：%s\n", resp.Status)
	fmt.Fprintf(&b, "日志：最近 %d 行\n", resp.Tail)
	for _, line := range resp.Lines {
		b.WriteString(line)
		b.WriteString("\n")
	}
	return b.String()
}

type bgStopResp struct {
	OK      bool   `json:"ok,omitempty"`
	Message string `json:"message,omitempty"`
	Task    bgTask `json:"task"`
}

func renderBgStop(data any) string {
	resp, ok := data.(bgStopResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf("[%s] %s\n状态：%s\n", resp.Task.ID, bgDescription(resp.Task), resp.Task.Status)
}

func bgDescription(task bgTask) string {
	if strings.TrimSpace(task.Description) != "" {
		return task.Description
	}
	return "后台任务"
}
