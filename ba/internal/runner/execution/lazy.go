package execution

import (
	"context"
	"errors"
	hostSandbox "github.com/blade-hq/blade-agent/ba/internal/host/sandbox"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"sync"
	"time"
)

type lazySandbox struct {
	spec        serverapi.RunSpec
	key         []byte
	workspace   string
	mu          sync.Mutex
	environment *sandbox
	closed      bool
}

// Connection preparation is owned by the first command, including stdio.
// HTTP/Context/file operations never call this method.
func (s *lazySandbox) EnsureRunning(context.Context) error { return nil }
func (s *lazySandbox) commandEnvironment(ctx context.Context) (*sandbox, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, ErrDisconnected
	}
	if s.environment != nil {
		return s.environment, nil
	}
	binding, err := hostSandbox.Prepare(ctx, *s.spec.SandboxSpec, s.spec.UserID, s.spec.SessionID, s.workspace,
		func(id string) (string, error) { return serviceauth.DaemonToken(s.key, id) },
		func(ctx context.Context, b hostSandbox.Binding, token string) error {
			probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			client, err := Dial(probeCtx, b.Address, token)
			if err != nil {
				return err
			}
			defer client.Close()
			_, err = client.Call(probeCtx, newID(), "ping", map[string]any{}, nil)
			return err
		})
	if err != nil {
		return nil, err
	}
	token, err := serviceauth.DaemonToken(s.key, binding.ContainerID)
	if err != nil {
		return nil, err
	}
	client, err := Dial(ctx, binding.Address, token)
	if err != nil {
		return nil, err
	}
	s.environment = &sandbox{client: client}
	return s.environment, nil
}
func (s *lazySandbox) Execute(ctx context.Context, cmd Command, output func([]byte)) (CommandResult, error) {
	env, err := s.commandEnvironment(ctx)
	if err != nil {
		return CommandResult{}, err
	}
	return env.Execute(ctx, cmd, output)
}
func (s *lazySandbox) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.environment != nil {
		return s.environment.Close()
	}
	return nil
}

var errRuntimePath = errors.New("这个路径只在运行环境内可见，请先执行命令准备运行环境，或使用工作区文件路径")

type workspaceKey struct{}

func WithWorkspace(ctx context.Context, workspace string) context.Context {
	return context.WithValue(ctx, workspaceKey{}, workspace)
}
func WorkspaceFromContext(ctx context.Context) string {
	value, _ := ctx.Value(workspaceKey{}).(string)
	return value
}
