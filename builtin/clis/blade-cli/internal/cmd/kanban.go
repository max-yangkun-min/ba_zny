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

type kanbanTask struct {
	ID             int    `json:"id"`
	ProjectID      int    `json:"project_id"`
	Title          string `json:"title"`
	Description    string `json:"description"`
	Status         string `json:"status"`
	AssigneeType   string `json:"assignee_type"`
	AssigneeName   string `json:"assignee_name"`
	AssigneeUserID string `json:"assignee_user_id,omitempty"`
	AgentConfigID  *int   `json:"agent_config_id,omitempty"`
	SessionID      string `json:"session_id,omitempty"`
	SolutionID     string `json:"solution_id,omitempty"`
	BizRoleID      string `json:"biz_role_id,omitempty"`
	CreatedAt      string `json:"created_at"`
	UpdatedAt      string `json:"updated_at"`
}

type kanbanListResp struct {
	Items []kanbanTask `json:"items"`
	Total int          `json:"total"`
}

var kanbanTaskStatuses = map[string]struct{}{
	"todo":    {},
	"running": {},
	"review":  {},
	"done":    {},
	"archive": {},
}

func newKanbanCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "kanban",
		Short: "看板：列出、读取、创建、更新和停止任务",
	}
	c.AddCommand(newKanbanListCmd())
	c.AddCommand(newKanbanGetCmd())
	c.AddCommand(newKanbanCreateCmd())
	c.AddCommand(newKanbanProjectCmd())
	c.AddCommand(newKanbanStopCmd())
	c.AddCommand(newKanbanUpdateCmd())
	c.AddCommand(newKanbanDeleteCmd())
	return c
}

func newKanbanDeleteCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "delete <task-id> [--project-id <id>]",
		Short: "从看板上删除一张卡片",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			taskID, err := requireTaskID(args[0])
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			if err := cli.Delete(kanbanTaskPath(projectID, taskID), nil); err != nil {
				return err
			}
			fmt.Fprintf(os.Stdout, "已删除看板卡片 #%s\n", taskID)
			return nil
		},
	}
	addProjectIDFlag(c, &projectID)
	return c
}

func newKanbanListCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "list [--project-id <id>]",
		Short: "列出看板上的所有卡片",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var items []kanbanTask
			if err := cli.Get(kanbanTasksPath(projectID), nil, &items); err != nil {
				return err
			}
			resp := kanbanListResp{Items: items, Total: len(items)}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderKanbanList)
		},
	}
	addProjectIDFlag(c, &projectID)
	return c
}

func newKanbanGetCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "get <task-id> [--project-id <id>]",
		Short: "获取单个看板卡片详情",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			taskID, err := requireTaskID(args[0])
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var task kanbanTask
			if err := cli.Get(kanbanTaskPath(projectID, taskID), nil, &task); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), task, renderKanbanOne)
		},
	}
	addProjectIDFlag(c, &projectID)
	return c
}

