package cmd

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/daemon"
	"github.com/spf13/cobra"
)

func newDaemonCmd() *cobra.Command {
	// 保留直接 `blade daemon --sock` 调用的向后兼容（沙盒内使用）
	var sockPath string
	var workspace string
	var home string
	var tcpListen string

	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "平台内部运行时（不供智能体调用）",
		Long: `平台内部运行时，由 Blade Agent 平台自动启动和维护，不供智能体调用。
该命令不能启动 Blade Agent 后端，也不是应用服务的启动入口。`,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// 向后兼容：直接带 --sock 或 --tcp 时走 listen 模式。
			// 沙盒 runner daemon 只用 TCP，不带 --sock。
			if sockPath != "" || tcpListen != "" {
				// The TCP token belongs to the daemon, never to commands or terminals
				// spawned by it (including paths that inherit the process environment).
				token := takeSandboxDaemonToken()
				return daemon.Run(context.Background(), daemon.Config{
					SockPath:  sockPath,
					Workspace: workspace,
					Home:      home,
					TCPListen: tcpListen,
					Token:     token,
				})
			}
			return cmd.Help()
		},
	}
	cmd.Flags().StringVar(&sockPath, "sock", "", "unix socket 路径（listen 模式）")
	cmd.Flags().StringVar(&workspace, "workspace", "", "工作区根目录，默认当前目录")
	cmd.Flags().StringVar(&home, "home", "/root", "允许访问的 home 根目录")
	cmd.Flags().StringVar(&tcpListen, "tcp", "", "平台内部 TCP 监听地址（需注入沙盒令牌）")

	cmd.AddCommand(newDaemonConnectCmd())
	cmd.AddCommand(newDaemonListCmd())
	cmd.AddCommand(newDaemonKillCmd())
	cmd.AddCommand(newDaemonStartCmd())
	cmd.AddCommand(newDaemonRestartCmd())
	cmd.AddCommand(newDaemonUpgradeCmd())
	cmd.AddCommand(newDaemonPruneCmd())
	cmd.AddCommand(newDaemonLogCmd())
	return cmd
}

func takeSandboxDaemonToken() string {
	token := os.Getenv("BLADE_SANDBOX_DAEMON_TOKEN")
	_ = os.Unsetenv("BLADE_SANDBOX_DAEMON_TOKEN")
	return token
}

func newDaemonLogCmd() *cobra.Command {
	var follow bool
	return &cobra.Command{Use: "log <ID|PID>", Short: "查看 daemon client 日志", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		record, ok := daemon.FindRecord(bladeHome(), args[0])
		if !ok {
			return fmt.Errorf("找不到 %s，用 blade daemon list 看 ID", args[0])
		}
		path := filepath.Join(bladeHome(), "logs", "daemon-"+record.MachineID+"-"+record.Key+".log")
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		if _, err = io.Copy(os.Stdout, f); err != nil {
			return err
		}
		if !follow {
			return nil
		}
		for {
			_, err = io.Copy(os.Stdout, f)
			if err != nil && err != io.EOF {
				return err
			}
			time.Sleep(time.Second)
		}
	}}
}

