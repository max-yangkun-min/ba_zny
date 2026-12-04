package execution

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/sandboxcluster"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"golang.org/x/text/encoding/unicode"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type sandboxServiceEnvironment struct {
	spec          serverapi.SandboxServiceSpec
	containerID   string
	temporary     bool
	mu            sync.Mutex
	prepare       func(context.Context) (serverapi.PreparedSandbox, error)
	closed        bool
	prepareAssets func(context.Context, sandboxcluster.Route) error
	target        string
	routeToken    string
	route         sandboxcluster.Route
	routeMu       sync.Mutex
}

func newSandboxServiceEnvironment(spec serverapi.SandboxServiceSpec) *sandboxServiceEnvironment {
	return &sandboxServiceEnvironment{spec: spec}
}

func (s *sandboxServiceEnvironment) connection(ctx context.Context) (grpc.ClientConnInterface, string, error) {
	token := strings.TrimSpace(os.Getenv("BLADE_SANDBOX_SERVICE_TOKEN"))
	s.routeMu.Lock()
	defer s.routeMu.Unlock()
	if s.target == "" {
		if token == "" && !sandboxcluster.Enabled() {
			return nil, "", errors.New("sandbox service runner connection is not configured")
		}
		route, err := sandboxcluster.Resolve(ctx, s.spec.UserID)
		if err != nil {
			return nil, "", err
		}
		s.target = route.GRPCEndpoint
		s.routeToken = route.ServiceToken
		s.route = route
	}
	if s.routeToken != "" {
		token = s.routeToken
	}
	if token == "" {
		return nil, "", errors.New("sandbox service runner credential is unavailable")
	}
	conn, err := sandboxcluster.Connection(s.target)
	if err != nil {
		return nil, "", fmt.Errorf("connect sandbox service: %w", err)
	}
	return conn, token, nil
}

func (s *sandboxServiceEnvironment) rpcContext(ctx context.Context, token string) context.Context {
	return metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
}

func (s *sandboxServiceEnvironment) EnsureRunning(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ErrDisconnected
	}
	if s.containerID != "" {
		return nil
	}
	if s.prepare != nil {
		prepared, err := s.prepare(ctx)
		if err != nil {
			return err
		}
		if prepared.ContainerID == "" {
			return errors.New("sandbox preparation returned an empty container id")
		}
		if prepared.Route.GRPCEndpoint == "" || prepared.Route.ServiceToken == "" || prepared.Spec.UserID == "" {
			return errors.New("sandbox preparation returned an incomplete node binding")
		}
		s.routeMu.Lock()
		s.route = prepared.Route
		s.target = prepared.Route.GRPCEndpoint
		s.routeToken = prepared.Route.ServiceToken
		s.routeMu.Unlock()
		s.spec = prepared.Spec
		s.containerID = prepared.ContainerID
		s.temporary = s.spec.TemporaryTaskID != ""
		return nil
	}
	conn, token, err := s.connection(ctx)
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(s.rpcContext(ctx, token), 60*time.Second)
	defer cancel()
	lifecycle := bsspb.NewLifecycleServiceClient(conn)
	ensure := func() (*bsspb.EnsureRunningResponse, error) {
		if s.spec.TemporaryTaskID != "" {
			return lifecycle.EnsureTemporary(callCtx, &bsspb.EnsureTemporaryRequest{
				UserId: s.spec.UserID, TaskId: s.spec.TemporaryTaskID, ImageTag: s.spec.ImageTag,
			})
		}
		return lifecycle.EnsureRunning(callCtx, &bsspb.EnsureRunningRequest{
			UserId: s.spec.UserID, ImageTag: s.spec.ImageTag, SandboxType: s.spec.SandboxType,
		})
	}
	resp, err := ensure()
	if status.Code(err) == codes.FailedPrecondition && status.Convert(err).Message() == "sandbox_assets_not_ready" && s.prepareAssets != nil {
		s.routeMu.Lock()
		route := s.route
		s.routeMu.Unlock()
		if err := s.prepareAssets(callCtx, route); err != nil {
			return err
		}
		// BSS guarantees this sentinel precedes creation. Retry the same lifecycle
		// client once; never re-resolve placement or replay a user command.
		resp, err = ensure()
	}
	if err != nil {
		return fmt.Errorf("prepare BSS sandbox: %w", err)
	}
	if resp.GetContainerId() == "" {
		return errors.New("sandbox service returned an empty container id")
	}
	s.containerID = resp.GetContainerId()
	s.temporary = s.spec.TemporaryTaskID != ""
	return nil
}

