package daemon

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Config struct {
	SockPath  string
	Workspace string
	Home      string
}

type Server struct {
	sockPath      string
	workspace     string
	home          string
	readOnlyRoots []string
	mu            sync.RWMutex
	extraRoots    []string // client 模式：白名单路径
}

const sandboxMetaRoot = "/opt/blade/sandbox-meta"

type request struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

type response struct {
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
	Code   string `json:"code,omitempty"`
}

type writeFileParams struct {
	Path          string `json:"path"`
	ContentBase64 string `json:"content_base64"`
}

type readFileParams struct {
	Path string `json:"path"`
}

type listDirParams struct {
	Path string `json:"path"`
}

type listDirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size"`
}

type initSessionParams struct {
	SessionID string `json:"session_id"`
}

type executeCommandParams struct {
	Command    string            `json:"command"`
	Cwd        string            `json:"cwd"`
	TimeoutSec float64           `json:"timeout_sec"`
	Env        map[string]string `json:"env"`
}

func Run(ctx context.Context, cfg Config) error {
	if strings.TrimSpace(cfg.SockPath) == "" {
		return errors.New("sock path is required")
	}
	workspace := strings.TrimSpace(cfg.Workspace)
	if workspace == "" {
		var err error
		workspace, err = os.Getwd()
		if err != nil {
			return fmt.Errorf("get cwd: %w", err)
		}
	}
	home := strings.TrimSpace(cfg.Home)
	if home == "" {
		home = "/root"
	}
	server := &Server{
		sockPath:  cfg.SockPath,
		workspace: filepath.Clean(workspace),
		home:      filepath.Clean(home),
		readOnlyRoots: []string{
			filepath.Clean(sandboxMetaRoot),
		},
	}
	return server.run(ctx)
}

func (s *Server) run(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Dir(s.sockPath), 0o700); err != nil {
		return fmt.Errorf("mkdir sock dir: %w", err)
	}
	if err := os.Chmod(filepath.Dir(s.sockPath), 0o700); err != nil {
		fmt.Fprintf(os.Stderr, "warning: chmod socket dir %s failed: %v\n", filepath.Dir(s.sockPath), err)
	}
	_ = os.Remove(s.sockPath)
	ln, err := net.Listen("unix", s.sockPath)
	if err != nil {
		return fmt.Errorf("listen unix socket: %w", err)
	}
	defer func() {
		_ = os.Remove(s.sockPath)
	}()
	// The daemon runs as root in the sandbox container, while the host backend
	// connects through the bind-mounted socket as an unprivileged user. The
	// containing host-owned directory is 0700, so this does not expose the
	// socket to other host users.
	if err := os.Chmod(s.sockPath, 0o666); err != nil {
		fmt.Fprintf(os.Stderr, "warning: chmod socket %s failed: %v\n", s.sockPath, err)
	}
	defer func() {
		_ = ln.Close()
	}()

	stopCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-stopCtx.Done()
		_ = ln.Close()
	}()

	for {
		conn, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) || stopCtx.Err() != nil {
				return nil
			}
			return fmt.Errorf("accept: %w", err)
		}
		go s.handleConn(conn)
	}
}

func (s *Server) handleConn(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	dec := json.NewDecoder(reader)
	for {
		var req request
		if err := dec.Decode(&req); err != nil {
			if errors.Is(err, io.EOF) {
				return
			}
			_ = writeResponse(conn, response{OK: false, Error: err.Error(), Code: "bad_request"})
			return
		}
		resp := s.dispatch(req)
		if err := writeResponse(conn, resp); err != nil {
			return
		}
	}
}

func writeResponse(w io.Writer, resp response) error {
	payload, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err = w.Write(payload)
	return err
}

func (s *Server) dispatch(req request) response {
	switch req.Method {
	case "ping":
		return response{OK: true, Result: map[string]string{"status": "ok"}}
	case "write_file":
		var params writeFileParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.writeFile(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"written": true}}
	case "read_file":
		var params readFileParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		data, err := s.readFile(params.Path)
		if err != nil {
			return errorResponse(err)
		}
		return response{
			OK: true,
			Result: map[string]string{
				"content_base64": base64.StdEncoding.EncodeToString(data),
			},
		}
	case "list_dir":
		var params listDirParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		rows, err := s.listDir(params.Path)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: rows}
	case "init_session":
		var params initSessionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.initSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "execute_command":
		var params executeCommandParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.executeCommand(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	default:
		return response{OK: false, Error: "unknown method", Code: "unknown_method"}
	}
}

