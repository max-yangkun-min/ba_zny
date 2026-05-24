package cmd

import (
	"fmt"

	"github.com/spf13/cobra"
)

// 这些变量通过 ldflags 在构建时注入：
//   go build -ldflags "-X github.com/so2liu/blade-agent/cli/internal/cmd.Version=0.1.0 \
//                      -X github.com/so2liu/blade-agent/cli/internal/cmd.Commit=$(git rev-parse --short HEAD)"
var (
	Version = "dev"
	Commit  = "unknown"
)

func newVersionCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: "显示 CLI 版本号与 commit",
		RunE: func(cmd *cobra.Command, args []string) error {
			fmt.Printf("blade %s (commit %s)\n", Version, Commit)
			return nil
		},
	}
}
