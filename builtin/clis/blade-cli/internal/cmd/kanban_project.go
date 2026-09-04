package cmd

import (
	"fmt"
	"os"
	"strings"
	"text/tabwriter"

	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type kanbanProject struct {
	ID            int    `json:"id"`
	UserID        string `json:"user_id"`
	Name          string `json:"name"`
	Description   string `json:"description"`
	WorkspacePath string `json:"workspace_path"`
	CreateMode    string `json:"create_mode"`
	Status        string `json:"status"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
}

type kanbanMember struct {
	UserID      string `json:"user_id"`
	Role        string `json:"role"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	AddedAt     string `json:"added_at"`
}

func newKanbanProjectCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "project",
		Short: "读取、更新看板项目元数据",
	}
	c.AddCommand(newKanbanProjectGetCmd())
	c.AddCommand(newKanbanProjectCurrentCmd())
	c.AddCommand(newKanbanProjectMembersCmd())
	return c
}

// resolveProjectID returns the flag value when set, otherwise derives the board
// from the current conversation so the agent never has to thread an id around.
// A conversation inside a project resolves to that project; a plain chat gets
// its own board, created on first use.
func resolveProjectID(projectID string) (string, error) {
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
	var project kanbanProject
	if err := cli.Get("/api/agent-board/sessions/"+pathEscape(sessionID)+"/task-container", nil, &project); err != nil {
		return "", err
	}
	return fmt.Sprintf("%d", project.ID), nil
}

func newKanbanProjectMembersCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "members [--project-id <id>]",
		Short: "列出项目成员（可作为 kanban create --human 的合法用户名）",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			resolvedID, err := resolveProjectID(projectID)
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var members []kanbanMember
			if err := cli.Get(kanbanMembersPath(resolvedID), nil, &members); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), members, renderKanbanMembers)
		},
	}
	c.Flags().StringVar(&projectID, "project-id", "", "项目 ID（不填则用当前会话所在项目）")
	return c
}

func kanbanMembersPath(projectID string) string {
	return "/api/agent-board/projects/" + pathEscape(projectID) + "/members"
}

func renderKanbanMembers(data any) string {
	members, ok := data.([]kanbanMember)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	// docker ps 风格：带表头的对齐表格。中文双宽，故把 DISPLAY NAME（可含中文）
	// 放最后一列，前面纯 ASCII 列能对齐；username 是指派 handle，display 是显示名。
	tw := tabwriter.NewWriter(&b, 0, 2, 3, ' ', 0)
	fmt.Fprintln(tw, "USERNAME\tROLE\tDISPLAY NAME")
	for _, m := range members {
		display := strings.TrimSpace(m.DisplayName)
		if display == "" {
			display = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\n", m.Username, m.Role, display)
	}
	tw.Flush()
	return b.String()
}

func newKanbanProjectGetCmd() *cobra.Command {
	var projectID string
	c := &cobra.Command{
		Use:   "get --project-id <id>",
		Short: "获取看板项目元数据",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := requireProjectID(projectID)
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var project kanbanProject
			if err := cli.Get(kanbanProjectPath(projectID), nil, &project); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), project, renderKanbanProject)
		},
	}
	addProjectIDFlag(c, &projectID)
	return c
}

func newKanbanProjectCurrentCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "current",
		Short: "获取当前对话的看板（对话在项目里就是项目本身）",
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
			var project kanbanProject
			if err := cli.Get("/api/agent-board/sessions/"+pathEscape(sessionID)+"/task-container", nil, &project); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), project, renderKanbanProjectCurrent)
		},
	}
}

func kanbanProjectPath(projectID string) string {
	return "/api/agent-board/projects/" + pathEscape(projectID)
}

func renderKanbanProject(data any) string {
	project, ok := data.(kanbanProject)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "看板项目 #%d\n", project.ID)
	format.PrependLabel(&b, "Name", project.Name)
	format.PrependLabel(&b, "Status", project.Status)
	format.PrependLabel(&b, "Workspace", project.WorkspacePath)
	format.PrependLabel(&b, "Created", project.CreatedAt)
	format.PrependLabel(&b, "Updated", project.UpdatedAt)
	if strings.TrimSpace(project.Description) != "" {
		b.WriteString("--\n")
		b.WriteString(project.Description)
		b.WriteString("\n")
	}
	return b.String()
}

func renderKanbanProjectCurrent(data any) string {
	project, ok := data.(kanbanProject)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	b.WriteString(renderKanbanProject(project))
	return b.String()
}