func newKanbanCreateCmd() *cobra.Command {
	var projectID, title, description string
	var agent, human, solutionID, roleID string
	c := &cobra.Command{
		Use:   "create --title <title> [--project-id <id>]",
		Short: "创建看板卡片",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			title = strings.TrimSpace(title)
			if title == "" {
				return client.NewInputError("--title 不能为空")
			}
			if cmd.Flags().Changed("agent") && cmd.Flags().Changed("human") {
				return client.NewInputError("--agent 和 --human 不能同时使用")
			}
			if !cmd.Flags().Changed("agent") && !cmd.Flags().Changed("human") {
				return client.NewInputError("必须使用 --agent 或 --human 指定负责人")
			}
			assigneeType := ""
			assigneeName := ""
			if cmd.Flags().Changed("agent") {
				agent = strings.TrimSpace(agent)
				if agent == "" {
					return client.NewInputError("--agent 不能为空")
				}
				assigneeType = "agent"
				assigneeName = agent
			}
			if cmd.Flags().Changed("human") {
				human = strings.TrimSpace(human)
				if human == "" {
					return client.NewInputError("--human 不能为空")
				}
				assigneeType = "user"
				assigneeName = human
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]any{
				"title":         title,
				"description":   strings.TrimSpace(description),
				"assignee_type": assigneeType,
				"assignee_name": assigneeName,
			}
			if originSID := os.Getenv("BLADE_SESSION_ID"); originSID != "" {
				body["origin_session_id"] = originSID
			}
			if assigneeType == "agent" {
				if strings.TrimSpace(solutionID) != "" {
					body["solution_id"] = strings.TrimSpace(solutionID)
				}
				role := strings.TrimSpace(roleID)
				if role == "" && assigneeName != "" {
					role = assigneeName
				}
				if role != "" {
					body["biz_role_id"] = role
				}
			}
			var task kanbanTask
			if err := cli.Post(kanbanTasksPath(projectID), body, &task); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), task, renderKanbanOne)
		},
	}
	addProjectIDFlag(c, &projectID)
	c.Flags().StringVar(&title, "title", "", "卡片标题（必填）")
	c.Flags().StringVar(&description, "description", "", "卡片描述")
	c.Flags().StringVar(&agent, "agent", "", "分配给智能体角色，例如 default")
	c.Flags().StringVar(&human, "human", "", "分配给人类成员（填 username，须为项目成员，用 blade kanban project members 查看；仅作提示，任何成员都可发起）")
	c.Flags().StringVar(&solutionID, "solution-id", "", "智能体所属 Solution ID")
	c.Flags().StringVar(&roleID, "role-id", "", "智能体 BizRole ID")
	return c
}

func newKanbanStopCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "stop <task-id> [--project-id <id>]",
		Short: "停止当前会话派发的智能体任务",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			taskID, err := requireTaskID(args[0])
			if err != nil {
				return err
			}
			requesterSessionID := strings.TrimSpace(os.Getenv("BLADE_SESSION_ID"))
			if requesterSessionID == "" {
				return client.NewInputError("缺少 BLADE_SESSION_ID，无法确认任务派发来源")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]any{"requester_session_id": requesterSessionID}
			var task kanbanTask
			if err := cli.Post(kanbanTaskPath(projectID, taskID)+"/stop", body, &task); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), task, renderKanbanOne)
		},
	}
	addProjectIDFlag(c, &projectID)
	return c
}

func newKanbanUpdateCmd() *cobra.Command {
	var projectID, title, description, status, assigneeType, assigneeName, agent, human, solutionID, roleID string
	c := &cobra.Command{
		Use:   "update <task-id> [--project-id <id>] [flags]",
		Short: "更新看板卡片",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			taskID, err := requireTaskID(args[0])
			if err != nil {
				return err
			}
			body := map[string]any{}
			if cmd.Flags().Changed("title") {
				body["title"] = strings.TrimSpace(title)
			}
			if cmd.Flags().Changed("description") {
				body["description"] = strings.TrimSpace(description)
			}
			if cmd.Flags().Changed("status") {
				status = strings.TrimSpace(status)
				if err := validateKanbanStatus(status); err != nil {
					return err
				}
				body["status"] = status
			}
			if cmd.Flags().Changed("agent") && cmd.Flags().Changed("human") {
				return client.NewInputError("--agent 和 --human 不能同时使用")
			}
			if cmd.Flags().Changed("agent") {
				agent = strings.TrimSpace(agent)
				if agent == "" {
					return client.NewInputError("--agent 不能为空")
				}
				body["assignee_type"] = "agent"
				body["assignee_name"] = agent
				if strings.TrimSpace(solutionID) != "" {
					body["solution_id"] = strings.TrimSpace(solutionID)
				}
				role := strings.TrimSpace(roleID)
				if role == "" {
					role = agent
				}
				body["biz_role_id"] = role
			}
			if cmd.Flags().Changed("human") {
				body["assignee_type"] = "user"
				body["assignee_name"] = strings.TrimSpace(human)
			}
			if cmd.Flags().Changed("assignee-type") {
				assigneeType = strings.TrimSpace(assigneeType)
				if assigneeType != "user" && assigneeType != "agent" {
					return client.NewInputError("--assignee-type 仅支持 user 或 agent")
				}
				body["assignee_type"] = assigneeType
			}
			if cmd.Flags().Changed("assignee-name") {
				body["assignee_name"] = strings.TrimSpace(assigneeName)
			}
			if cmd.Flags().Changed("solution-id") {
				body["solution_id"] = strings.TrimSpace(solutionID)
			}
			if cmd.Flags().Changed("role-id") {
				body["biz_role_id"] = strings.TrimSpace(roleID)
			}
			if body["assignee_type"] == "agent" {
				if originSID := strings.TrimSpace(os.Getenv("BLADE_SESSION_ID")); originSID != "" {
					body["origin_session_id"] = originSID
				}
			}
			if len(body) == 0 {
				return client.NewInputError("至少指定一个要更新的字段")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var task kanbanTask
			if err := cli.Patch(kanbanTaskPath(projectID, taskID), body, &task); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), task, renderKanbanOne)
		},
	}
	addProjectIDFlag(c, &projectID)
	c.Flags().StringVar(&title, "title", "", "卡片标题")
	c.Flags().StringVar(&description, "description", "", "卡片描述")
	c.Flags().StringVar(&status, "status", "", "卡片状态")
	c.Flags().StringVar(&agent, "agent", "", "分配给智能体角色，例如 default")
	c.Flags().StringVar(&human, "human", "", "分配给人类成员（填 username，须为项目成员，用 blade kanban project members 查看；仅作提示，任何成员都可发起）")
	c.Flags().StringVar(&solutionID, "solution-id", "", "智能体所属 Solution ID")
	c.Flags().StringVar(&roleID, "role-id", "", "智能体 BizRole ID")
	c.Flags().StringVar(&assigneeType, "assignee-type", "", "分配类型：user | agent")
	c.Flags().StringVar(&assigneeName, "assignee-name", "", "分配对象名称")
	return c
}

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

