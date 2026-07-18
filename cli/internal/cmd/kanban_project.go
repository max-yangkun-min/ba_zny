package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type kanbanProject struct {
	ID          int    `json:"id"`
	UserID      string `json:"user_id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	DirPath     string `json:"dir_path"`
	CreateMode  string `json:"create_mode"`
	Status      string `json:"status"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at"`
}

func newKanbanProjectCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "project",
		Short: "读取、更新看板项目元数据",
	}
	c.AddCommand(newKanbanProjectGetCmd())
	c.AddCommand(newKanbanProjectCurrentCmd())
	return c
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
		Short: "获取当前会话关联的看板项目",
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
			if err := cli.Get("/api/agent-board/sessions/"+pathEscape(sessionID)+"/board-project", nil, &project); err != nil {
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
	format.PrependLabel(&b, "Local Git", fmt.Sprintf("file:///root/projects/.repos/p-%d.git", project.ID))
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
	b.WriteString("--\n")
	fmt.Fprintf(&b, "Bootstrap: bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id %d\n", project.ID)
	return b.String()
}
