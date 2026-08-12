package main

import (
	"fmt"
	"os"

	"github.com/so2liu/blade-agent/cli/internal/cmd"
)

func main() {
	if err := cmd.NewRoot().Execute(); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(cmd.ExitCodeFor(err))
	}
}