func validateKanbanStatus(status string) error {
	if status == "" {
		return client.NewInputError("--status 不能为空")
	}
	if _, ok := kanbanTaskStatuses[status]; !ok {
		return client.NewInputError("--status 仅支持 todo、running、review、done、archive")
	}
	return nil
}

func kanbanTasksPath(projectID string) string {
	return "/api/agent-board/projects/" + pathEscape(projectID) + "/board-tasks"
}

func kanbanTaskPath(projectID, taskID string) string {
	return kanbanTasksPath(projectID) + "/" + pathEscape(taskID)
}

func renderKanbanList(data any) string {
	resp, ok := data.(kanbanListResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return "看板卡片 (共 0 个)\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "看板卡片 (共 %d 个)\n\n", resp.Total)
	for _, task := range resp.Items {
		fmt.Fprintf(
			&b,
			"#%-4d %-24s 状态: %-12s 分配: %s\n",
			task.ID,
			oneLine(task.Title, 24),
			task.Status,
			formatKanbanAssignee(task),
		)
	}
	return b.String()
}

func renderKanbanOne(data any) string {
	task, ok := data.(kanbanTask)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "看板卡片 #%d\n", task.ID)
	format.PrependLabel(&b, "Project", strconv.Itoa(task.ProjectID))
	format.PrependLabel(&b, "Title", task.Title)
	format.PrependLabel(&b, "Status", task.Status)
	format.PrependLabel(&b, "Assignee", formatKanbanAssignee(task))
	format.PrependLabel(&b, "Session", task.SessionID)
	format.PrependLabel(&b, "Solution", task.SolutionID)
	format.PrependLabel(&b, "Role", task.BizRoleID)
	format.PrependLabel(&b, "Created", task.CreatedAt)
	format.PrependLabel(&b, "Updated", task.UpdatedAt)
	if strings.TrimSpace(task.Description) != "" {
		b.WriteString("--\n")
		b.WriteString(task.Description)
		b.WriteString("\n")
	}
	if task.Status == "todo" && task.AssigneeType == "agent" {
		b.WriteString("--\n")
		b.WriteString("Next: 后台智能体会自动启动；前台等待卡片进入 review 后检查 PR。\n")
	}
	return b.String()
}

func formatKanbanAssignee(task kanbanTask) string {
	assigneeType := strings.TrimSpace(task.AssigneeType)
	assigneeName := strings.TrimSpace(task.AssigneeName)
	if assigneeType == "" && assigneeName == "" {
		return "-"
	}
	if assigneeName == "" {
		if assigneeType == "" {
			return "-"
		}
		return assigneeType
	}
	if assigneeType == "" {
		return assigneeName
	}
	return assigneeType + "/" + assigneeName
}
