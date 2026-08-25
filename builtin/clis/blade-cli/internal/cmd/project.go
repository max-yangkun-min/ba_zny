package cmd

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// projectCreateTimeout：目标路径不存在时，服务端要把当前工作目录整棵拷过去
// （`shutil.copytree`，不排除 node_modules）才返回响应，装了依赖的项目实测
// 可能远超默认 30s。同 deployUpTimeout 一个量级。
const projectCreateTimeout = 10 * time.Minute

type createdProject struct {
	ID            int    `json:"id"`
	Name          string `json:"name"`
	WorkspacePath string `json:"workspace_path"`
	FilesCopied   int    `json:"files_copied"`
}

func newProjectCmd() *cobra.Command {
	project := &cobra.Command{
		Use:   "project",
		Short: "把当前工作创建为软件工厂项目",
	}
	project.AddCommand(newProjectCreateCmd())
	return project
}

func newProjectCreateCmd() *cobra.Command {
	var name string
	command := &cobra.Command{
		Use:   "create <path>",
		Short: "在指定路径创建项目，并把当前会话切换到该项目",
		Long: `在指定路径创建软件工厂项目，并把当前会话的工作目录永久切换到项目目录。

如果目标就是当前工作目录，平台会原地登记项目；如果目标尚不存在，平台会先复制当前
工作目录下的全部文件，再创建项目。目标路径必须由智能体根据用户意图明确选择。`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			path := strings.TrimSpace(args[0])
			if path == "" {
				return client.NewInputError("项目路径不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			payload := map[string]string{"session_id": sessionID, "path": path}
			if projectName := strings.TrimSpace(name); projectName != "" {
				payload["name"] = projectName
			}
			var result createdProject
			if err := cli.PostWithTimeout(
				"/api/agent-board/projects/from-session",
				payload,
				&result,
				projectCreateTimeout,
			); err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				result,
				renderCreatedProject,
			)
		},
	}
	command.Flags().StringVar(&name, "name", "", "项目名称")
	return command
}

func renderCreatedProject(data any) string {
	project, ok := data.(createdProject)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "项目已创建：%s（#%d）\n", project.Name, project.ID)
	fmt.Fprintf(&b, "当前工作目录已切换为：%s\n", project.WorkspacePath)
	if project.FilesCopied > 0 {
		fmt.Fprintf(&b, "已复制 %d 个文件\n", project.FilesCopied)
	}
	b.WriteString("后续工具调用和文件树都会使用新的工作目录。\n")
	return b.String()
}
