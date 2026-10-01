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
)

func newID() string {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(value[:])
}

// Open binds a runner execution environment to the session in spec. Address,
// container token, and desktop routing stay within the transport adapters.
func Open(ctx context.Context, spec serverapi.RunSpec, api *serverapi.Client, key []byte) (Environment, error) {
	if spec.RuntimeType == "daemon" {
		return &desktop{api: api, lookup: serverapi.Lookup{SessionID: spec.SessionID, UserID: spec.UserID}}, nil
	}
	if spec.RuntimeType != "sandbox" || spec.SandboxAddress == "" || spec.ContainerID == "" {
		return nil, errors.New("sandbox execution endpoint is unavailable")
	}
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

type sandbox struct{ client *Client }

func (s *sandbox) EnsureRunning(context.Context) error { return nil } // The run spec names an already prepared sandbox.
func (s *sandbox) Close() error                        { return s.client.Close() }

func (s *sandbox) Execute(ctx context.Context, cmd Command, onOutput func([]byte)) (CommandResult, error) {
	id := newID()
	if _, err := s.client.Call(ctx, "prep-"+id, "prepare_execution", map[string]string{"execution_id": id}, nil); err != nil {
		return CommandResult{}, fmt.Errorf("无法准备命令执行：%w", err)
	}
	callCtx, cancel := context.WithTimeout(ctx, cmd.Timeout+time.Minute)
	defer cancel()
	output := commandOutput{emit: onOutput}
	raw, err := s.client.Call(callCtx, "cmd-"+id, "execute_command", map[string]any{
		"execution_id": id, "command": cmd.Text, "cwd": cmd.CWD,
		"timeout_sec": cmd.Timeout.Seconds(), "env": cmd.Env, "agent_access": true,
		"max_output_bytes": maxCommandOutputBytes,
	}, func(encoded string) {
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
	raw, err := s.client.Call(ctx, "read-"+newID(), "read_file", map[string]any{"path": path, "max_bytes": maxBytes, "agent_access": true}, nil)
	if err != nil {
		return nil, err
	}
	var value struct {
		Content string `json:"content_base64"`
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(value.Content)
}

func (s *sandbox) WriteFile(ctx context.Context, path string, content []byte, tags ...string) error {
	params := map[string]any{
		"path": path, "content_base64": base64.StdEncoding.EncodeToString(content), "agent_access": true,
	}
	if len(tags) > 0 {
		params["tags"] = tags
	}
	_, err := s.client.Call(ctx, "write-"+newID(), "write_file", params, nil)
	return err
}

func (s *sandbox) List(ctx context.Context, path string) ([]FileEntry, error) {
	raw, err := s.client.Call(ctx, "ls-"+newID(), "list_dir", map[string]any{"path": path, "agent_access": true}, nil)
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
	raw, err := s.client.Call(ctx, "stat-"+newID(), "path_info", map[string]any{"path": path, "agent_access": true}, nil)
	if err != nil {
		return FileInfo{}, err
	}
	var info FileInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return FileInfo{}, err
	}
	return info, nil
}

type desktop struct {
	api    *serverapi.Client
	lookup serverapi.Lookup
}

type resultUnknown struct{ cause error }

func (e resultUnknown) Error() string { return e.cause.Error() }
func (e resultUnknown) Is(target error) bool {
	return target == ErrResultUnknown || errors.Is(e.cause, target)
}

func (d *desktop) EnsureRunning(ctx context.Context) error {
	_, err := d.call(ctx, "session_runtime_fence", map[string]string{"action": "open"}, 35*time.Second)
	return err
}
func (d *desktop) Close() error { return nil }

func (d *desktop) call(ctx context.Context, method string, params any, timeout time.Duration) (json.RawMessage, error) {
	if d.api == nil {
		return nil, resultUnknown{errors.New("server unavailable")}
	}
	raw, err := d.api.CallDaemon(ctx, d.lookup, method, params, timeout)
	if err != nil {
		return nil, resultUnknown{err}
	}
	var reply struct {
		OK     bool            `json:"ok"`
		Result json.RawMessage `json:"result"`
		Error  string          `json:"error"`
	}
	if err := json.Unmarshal(raw, &reply); err != nil {
		return nil, err
	}
	if !reply.OK {
		return nil, errors.New(reply.Error)
	}
	return reply.Result, nil
}

func (d *desktop) Execute(ctx context.Context, cmd Command, _ func([]byte)) (CommandResult, error) {
	id := newID()
	if _, err := d.call(ctx, "prepare_execution", map[string]string{"execution_id": id}, 10*time.Second); err != nil {
		return CommandResult{}, fmt.Errorf("无法准备命令执行：%v", err)
	}
	callCtx, cancel := context.WithTimeout(ctx, cmd.Timeout+10*time.Second)
	defer cancel()
	raw, err := d.call(callCtx, "execute_command", map[string]any{
		"execution_id": id, "command": cmd.Text, "cwd": cmd.CWD,
		"timeout_sec": cmd.Timeout.Seconds(), "env": cmd.Env, "agent_access": true,
		"max_output_bytes": maxCommandOutputBytes,
	}, cmd.Timeout+10*time.Second)
	if err != nil {
		return CommandResult{}, resultUnknown{err}
	}
	var result CommandResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return CommandResult{}, errors.New("命令结果格式无效")
	}
	return (&commandOutput{}).finish(result), nil
}

func (d *desktop) ReadFile(ctx context.Context, path string, maxBytes int) ([]byte, error) {
	raw, err := d.call(ctx, "read_file", map[string]any{"path": path, "max_bytes": maxBytes, "agent_access": true}, 120*time.Second)
	if err != nil {
		return nil, err
	}
	var value struct {
		Content string `json:"content_base64"`
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(value.Content)
}

func (d *desktop) WriteFile(ctx context.Context, path string, content []byte, _ ...string) error {
	_, err := d.call(ctx, "write_file", map[string]any{
		"path": path, "content_base64": base64.StdEncoding.EncodeToString(content), "agent_access": true,
	}, 120*time.Second)
	return err
}

func (d *desktop) List(ctx context.Context, path string) ([]FileEntry, error) {
	raw, err := d.call(ctx, "list_dir", map[string]any{"path": path, "agent_access": true}, 120*time.Second)
	if err != nil {
		return nil, err
	}
	var entries []FileEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	return entries, nil
}

func (d *desktop) Stat(ctx context.Context, path string) (FileInfo, error) {
	raw, err := d.call(ctx, "path_info", map[string]any{"path": path, "agent_access": true}, 120*time.Second)
	if err != nil {
		return FileInfo{}, err
	}
	var info FileInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return FileInfo{}, err
	}
	return info, nil
}
