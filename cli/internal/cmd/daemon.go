package cmd

import (
	"context"

	"github.com/so2liu/blade-agent/cli/internal/daemon"
	"github.com/spf13/cobra"
)

func newDaemonCmd() *cobra.Command {
	var sockPath string
	var workspace string
	var home string

	cmd := &cobra.Command{
		Use:           "daemon",
		Short:         "启动沙盒常驻服务",
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return daemon.Run(context.Background(), daemon.Config{
				SockPath:  sockPath,
				Workspace: workspace,
				Home:      home,
			})
		},
	}
	cmd.Flags().StringVar(&sockPath, "sock", "", "unix socket 路径")
	cmd.Flags().StringVar(&workspace, "workspace", "", "工作区根目录，默认当前目录")
	cmd.Flags().StringVar(&home, "home", "/root", "允许访问的 home 根目录")
	_ = cmd.MarkFlagRequired("sock")
	return cmd
}
