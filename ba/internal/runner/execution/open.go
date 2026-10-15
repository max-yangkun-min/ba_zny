package execution

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/daemonrpc"
)

func newID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// Open binds a runner execution environment to the session in spec. Address,
// container token stay within the transport adapters.
func Open(ctx context.Context, spec serverapi.RunSpec, api *serverapi.Client, key []byte) (Environment, error) {
	if spec.SandboxServiceSpec != nil {
		environment := newSandboxServiceEnvironment(*spec.SandboxServiceSpec)
		environment.prepare = func(ctx context.Context) (string, error) {
			return api.PrepareSandbox(ctx, serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID})
		}
		return environment, nil
	}
	// BSS may provide its already-created sandbox daemon binding for transports
	// that need the daemon protocol. BA only connects; BSS retains lifecycle and Docker ownership.
	if spec.SandboxAddress != "" && spec.ContainerID != "" {
		token, err := serviceauth.DaemonToken(key, spec.ContainerID)
		if err != nil {
			return nil, err
		}
		client, err := Dial(ctx, spec.SandboxAddress, token)
		if err != nil {
			return nil, err
		}
		return &sandbox{client: client}, nil
	}
	return nil, errors.New("BSS sandbox specification is required; BA no longer opens local Docker sandboxes")
}

type sandbox struct{ client *Client }

func (s *sandbox) EnsureRunning(context.Context) error { return nil } // The run spec names an already prepared sandbox.
func (s *sandbox) Close() error                        { return s.client.Close() }

func (s *sandbox) Execute(ctx context.Context, cmd Command, onOutput func([]byte)) (CommandResult, error) {
	id := newID()
	if _, err := s.client.Call(ctx, "prep-"+id, daemonrpc.MethodPrepareExecution, daemonrpc.ExecutionIDParams{ExecutionID: id}, nil); err != nil {
		return CommandResult{}, fmt.Errorf("无法准备命令执行：%w", err)
	}
	callCtx, cancel := context.WithTimeout(ctx, cmd.Timeout+time.Minute)
	defer cancel()
	output := commandOutput{emit: onOutput}
	raw, err := s.client.Call(callCtx, "cmd-"+id, daemonrpc.MethodExecuteCommand, daemonrpc.ExecuteCommandParams{ExecutionID: id, Command: cmd.Text, Cwd: cmd.CWD, TimeoutSec: cmd.Timeout.Seconds(), Env: cmd.Env, AgentAccess: true, MaxOutputBytes: maxCommandOutputBytes}, func(encoded string) {
		if data, decodeErr := base64.StdEncoding.DecodeString(encoded); decodeErr == nil {
			output.write(data)
		}
	})
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer stopCancel()
		if stopErr := s.client.Cancel(stopCtx, "stop-"+id, id); stopErr != nil {
			return CommandResult{}, errors.Join(ErrStopUnconfirmed, stopErr)
		}
	}
	if err != nil {
		return CommandResult{}, err
	}
	var result CommandResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return CommandResult{}, errors.New("命令结果格式无效")
	}
	return output.finish(result), nil
}

func (s *sandbox) ReadFile(ctx context.Context, path string, maxBytes int) ([]byte, error) {
	raw, err := s.client.Call(ctx, "read-"+newID(), daemonrpc.MethodReadFile, daemonrpc.ReadFileParams{Path: path, MaxBytes: int64(maxBytes), AgentAccess: true}, nil)
	if err != nil {
		return nil, err
	}
	var value daemonrpc.ReadFileResult
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(value.Content)
}

func (s *sandbox) WriteFile(ctx context.Context, path string, content []byte, tags ...string) error {
	params := daemonrpc.BeginFileWriteParams{Path: path, AgentAccess: true, Tags: tags}
	return s.writeFile(ctx, params, content)
}

func (s *sandbox) List(ctx context.Context, path string) ([]FileEntry, error) {
	raw, err := s.client.Call(ctx, "ls-"+newID(), daemonrpc.MethodListDir, daemonrpc.PathParams{Path: path, AgentAccess: true}, nil)
	if err != nil {
		return nil, err
	}
	var entries []FileEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	return entries, nil
}

func (s *sandbox) Stat(ctx context.Context, path string) (FileInfo, error) {
	raw, err := s.client.Call(ctx, "stat-"+newID(), daemonrpc.MethodPathInfo, daemonrpc.PathParams{Path: path, AgentAccess: true}, nil)
	if err != nil {
		return FileInfo{}, err
	}
	var info daemonrpc.PathInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return FileInfo{}, err
	}
	result := FileInfo{Exists: info.Exists, IsDir: info.IsDir, CanonicalPath: info.CanonicalPath}
	if info.Size != nil {
		result.Size = *info.Size
	}
	return result, nil
}

type resultUnknown struct{ cause error }

func (e resultUnknown) Error() string { return e.cause.Error() }
func (e resultUnknown) Is(target error) bool {
	return target == ErrResultUnknown || errors.Is(e.cause, target)
}