func (s *sandboxServiceEnvironment) id(ctx context.Context) (string, grpc.ClientConnInterface, string, error) {
	if err := s.EnsureRunning(ctx); err != nil {
		return "", nil, "", err
	}
	conn, token, err := s.connection(ctx)
	if err != nil {
		return "", nil, "", err
	}
	s.mu.Lock()
	id := s.containerID
	s.mu.Unlock()
	return id, conn, token, nil
}

func (s *sandboxServiceEnvironment) Close() error {
	s.mu.Lock()
	s.closed = true
	temporary, containerID := s.temporary, s.containerID
	userID, taskID := s.spec.UserID, s.spec.TemporaryTaskID
	s.mu.Unlock()
	if temporary && taskID != "" && containerID != "" {
		conn, token, err := s.connection(context.Background())
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(s.rpcContext(context.Background(), token), 60*time.Second)
		defer cancel()
		_, err = bsspb.NewLifecycleServiceClient(conn).RemoveTemporary(ctx, &bsspb.RemoveTemporaryRequest{
			UserId: userID, TaskId: taskID, ExpectedContainerId: containerID,
		})
		if err != nil {
			return fmt.Errorf("remove temporary BSS sandbox: %w", err)
		}
	}
	return nil
}

func (s *sandboxServiceEnvironment) Execute(ctx context.Context, cmd Command, output func([]byte)) (CommandResult, error) {
	containerID, conn, token, err := s.id(ctx)
	if err != nil {
		return CommandResult{}, err
	}
	cwd := cmd.CWD
	if cwd == "" {
		cwd = "/root"
	}
	command := "mkdir -p " + shellQuote(cwd) + " && cd " + shellQuote(cwd) + " && " + cmd.Text
	prefix, callEnv := bssCallEnvironment(cmd.Env)
	command = prefix + command
	callCtx := s.rpcContext(ctx, token)
	if cmd.Timeout > 0 {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(callCtx, cmd.Timeout+time.Second)
		defer cancel()
	}
	resp, err := bsspb.NewExecServiceClient(conn).RunCommand(callCtx, &bsspb.RunCommandRequest{
		ContainerId: containerID, Command: command, Cwd: "/root", TimeoutSec: cmd.Timeout.Seconds(), Env: callEnv, MaxOutputBytes: maxCommandOutputBytes,
	})
	if err != nil {
		return CommandResult{}, errors.Join(ErrResultUnknown, err)
	}
	if resp.GetDaemonAvailable() {
		capture := commandOutput{emit: output}
		capture.write([]byte(resp.GetOutput()))
		exit := int(resp.GetExitCode())
		return capture.finish(CommandResult{ExitCode: &exit, Output: resp.GetOutput(), TimedOut: resp.GetTimedOut(), Truncated: resp.GetTruncated()}), nil
	}
	return s.executeStreaming(ctx, conn, token, containerID, cwd, cmd, output, nil)
}

func bssCallEnvironment(env map[string]string) (string, map[string]string) {
	value, ok := env["PATH"]
	if !ok {
		return "", env
	}
	const key = "BLADE_INTERNAL_EXEC_PATH"
	copy := make(map[string]string, len(env)+1)
	for name, value := range env {
		copy[name] = value
	}
	copy[key] = value
	return `export PATH="$` + key + `"; unset ` + key + `; `, copy
}

