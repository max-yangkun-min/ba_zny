package cmd

import (
	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 全局 flag 值，被子命令读取。
var (
	flagJSON   bool
	flagJQ     string
	flagAPIURL string
	flagAPITok string
)

// NewRoot 构造 cobra root，注册所有子命令。
func NewRoot() *cobra.Command {
	root := &cobra.Command{
		Use:   "blade",
		Short: "Blade Agent CLI",
		Long: `Blade Agent 的命令行工具。

支持模板（template）、技能（skill）、记忆（memory）、历史会话（session）、大文件查询（file）、后台任务（bg）和应用发布。
所有命令默认输出语义化文本；--json 输出 JSON；--jq <expr> 在 CLI 内裁剪字段，
裁剪发生在进入 agent context 之前，可大幅减少 token。

环境变量：
  BLADE_API_URL    后端地址（沙盒内由后端自动注入）
  BLADE_API_TOKEN  个人 API token（沙盒内由后端自动注入）
  BLADE_SESSION_ID 当前会话 ID（沙盒内由后端自动注入）`,
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	root.PersistentFlags().BoolVar(&flagJSON, "json", false, "输出 JSON")
	root.PersistentFlags().StringVar(&flagJQ, "jq", "", "对 JSON 结果应用 jq 表达式后再输出")
	root.PersistentFlags().StringVar(&flagAPIURL, "api-url", "", "后端地址（覆盖 BLADE_API_URL）")
	root.PersistentFlags().StringVar(&flagAPITok, "api-token", "", "API token（覆盖 BLADE_API_TOKEN）")

	root.AddCommand(newMemoryCmd())
	root.AddCommand(newFileCmd())
	root.AddCommand(newResourceCmd())
	root.AddCommand(newBgCmd())
	root.AddCommand(newDeployCmd())
	root.AddCommand(newUndeployCmd())
	root.AddCommand(newSessionCmd())
	root.AddCommand(newSkillCmd())
	root.AddCommand(newSolutionCmd())
	root.AddCommand(newTemplateCmd())
	root.AddCommand(newKanbanCmd())
	root.AddCommand(newBrowserCmd())
	root.AddCommand(newUiCmd())
	root.AddCommand(newVersionCmd())
	root.AddCommand(newDaemonCmd())
	root.AddCommand(newDocsCmd(root))
	return root
}

func currentFormatOptions() format.Options {
	return format.Options{JSON: flagJSON, JQ: flagJQ}
}

func newClient() (*client.Client, error) {
	return client.NewWith(flagAPIURL, flagAPITok)
}

// ExitCodeFor 把 client.Error.Kind 映射到固定退出码（与 requirements 5.6 对齐）。
func ExitCodeFor(err error) int {
	e := client.AsTypedError(err)
	if e == nil {
		return 1
	}
	switch e.Kind {
	case client.ErrInput:
		return 2
	case client.ErrAuth, client.ErrConfig:
		return 4
	case client.ErrServer:
		return 5
	case client.ErrNetwork:
		return 6
	default:
		return 1
	}
}