func newDaemonConnectCmd() *cobra.Command {
	var backend string
	var key string
	var workspace string
	var detach bool
	var managed bool
	var managedParentPID int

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
				Backend:          backend,
				Key:              key,
				Workspace:        workspace,
				Detach:           detach,
				Managed:          managed,
				ManagedParentPID: managedParentPID,
			})
		},
	}
	cmd.Flags().StringVar(&backend, "backend", "", "Blade Agent 后端地址")
	cmd.Flags().StringVar(&key, "key", "", "daemon 连接密钥 (dk_xxx)")
	cmd.Flags().StringVar(&workspace, "workspace", "", "工作区根目录，默认当前目录")
	cmd.Flags().BoolVarP(&detach, "detach", "d", false, "后台运行")
	// 桌面客户端托管模式：只接管自己托管的实例，拒绝原地自升级。供客户端主进程
	// 使用，不是给终端用户的命令。
	cmd.Flags().BoolVar(&managed, "managed", false, "作为桌面客户端托管的实例运行")
	cmd.Flags().IntVar(&managedParentPID, "managed-parent-pid", 0, "桌面客户端主进程 PID")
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
			// machine_id 放倒数第二：它定宽，让变长的 workspace 收尾，不撑歪前面的列。
			// 它是和设置页 / /api/daemon/instances 对上号的唯一依据，不能省。
			fmt.Printf("%-10s  %-8s  %s  %-30s  %-22s  %-38s  %s\n",
				"ID", "PID", padRight("状态", 6), "BACKEND", "VERSION",
				"MACHINE_ID", "WORKSPACE")
			dead := 0
			for _, c := range clients {
				if c.State == daemon.StateDead {
					dead++
				}
				fmt.Printf("%-10s  %-8d  %s  %-30s  %-22s  %-38s  %s\n",
					c.ID, c.PID, padRight(daemonStateLabel(c.State), 6),
					terminalSafe(c.Backend), daemon.VersionLabel(c.Version, c.Commit),
					terminalSafe(c.MachineID), terminalSafe(c.Workspace))
			}
			if dead > 0 {
				fmt.Printf("\n有 %d 个已经死掉了。"+
					"用 blade daemon start <ID> 重新拉起，或 blade daemon prune 清掉记录。\n", dead)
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
	case daemon.StateStopped:
		return "已停止"
	default:
		// 连不上后端就是连接中——它一直在重试。
		return "连接中"
	}
}

func newDaemonStartCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "start <ID>",
		Short: "按原配置重新拉起一个已停止的 daemon",
		Long: `用 blade daemon list 里的 ID 指定一个 daemon，按它记录的后端、密钥、
工作区重新拉起。

启动用的是**当前**的 blade 二进制，所以更新过 blade 之后 start 起来的就是新版本。`,
		Args:          cobra.ExactArgs(1),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			bh := bladeHome()
			record, ok := daemon.FindRecord(bh, args[0])
			if !ok {
				return client.NewInputError(
					"找不到 %s，用 blade daemon list 看 ID", args[0])
			}
			// stopped 和 dead 都是"没在跑"，都可以 start。区别只在前者是我们
			// 主动停的、后者是它自己没的。
			if record.State != daemon.StateDead && record.State != daemon.StateStopped {
				return client.NewInputError(
					"%s 还在运行（%s）。要换二进制请用 blade daemon restart",
					record.ID, daemonStateLabel(record.State))
			}
			pid, err := daemon.RelaunchClient(bh, record)
			if err != nil {
				return err
			}
			fmt.Printf("已启动 %s：pid=%d\n", record.ID, pid)
			return nil
		},
	}
}

func newDaemonRestartCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "restart <ID>",
		Short: "按原配置重启一个 daemon",
		Long: `停掉再按记录的配置重新拉起，配置不变。

重启用的是**当前**的 blade 二进制——更新过 blade 之后重启一次就换到新版本了。`,
		Args:          cobra.ExactArgs(1),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			bh := bladeHome()
			record, ok := daemon.FindRecord(bh, args[0])
			if !ok {
				return client.NewInputError(
					"找不到 %s，用 blade daemon list 看 ID", args[0])
			}
			if daemon.StopRecord(bh, record) {
				fmt.Printf("已停止 %s（pid=%d）\n", record.ID, record.PID)
			}
			pid, err := daemon.RelaunchClient(bh, record)
			if err != nil {
				return err
			}
			fmt.Printf("已重启 %s：pid=%d\n", record.ID, pid)
			return nil
		},
	}
}

type upgradeCheck struct {
	CurrentVersion string `json:"current_version"`
	Outdated       bool   `json:"outdated"`
	Available      bool   `json:"available"`
	Busy           bool   `json:"busy"`
	BusyReason     string `json:"busy_reason"`
	Writable       bool   `json:"writable"`
	Reason         string `json:"reason"`
}