func (s *sandboxServiceEnvironment) executeStreaming(ctx context.Context, conn grpc.ClientConnInterface, token, containerID, cwd string, cmd Command, output func([]byte), stdout func([]byte)) (CommandResult, error) {
	script, err := shellCommand(cwd, cmd.Text, cmd.Env)
	if err != nil {
		return CommandResult{}, err
	}
	service := bsspb.NewExecServiceClient(conn)
	started, err := service.Start(s.rpcContext(ctx, token), &bsspb.StartRequest{ContainerId: containerID, Cmd: []string{"/bin/sh", "-c", script}})
	if err != nil {
		return CommandResult{}, err
	}
	if started.GetExecId() == "" {
		return CommandResult{}, errors.Join(ErrResultUnknown, errors.New("sandbox service returned an empty exec id"))
	}
	confirmStopped := func(cause error) error {
		stopCtx, stopCancel := context.WithTimeout(s.rpcContext(context.Background(), token), 3*time.Second)
		_, signalErr := service.Signal(stopCtx, &bsspb.SignalRequest{ExecId: started.GetExecId(), Signal: "SIGKILL"})
		stopCancel()
		if signalErr != nil {
			return errors.Join(ErrStopUnconfirmed, cause, signalErr)
		}
		confirmCtx, confirmCancel := context.WithTimeout(s.rpcContext(context.Background(), token), 3*time.Second)
		defer confirmCancel()
		confirmation, attachErr := service.Attach(confirmCtx, &bsspb.AttachRequest{ExecId: started.GetExecId()})
		if attachErr != nil {
			return errors.Join(ErrStopUnconfirmed, cause, attachErr)
		}
		for {
			chunk, recvErr := confirmation.Recv()
			if recvErr != nil {
				return errors.Join(ErrStopUnconfirmed, cause, recvErr)
			}
			if chunk.GetClosed() {
				return cause
			}
		}
	}
	streamCtx := s.rpcContext(ctx, token)
	var cancel context.CancelFunc
	if cmd.Timeout > 0 {
		streamCtx, cancel = context.WithTimeout(streamCtx, cmd.Timeout)
		defer cancel()
	}
	stream, err := service.Attach(streamCtx, &bsspb.AttachRequest{ExecId: started.GetExecId()})
	if err != nil {
		return CommandResult{}, confirmStopped(err)
	}
	var outputText strings.Builder
	outputCapture := commandOutput{emit: output}
	for {
		chunk, recvErr := stream.Recv()
		if recvErr != nil {
			if errors.Is(recvErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
				stopErr := confirmStopped(recvErr)
				if errors.Is(stopErr, ErrStopUnconfirmed) {
					return CommandResult{}, stopErr
				}
				return outputCapture.finish(CommandResult{Output: outputText.String(), TimedOut: true}), nil
			}
			stopErr := confirmStopped(recvErr)
			if errors.Is(stopErr, ErrStopUnconfirmed) {
				return CommandResult{}, stopErr
			}
			return CommandResult{}, stopErr
		}
		if stdout != nil {
			stdout(chunk.GetStdout())
		}
		data := append(append([]byte(nil), chunk.GetStdout()...), chunk.GetStderr()...)
		if len(data) > 0 {
			remaining := maxCommandOutputBytes - outputText.Len()
			if remaining > 0 {
				prefix := data
				if len(prefix) > remaining {
					prefix = prefix[:remaining]
				}
				outputText.Write(prefix)
			}
			outputCapture.write(data)
		}
		if chunk.GetClosed() {
			exit := int(chunk.GetExitCode())
			return outputCapture.finish(CommandResult{ExitCode: &exit, Output: outputText.String()}), nil
		}
	}
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func shellQuote(value string) string { return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'" }

func shellCommand(cwd, command string, env map[string]string) (string, error) {
	var b strings.Builder
	for key, value := range env {
		if !envName.MatchString(key) {
			return "", fmt.Errorf("invalid environment variable name %q", key)
		}
		fmt.Fprintf(&b, "export %s=%s; ", key, shellQuote(value))
	}
	fmt.Fprintf(&b, "mkdir -p %s && cd %s && %s", shellQuote(cwd), shellQuote(cwd), command)
	return b.String(), nil
}

func (s *sandboxServiceEnvironment) fileClient(ctx context.Context) (string, bsspb.FileServiceClient, context.Context, error) {
	id, conn, token, err := s.id(ctx)
	if err != nil {
		return "", nil, nil, err
	}
	return id, bsspb.NewFileServiceClient(conn), s.rpcContext(ctx, token), nil
}

func (s *sandboxServiceEnvironment) ReadFile(ctx context.Context, name string, maxBytes int) ([]byte, error) {
	return s.readFile(ctx, name, "", maxBytes)
}

func (s *sandboxServiceEnvironment) readFile(ctx context.Context, name, workspaceRoot string, maxBytes int) ([]byte, error) {
	id, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return nil, err
	}
	request := &bsspb.ReadFileRequest{
		ContainerId: id, Path: path.Clean(name), WorkspaceRoot: workspaceRoot,
	}
	var stream grpc.ServerStreamingClient[bsspb.ReadFileChunk]
	if workspaceRoot != "" {
		stream, err = client.ReadWorkspaceFile(callCtx, request)
	} else {
		stream, err = client.ReadFile(callCtx, request)
	}
	if err != nil {
		return nil, err
	}
	var data []byte
	for {
		chunk, recvErr := stream.Recv()
		if errors.Is(recvErr, io.EOF) {
			break
		}
		if recvErr != nil {
			return nil, recvErr
		}
		data = append(data, chunk.GetData()...)
		if maxBytes > 0 && len(data) > maxBytes {
			return nil, fmt.Errorf("file exceeds read limit: %d > %d", len(data), maxBytes)
		}
	}
	return data, nil
}

func (s *sandboxServiceEnvironment) WriteFile(ctx context.Context, name string, data []byte, tags ...string) error {
	return s.writeFile(ctx, name, "", data, tags...)
}

func (s *sandboxServiceEnvironment) writeFile(ctx context.Context, name, workspaceRoot string, data []byte, tags ...string) error {
	id, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return err
	}
	return WriteSandboxFile(callCtx, client, id, path.Clean(name), workspaceRoot, bytes.NewReader(data), tags...)
}

