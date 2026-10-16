package cmd

import "github.com/spf13/cobra"

func newAppCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "app",
		Short: "软件工厂应用：上线（deploy）与应用市场上架（publish）",
	}
	c.AddCommand(newAppDeployCmd())
	c.AddCommand(newAppPublishCmd())
	return c
}
