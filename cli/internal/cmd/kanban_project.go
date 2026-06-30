package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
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
	GiteaRepo   string `json:"gitea_repo"`
	GiteaHost   string `json:"gitea_host"`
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
	c.AddCommand(newKanbanProjectUpdateCmd())
	c.AddCommand(newKanbanProjectBootstrapCmd())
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
			return format.Render(os.Stdout, currentFormatOptions(), project, renderKanbanProject)
		},
	}
}

func newKanbanProjectUpdateCmd() *cobra.Command {
	var projectID, giteaRepo, giteaHost string
	c := &cobra.Command{
		Use:   "update --project-id <id> [flags]",
		Short: "更新看板项目元数据",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			projectID, err := requireProjectID(projectID)
			if err != nil {
				return err
			}
			body := map[string]any{}
			if cmd.Flags().Changed("gitea-repo") {
				giteaRepo = strings.TrimSpace(giteaRepo)
				if giteaRepo == "" {
					return client.NewInputError("--gitea-repo 不能为空")
				}
				body["gitea_repo"] = giteaRepo
			}
			if cmd.Flags().Changed("gitea-host") {
				body["gitea_host"] = strings.TrimSpace(giteaHost)
			}
			if len(body) == 0 {
				return client.NewInputError("至少指定一个要更新的项目字段")
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var project kanbanProject
			if err := cli.Patch(kanbanProjectPath(projectID), body, &project); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), project, renderKanbanProject)
		},
	}
	addProjectIDFlag(c, &projectID)
	c.Flags().StringVar(&giteaRepo, "gitea-repo", "", "项目 Gitea 仓库 URL 或 owner/name")
	c.Flags().StringVar(&giteaHost, "gitea-host", "", "项目 Gitea 主机地址")
	return c
}

func newKanbanProjectBootstrapCmd() *cobra.Command {
	var projectID string
	var includePath string
	c := &cobra.Command{
		Use:   "bootstrap --project-id <id> [--include <path>]",
		Short: "一次性创建或确认项目仓库并写回看板项目",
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
			body := map[string]any{}
			if includePath != "" {
				body["include_path"] = includePath
			}
			var project kanbanProject
			if err := cli.Post(kanbanProjectPath(projectID)+"/bootstrap", body, &project); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), project, renderKanbanProject)
		},
	}
	addProjectIDFlag(c, &projectID)
	c.Flags().StringVar(&includePath, "include", "", "导入文件目录路径，初始化时提交到仓库")
	return c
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
	format.PrependLabel(&b, "Gitea Repo", project.GiteaRepo)
	format.PrependLabel(&b, "Gitea Host", project.GiteaHost)
	format.PrependLabel(&b, "Created", project.CreatedAt)
	format.PrependLabel(&b, "Updated", project.UpdatedAt)
	if strings.TrimSpace(project.Description) != "" {
		b.WriteString("--\n")
		b.WriteString(project.Description)
		b.WriteString("\n")
	}
	return b.String()
}