// ReadFileStream retains one bounded chunk and validates the source version and
// checksum through the already prepared BSS runtime; it never spools to BA disk.
func (s *sandboxServiceEnvironment) ReadFileStream(ctx context.Context, name string) (*FileStream, error) {
	binding, err := CodeModeBinding(ctx, s)
	if err != nil {
		return nil, err
	}
	client, err := binding.dial(ctx)
	if err != nil {
		return nil, err
	}
	return openFileStream(ctx, path.Clean(name), func(ctx context.Context, params daemonrpc.FileChunkParams) (*bsspb.RuntimeReadChunkResult, error) {
		result, err := client.Call(ctx, "read-chunk-"+newID(), daemonrpc.MethodReadFileChunk, params, nil)
		return result.GetReadFileChunk(), err
	}, client.Close)
}

// A text page still hashes the complete source, but retains only one gRPC
// chunk plus ReadTextPage's bounded line/page buffers, never the whole file.
func (s *sandboxServiceEnvironment) ReadText(ctx context.Context, name string, offset, limit int) (TextPage, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	id, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return TextPage{}, err
	}
	stream, err := client.ReadFile(callCtx, &bsspb.ReadFileRequest{ContainerId: id, Path: path.Clean(name)})
	if err != nil {
		return TextPage{}, err
	}
	return daemonrpc.ReadTextPage(unicode.UTF8.NewDecoder().Reader(&bssFileReader{stream: stream}), offset, limit)
}

type bssFileReader struct {
	stream    grpc.ServerStreamingClient[bsspb.ReadFileChunk]
	remaining []byte
}

func (r *bssFileReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for len(r.remaining) == 0 {
		chunk, err := r.stream.Recv()
		if err != nil {
			return 0, err
		}
		r.remaining = chunk.GetData()
	}
	n := copy(p, r.remaining)
	r.remaining = r.remaining[n:]
	return n, nil
}

func (s *sandboxServiceEnvironment) ReadWorkspaceFile(ctx context.Context, name, root string, maxBytes int) ([]byte, error) {
	workspacePath, err := resolveWorkspacePath(name, root)
	if err != nil {
		return nil, err
	}
	return s.readFile(ctx, workspacePath, path.Clean(root), maxBytes)
}

func (s *sandboxServiceEnvironment) WriteWorkspaceFile(ctx context.Context, name, root string, data []byte, tags ...string) error {
	workspacePath, err := resolveWorkspacePath(name, root)
	if err != nil {
		return err
	}
	return s.writeFile(ctx, workspacePath, path.Clean(root), data, tags...)
}

