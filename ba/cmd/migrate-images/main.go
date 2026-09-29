// migrate-images is run while the server and runner are stopped during the
// runtime switch. Repeating it is safe: MigrateImages skips converted files.
package main

import (
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"os"
	"path/filepath"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: migrate-images WORKSPACE")
		os.Exit(2)
	}
	workspace := os.Args[1]
	dirs, err := os.ReadDir(workspace)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	failures := 0
	for _, dir := range dirs {
		if !dir.IsDir() {
			continue
		}
		name := dir.Name()
		if _, err = os.Stat(filepath.Join(workspace, name, ".blade", "history")); os.IsNotExist(err) {
			continue
		} else if err != nil {
			fmt.Fprintf(os.Stderr, "%s: %v\n", name, err)
			failures++
			continue
		}
		if err = sessions.MigrateImages(workspace, name, true); err != nil {
			fmt.Fprintf(os.Stderr, "%s: %v\n", name, err)
			failures++
		}
	}
	if failures > 0 {
		os.Exit(1)
	}
}
