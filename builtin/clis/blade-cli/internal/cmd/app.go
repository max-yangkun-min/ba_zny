package cmd

import "github.com/spf13/cobra"

// newAppCmd is the `blade app` command group: 软件工厂应用的上线（deploy）和
// 应用市场上架（publish）两条独立流程，分别转发到 blade-agent server 的
// /api/deploy-to-os 和 /api/market-publish 代理接口（服务端持有
// BLADE_OS_SERVICE_TOKEN，沙盒和 CLI 全程碰不到 blade-os 的服务令牌——延续
// 已废弃的旧 `blade deploy` 命令留下的边界教训，新命令不直接摸 blade-os）。
//
// 子命令名照抄 deploy.sh/publish.sh 现有的 action 名字，不重新发明动词，
// SKILL.md 里的调用方式基本是无脑替换：
// `bash .../deploy.sh up ...` -> `blade app deploy up ...`。
func newAppCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "app",
		Short: "软件工厂应用：上线（deploy）与应用市场上架（publish）",
	}
	c.AddCommand(newAppDeployCmd())
	c.AddCommand(newAppPublishCmd())
	return c
}
