package execution

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const ScriptOutputBytes = 100 * 1024

// ExecuteSandboxScript runs without a model and bounds output before BSS buffers it.
func ExecuteSandboxScript(ctx context.Context, userID, script, cwd string, timeout time.Duration) (CommandResult, error) {
	environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{UserID: userID})
	defer environment.Close()
	wrapper := `bash -c "$1" 2>&1 | { head -c 102401; cat >/dev/null; }; exit "${PIPESTATUS[0]}"`
	var captured []byte
	result, err := environment.Execute(ctx, Command{Text: "bash -c " + shellQuote(wrapper) + " script " + shellQuote(script) + " 2>&1", CWD: cwd, Timeout: timeout}, func(data []byte) {
		remaining := ScriptOutputBytes + 1 - len(captured)
		if remaining > 0 {
			captured = append(captured, data[:min(len(data), remaining)]...)
		}
	})
	if result.Output == "" && len(captured) > 0 {
		result.Output = string(captured)
	}
	if errors.Is(err, context.DeadlineExceeded) || status.Code(err) == codes.DeadlineExceeded {
		result.TimedOut = true
	}
	if result.Truncated || len(result.Output) >= ScriptOutputBytes {
		result.Output = strings.ToValidUTF8(result.Output[:min(len(result.Output), ScriptOutputBytes)], "�") + "\n... (output limit reached)"
	}
	return result, err
}
