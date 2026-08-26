package cmd

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/so2liu/blade-agent/cli/internal/daemon"
	"github.com/spf13/cobra"
)

func newDaemonCmd() *cobra.Command {
	// 保留直接 `blade daemon --sock` 调用的向后兼容（沙盒内使用）
	var sockPath string
	var workspace string
	var home string

	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "平台内部运行时（不供智能体调用）",
		Long: `平台内部运行时，由 Blade Agent 平台自动启动和维护，不供智能体调用。
该命令不能启动 Blade Agent 后端，也不是应用服务的启动入口。`,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// 向后兼容：直接带 --sock 时走 listen 模式
			if sockPath != "" {
				return daemon.Run(context.Background(), daemon.Config{
					SockPath:  sockPath,
					Workspace: workspace,
					Home:      home,
				})
			}
			return cmd.Help()
		},
	}
	cmd.Flags().StringVar(&sockPath, "sock", "", "unix socket 路径（listen 模式）")
	cmd.Flags().StringVar(&workspace, "workspace", "", "工作区根目录，默认当前目录")
	cmd.Flags().StringVar(&home, "home", "/root", "允许访问的 home 根目录")

	cmd.AddCommand(newDaemonConnectCmd())
	cmd.AddCommand(newDaemonListCmd())
	cmd.AddCommand(newDaemonKillCmd())
	cmd.AddCommand(newDaemonPruneCmd())
	return cmd
}

func newDaemonConnectCmd() *cobra.Command {
	var backend string
	var key string
	var workspace string
	var detach bool

	cmd := &cobra.Command{
		Use:   "connect",
		Short: "连接到 Blade Agent 后端，作为本地开发运行时",
		Long: `启动 daemon client 模式，通过 WebSocket 连接到 Blade Agent 后端。
连接后，新会话的文件读写、命令执行等操作将在本机执行，替代 Docker 沙盒。

示例:
  blade daemon connect --backend http://localhost:8020 --key dk_xxxx -d
  blade daemon connect --backend https://ba.example.com --key dk_xxxx --workspace ~/my-project`,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return daemon.RunClient(context.Background(), daemon.ClientConfig{
				Backend:   backend,
				Key:       key,
				Workspace: workspace,
				Detach:    detach,
			})
		},
	}
	cmd.Flags().StringVar(&backend, "backend", "", "Blade Agent 后端地址")
	cmd.Flags().StringVar(&key, "key", "", "daemon 连接密钥 (dk_xxx)")
	cmd.Flags().StringVar(&workspace, "workspace", "", "工作区根目录，默认当前目录")
	cmd.Flags().BoolVarP(&detach, "detach", "d", false, "后台运行")
	_ = cmd.MarkFlagRequired("backend")
	_ = cmd.MarkFlagRequired("key")
	return cmd
}

func bladeHome() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".blade")
}

func newDaemonListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "列出 daemon client 及其状态",
		RunE: func(cmd *cobra.Command, _ []string) error {
			clients := daemon.ListClients(bladeHome())
			if len(clients) == 0 {
				fmt.Println("没有 daemon client 记录")
				return nil
			}
			// 中文按两格显示宽度算，%-8s 数的是字节，直接用会把列排歪。
			fmt.Printf("%-8s  %s  %-40s  %-16s  %-18s  %s\n",
				"PID", padRight("状态", 6), "BACKEND", "KEY", "VERSION", "MACHINE_ID")
			dead := 0
			for _, c := range clients {
				keyDisplay := c.Key
				if len(keyDisplay) > 12 {
					keyDisplay = keyDisplay[:12] + "..."
				}
				version := c.Version
				if version == "" {
					version = "legacy"
				}
				if c.State == daemon.StateDead {
					dead++
				}
				fmt.Printf("%-8d  %s  %-40s  %-16s  %-18s  %s\n",
					c.PID, padRight(daemonStateLabel(c.State), 6),
					c.Backend, keyDisplay, version, c.MachineID)
			}
			if dead > 0 {
				fmt.Printf("\n有 %d 个已经死掉了。用 blade daemon prune 清掉记录。\n", dead)
			}
			return nil
		},
	}
}

// daemonStateLabel 把内部状态翻成给人看的话。
func daemonStateLabel(state string) string {
	switch state {
	case daemon.StateRunning:
		return "运行中"
	case daemon.StateDead:
		return "死掉了"
	default:
		// 连不上后端就是连接中——它一直在重试。
		return "连接中"
	}
}

func newDaemonPruneCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "prune",
		Short: "清掉已经死掉的 daemon client 记录",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			removed := daemon.PruneDeadClients(bladeHome())
			if removed == 0 {
				fmt.Println("没有需要清理的记录")
				return nil
			}
			fmt.Printf("已清掉 %d 条记录\n", removed)
			return nil
		},
	}
}

func newDaemonKillCmd() *cobra.Command {
	var all bool
	cmd := &cobra.Command{
		Use:   "kill [pid]",
		Short: "停止 daemon client",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			bh := bladeHome()
			if all {
				n := daemon.KillAllClients(bh)
				fmt.Fprintf(os.Stderr, "已停止 %d 个 daemon client\n", n)
				return nil
			}
			if len(args) == 0 {
				return fmt.Errorf("请指定 PID 或使用 --all")
			}
			pid, err := strconv.Atoi(args[0])
			if err != nil {
				return fmt.Errorf("invalid PID: %s", args[0])
			}
			return daemon.KillClient(bh, pid)
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "停止所有 daemon client")
	return cmd
}