// workspaceRemover is implemented by environments that can enforce a workspace
// boundary on removal. The lite environment has one root per user, so its
// Remove already applies the boundary and needs no second check.
type workspaceRemover interface {
	RemoveWorkspaceFile(context.Context, string, string) error
}

func (s *sandboxServiceEnvironment) RemoveWorkspaceFile(ctx context.Context, name, root string) error {
	container, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return err
	}
	info, err := client.Stat(callCtx, &bsspb.StatRequest{ContainerId: container, Path: name, WorkspaceRoot: root})
	if err != nil || !info.GetExists() {
		return err
	}
	if info.GetIsDir() {
		return errors.New("recorded file is now a directory")
	}
	_, err = client.Remove(callCtx, &bsspb.RemoveRequest{ContainerId: container, Path: name, WorkspaceRoot: root})
	return err
}

// RemoveWorkspaceFile deletes a recorded workspace file through the environment.
//
// It goes through an interface rather than a type switch so a second environment
// cannot be added and silently fail here: an environment without the method
// returns an explicit error instead of doing nothing.
func RemoveWorkspaceFile(ctx context.Context, env Environment, name, root string) error {
	if remover, ok := env.(workspaceRemover); ok {
		return remover.RemoveWorkspaceFile(ctx, name, root)
	}
	return errors.New("workspace file removal requires BSS")
}

func resolveWorkspacePath(name, root string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("workspace root is required")
	}
	cleanRoot := path.Clean(root)
	cleanName := path.Clean(name)
	if !path.IsAbs(cleanName) {
		cleanName = path.Join(cleanRoot, cleanName)
	}
	if cleanName != cleanRoot && !strings.HasPrefix(cleanName, strings.TrimSuffix(cleanRoot, "/")+"/") {
		return "", errors.New("path outside workspace root")
	}
	return cleanName, nil
}

func (s *sandboxServiceEnvironment) List(ctx context.Context, name string) ([]FileEntry, error) {
	return s.list(ctx, path.Clean(name), "")
}

// workspaceLister is the listing counterpart of workspaceRemover.
type workspaceLister interface {
	ListWorkspaceFiles(context.Context, string, string) ([]FileEntry, error)
}

func (s *sandboxServiceEnvironment) ListWorkspaceFiles(ctx context.Context, name, root string) ([]FileEntry, error) {
	name, err := resolveWorkspacePath(name, root)
	if err != nil {
		return nil, err
	}
	return s.list(ctx, name, path.Clean(root))
}

func ListWorkspaceFiles(ctx context.Context, env Environment, name, root string) ([]FileEntry, error) {
	if lister, ok := env.(workspaceLister); ok {
		return lister.ListWorkspaceFiles(ctx, name, root)
	}
	return nil, errors.New("workspace listing requires BSS")
}

func (s *sandboxServiceEnvironment) list(ctx context.Context, name, root string) ([]FileEntry, error) {
	id, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return nil, err
	}
	resp, err := client.List(callCtx, &bsspb.ListRequest{ContainerId: id, Path: name, WorkspaceRoot: root})
	if err != nil {
		return nil, err
	}
	entries := make([]FileEntry, 0, len(resp.GetEntries()))
	for _, entry := range resp.GetEntries() {
		entries = append(entries, FileEntry{Name: entry.GetName(), IsDir: entry.GetIsDir(), Size: entry.GetSizeBytes()})
	}
	return entries, nil
}

func (s *sandboxServiceEnvironment) Stat(ctx context.Context, name string) (FileInfo, error) {
	id, client, callCtx, err := s.fileClient(ctx)
	if err != nil {
		return FileInfo{}, err
	}
	resp, err := client.Stat(callCtx, &bsspb.StatRequest{ContainerId: id, Path: path.Clean(name)})
	if err != nil {
		return FileInfo{}, err
	}
	return FileInfo{Exists: resp.GetExists(), IsDir: resp.GetIsDir(), Size: resp.GetSizeBytes(), CanonicalPath: path.Clean(name)}, nil
}