type upgradeApply struct {
	Started    bool   `json:"started"`
	OldVersion string `json:"old_version"`
	Message    string `json:"message"`
}

func newDaemonUpgradeCmd() *cobra.Command {
	var force bool
	var checkOnly bool
	c := &cobra.Command{
		Use:   "upgrade <machine-id>",
		Short: "把某台电脑的连接程序升级到服务端提供的版本",
		Long: `下载服务端提供的连接程序并替换，然后交接：新版本先连上后端，确认之后
老版本才退出。任何一步失败都会换回原来的二进制，继续用旧版本。

用 blade daemon list 里的 MACHINE_ID 指定电脑——升级走服务端下发，指的是服务端
认得的那台电脑，不是本地的 pid 记录。

手头有命令、终端或智能体会话在跑时默认拒绝：升级要重启连接程序，那些都会被中断。
确实要打断的话加 --force。`,
		Args:          cobra.ExactArgs(1),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			api, err := newClient()
			if err != nil {
				return err
			}
			instanceID, err := resolveInstanceID(api, args[0])
			if err != nil {
				return err
			}

			var check upgradeCheck
			if err := api.Get("/api/daemon/instances/"+instanceID+"/upgrade", nil, &check); err != nil {
				return err
			}
			renderUpgradeCheck(cmd, check)
			if checkOnly {
				return nil
			}
			if !check.Available {
				return client.NewInputError("%s", check.Reason)
			}
			if !check.Outdated {
				return nil
			}
			if !check.Writable {
				return client.NewInputError("%s", check.Reason)
			}
			if check.Busy && !force {
				return client.NewInputError("%s\n确实要现在升级请加 --force", check.BusyReason)
			}

			var applied upgradeApply
			if err := api.Post("/api/daemon/instances/"+instanceID+"/upgrade",
				map[string]any{"force": force}, &applied); err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "%s\n", terminalSafe(applied.Message))
			return nil
		},
	}
	c.Flags().BoolVar(&force, "force", false, "有活在跑时也强制升级")
	c.Flags().BoolVar(&checkOnly, "check", false, "只检测，不升级")
	return c
}

func renderUpgradeCheck(cmd *cobra.Command, check upgradeCheck) {
	out := cmd.OutOrStdout()
	fmt.Fprintf(out, "当前版本：%s\n", terminalSafe(check.CurrentVersion))
	switch {
	case !check.Available:
		fmt.Fprintf(out, "%s\n", terminalSafe(check.Reason))
	case check.Outdated:
		fmt.Fprintln(out, "与服务端提供的版本不一致，可以升级")
	default:
		fmt.Fprintln(out, "已经是服务端提供的版本")
	}
	if check.BusyReason != "" {
		fmt.Fprintf(out, "注意：%s\n", terminalSafe(check.BusyReason))
	}
}

// resolveInstanceID 把 machine-id 或实例 id 解析成服务端认得的实例 id。
func resolveInstanceID(api *client.Client, ref string) (string, error) {
	var listed struct {
		Instances []struct {
			ID        string `json:"id"`
			MachineID string `json:"machine_id"`
			Label     string `json:"label"`
		} `json:"instances"`
	}
	if err := api.Get("/api/daemon/instances", nil, &listed); err != nil {
		return "", err
	}
	for _, inst := range listed.Instances {
		if inst.ID == ref || inst.MachineID == ref {
			return inst.ID, nil
		}
	}
	return "", client.NewInputError(
		"服务端没有这台电脑：%s（用 blade daemon list 看 MACHINE_ID）", ref)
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
		Use:   "kill [ID]",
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
				return fmt.Errorf("请指定 ID 或使用 --all")
			}
			record, ok := daemon.FindRecord(bh, args[0])
			if !ok {
				return fmt.Errorf("找不到 %s，用 blade daemon list 看 ID", args[0])
			}
			return daemon.KillClient(bh, record.PID)
		},
	}
	cmd.Flags().BoolVar(&all, "all", false, "停止所有 daemon client")
	return cmd
}
