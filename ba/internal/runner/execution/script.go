package execution

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const ScriptOutputBytes = 100 * 1024

type ScriptResult struct {
	CommandResult
	Stdout          string
	StdoutTruncated bool
}

// ExecuteSandboxScript runs without a model and bounds output before BSS buffers it.
func ExecuteSandboxScript(ctx context.Context, userID, script, cwd string, timeout time.Duration, prepareAssets func(context.Context, sandboxcluster.Route) error) (ScriptResult, error) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{UserID: userID})
	environment.prepareAssets = prepareAssets
	defer environment.Close()
	containerID, conn, token, err := environment.id(ctx)
	if err != nil {
		return ScriptResult{}, err
	}
	// Keep streams separate and drain excess bytes before BSS can buffer them.
	wrapper := `{ bash -c "$1" 2> >( { head -c 102401; cat >/dev/null; } >&2); code=$?; wait; exit "$code"; } | { head -c 102401; cat >/dev/null; }; exit "${PIPESTATUS[0]}"`
	var stdout []byte
	command, err := environment.executeStreaming(ctx, conn, token, containerID, cwd, Command{Text: "bash -c " + shellQuote(wrapper) + " script " + shellQuote(script), CWD: cwd, Timeout: timeout}, nil, func(data []byte) {
		remaining := ScriptOutputBytes + 1 - len(stdout)
		if remaining > 0 {
			stdout = append(stdout, data[:min(len(data), remaining)]...)
		}
	})
	result := ScriptResult{CommandResult: command, StdoutTruncated: len(stdout) > ScriptOutputBytes}
	result.Stdout = strings.ToValidUTF8(string(stdout[:min(len(stdout), ScriptOutputBytes)]), "�")
	if errors.Is(err, context.DeadlineExceeded) || status.Code(err) == codes.DeadlineExceeded {
		result.TimedOut = true
	}
	if result.Truncated || len(result.Output) >= ScriptOutputBytes {
		result.Output = strings.ToValidUTF8(result.Output[:min(len(result.Output), ScriptOutputBytes)], "�") + "\n... (output limit reached)"
	}
	return result, err
}
