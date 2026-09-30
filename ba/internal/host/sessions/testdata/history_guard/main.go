// history_guard probes the production sidecar lock from another process.
package main

import (
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func main() {
	if len(os.Args) != 4 || (os.Args[3] != "try" && os.Args[3] != "hold") {
		fmt.Fprintln(os.Stderr, "usage: history_guard workspace session_id try|hold")
		os.Exit(2)
	}
	guard, err := sessions.TryHistoryGuard(os.Args[1], os.Args[2])
	if errors.Is(err, sessions.ErrHistoryBusy) {
		fmt.Println("busy")
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("acquired")
	if os.Args[3] == "hold" {
		_, err = io.Copy(io.Discard, os.Stdin)
	}
	if closeErr := guard.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