const agentWorkspaceDirName = "智能助手工作空间"

func (s *Server) initSession(params initSessionParams) (map[string]string, error) {
	sid := strings.TrimSpace(params.SessionID)
	if sid == "" {
		return nil, errors.New("session_id is required")
	}
	sessionDir := filepath.Join(s.home, agentWorkspaceDirName, sid)
	if err := os.MkdirAll(sessionDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir session dir: %w", err)
	}
	absPath, err := filepath.Abs(sessionDir)
	if err != nil {
		absPath = sessionDir
	}
	return map[string]string{"workspace_path": absPath}, nil
}

func (s *Server) writeFile(params writeFileParams) error {
	path, err := s.resolvePath(params.Path, false)
	if err != nil {
		return err
	}
	data, err := base64.StdEncoding.DecodeString(params.ContentBase64)
	if err != nil {
		return fmt.Errorf("decode content: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("mkdir parent: %w", err)
	}
	return os.WriteFile(path, data, 0o644)
}

func (s *Server) readFile(rawPath string) ([]byte, error) {
	text := strings.TrimSpace(rawPath)
	if text == "" {
		text = "."
	}
	path := text
	if !filepath.IsAbs(path) {
		path = filepath.Join(s.workspace, path)
	}
	path = filepath.Clean(path)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return data, nil
}

func (s *Server) listDir(rawPath string) ([]listDirEntry, error) {
	path, err := s.resolvePath(rawPath, true)
	if err != nil {
		return nil, err
	}
	items, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	rows := make([]listDirEntry, 0, len(items))
	for _, item := range items {
		info, err := item.Info()
		if err != nil {
			continue
		}
		rows = append(rows, listDirEntry{
			Name:  item.Name(),
			IsDir: item.IsDir(),
			Size:  info.Size(),
		})
	}
	sort.Slice(rows, func(i, j int) bool {
		return rows[i].Name < rows[j].Name
	})
	return rows, nil
}

func (s *Server) executeCommand(params executeCommandParams) (map[string]any, error) {
	command := strings.TrimSpace(params.Command)
	if command == "" {
		return nil, errors.New("command is required")
	}
	cwd := strings.TrimSpace(params.Cwd)
	if cwd == "" {
		cwd = s.workspace
	}
	dir, err := s.resolvePath(cwd, false)
	if err != nil {
		return nil, err
	}
	timeoutSec := params.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 120
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutSec*float64(time.Second)))
	defer cancel()

	cmd := shellCommand(ctx, command)
	cmd.Dir = dir
	cmd.Env = os.Environ()
	for k, v := range params.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	output, err := cmd.CombinedOutput()
	exitCode := 0
	timedOut := false
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			timedOut = true
			exitCode = -1
		} else if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			return nil, err
		}
	}
	return map[string]any{
		"output":    string(output),
		"exit_code": exitCode,
		"timed_out": timedOut,
	}, nil
}

func (s *Server) resolvePath(rawPath string, includeReadOnly bool) (string, error) {
	text := strings.TrimSpace(rawPath)
	if text == "" {
		text = "."
	}
	var full string
	if filepath.IsAbs(text) {
		full = filepath.Clean(text)
	} else {
		full = filepath.Join(s.workspace, text)
	}
	if under(full, s.workspace) || under(full, s.home) {
		return full, nil
	}
	s.mu.RLock()
	extras := s.extraRoots
	s.mu.RUnlock()
	for _, root := range extras {
		if under(full, root) {
			return full, nil
		}
	}
	if includeReadOnly {
		for _, root := range s.readOnlyRoots {
			if under(full, root) {
				return full, nil
			}
		}
	}
	return "", fmt.Errorf("path %q is outside allowed roots", rawPath)
}

func under(path string, root string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func shellCommand(ctx context.Context, command string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		return exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-Command", command)
	}
	shell := "bash"
	if p, err := exec.LookPath("bash"); err != nil {
		if p2, err2 := exec.LookPath("sh"); err2 == nil {
			shell = p2
		}
	} else {
		shell = p
	}
	return exec.CommandContext(ctx, shell, "-lc", command)
}

func errorResponse(err error) response {
	code := "internal"
	switch {
	case errors.Is(err, os.ErrNotExist):
		code = "not_found"
	case errors.Is(err, os.ErrPermission):
		code = "permission_denied"
	}
	return response{OK: false, Error: err.Error(), Code: code}
}
