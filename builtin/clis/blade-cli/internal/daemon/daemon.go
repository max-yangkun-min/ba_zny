package daemon

import (
	"bufio"
	"bytes"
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

	"github.com/blade-hq/blade-agent/daemonrpc"
)

type Config struct {
	SockPath  string
	Workspace string
	Home      string
	TCPListen string
	Token     string
}

type Server struct {
	sockPath  string
	workspace string
	home      string
	// transferBaseURL 是这个 daemon 实际连通的后端地址，大文件传输用它拼端点。
	transferBaseURL string
	// clientCfg 是这个 daemon 的连接配置。升级要用它拼下载地址、拉接班进程。
	clientCfg               ClientConfig
	readOnlyRoots           []string
	mu                      sync.RWMutex
	extraRoots              []string // client 模式：白名单路径
	stopMu                  sync.RWMutex
	stopping                bool
	quiesced                bool
	shutdownMu              sync.Mutex
	reconnectAfterRollback  func()
	disconnectForHandover   func()
	runtimeMu               sync.Mutex
	runtimeGates            map[string]*runtimeGate
	runningMu               sync.Mutex
	running                 map[string]*runningExecution
	prepared                map[string]struct{}
	preparedScopes          map[string]runtimeScope
	cancelledPrep           map[string]time.Time
	eventSink               func(any)
	runtimeInventoryRefresh func() (any, error)
	nativeMu                sync.Mutex
	nativeSessions          map[string]nativeSession
	nativeScopes            map[string]runtimeScope
	terminalMu              sync.Mutex
	terminalSessions        map[string]*terminalSession
	captureMu               sync.Mutex
	captureTasks            map[string]*captureTask
	fileWriteMu             sync.Mutex
	fileWrites              map[string]*pendingFileWrite
	fileWriteDir            string
	fileWriteNow            func() time.Time
	fileWriteStopped        bool
	fileWriteActive         int
	fileWriteIdle           chan struct{}
}

const sandboxMetaRoot = "/opt/blade/sandbox-meta"
const cancelledPreparationTTL = 30 * time.Second
const maxCancelledPreparations = 1024

type request struct {
	writeOwner *fileWriteOwner
	Method     string          `json:"method"`
	Params     json.RawMessage `json:"params,omitempty"`
}

type response struct {
	afterWrite func(error)
	OK         bool   `json:"ok"`
	Result     any    `json:"result,omitempty"`
	Error      string `json:"error,omitempty"`
	Code       string `json:"code,omitempty"`
}

type writeFileParams struct {
	Tags          []string `json:"tags,omitempty"`
	Exclusive     bool     `json:"exclusive,omitempty"`
	Mode          *uint32  `json:"mode,omitempty"`
	Path          string   `json:"path"`
	Root          string   `json:"root,omitempty"`
	AgentAccess   bool     `json:"agent_access,omitempty"`
	ContentBase64 string   `json:"content_base64"`
}

type readFileParams = daemonrpc.ReadFileParams

type roamStartParams struct {
	Path string `json:"path,omitempty"`
	Port int    `json:"port,omitempty"`
}

type listDirParams = daemonrpc.PathParams

type createDirectoryParams struct {
	Path      string `json:"path"`
	Exclusive bool   `json:"exclusive"`
	Root      string `json:"root,omitempty"`
}

type listDirEntry = daemonrpc.FileEntry

type initSessionParams struct {
	SessionID string `json:"session_id"`
}

type copyDirectoryParams struct {
	Source                string   `json:"source"`
	Target                string   `json:"target"`
	IgnoreNames           []string `json:"ignore_names,omitempty"`
	RelocateInternalLinks bool     `json:"relocate_internal_links,omitempty"`
}

type pathOperationParams struct {
	Path   string `json:"path"`
	Source string `json:"source"`
	Target string `json:"target"`
	Root   string `json:"root,omitempty"`
}

type executeCommandParams struct {
	runtimeScope
	daemonrpc.ExecuteCommandParams
	Argv []string `json:"argv,omitempty"`
}

// boundedCommandOutput keeps draining stdout/stderr after the limit so the
// child cannot block on a full pipe, without retaining more output in memory.
type boundedCommandOutput struct {
	mu        sync.Mutex
	buffer    bytes.Buffer
	limit     int
	written   int
	truncated bool
	onOutput  func([]byte)
}

func (b *boundedCommandOutput) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	originalLen := len(p)
	if b.limit > 0 {
		remaining := b.limit - b.written
		if remaining < len(p) {
			b.truncated = true
			if remaining < 0 {
				remaining = 0
			}
			p = p[:remaining]
		}
	}
	b.written += len(p)
	if b.onOutput != nil {
		if len(p) > 0 {
			b.onOutput(p)
		}
	} else {
		_, _ = b.buffer.Write(p)
	}
	return originalLen, nil
}

type cancelExecutionParams struct {
	runtimeScope
	daemonrpc.ExecutionIDParams
	PreparePending bool `json:"prepare_pending,omitempty"`
}

type runningExecution struct {
	scope           runtimeScope
	onExited        func()
	cmd             *exec.Cmd
	done            chan struct{}
	processGroup    processGroupHandle
	processGroupMu  sync.Mutex
	terminateOnce   sync.Once
	terminationDone chan struct{}
	closeOnce       sync.Once
}

func Run(ctx context.Context, cfg Config) error {
	// The sandbox runner daemon only needs its TCP execution channel. A unix
	// socket is optional and only kept for deployments that still enable the
	// legacy host-side daemon client; binding one on a bind mount produces
	// files the container cannot remove on Docker Desktop/OrbStack.
	if strings.TrimSpace(cfg.SockPath) == "" && cfg.TCPListen == "" {
		return errors.New("no listen channel configured")
	}
	if cfg.TCPListen != "" && cfg.Token == "" {
		return errors.New("tcp token is required")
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
	return server.runWithTCP(ctx, cfg.TCPListen, cfg.Token)
}

func (s *Server) runWithTCP(ctx context.Context, address, token string) error {
	defer s.shutdownRuntimes()

	var ln net.Listener
	if s.sockPath != "" {
		if err := os.MkdirAll(filepath.Dir(s.sockPath), 0o700); err != nil {
			return fmt.Errorf("mkdir sock dir: %w", err)
		}
		if err := os.Chmod(filepath.Dir(s.sockPath), 0o700); err != nil {
			fmt.Fprintf(os.Stderr, "warning: chmod socket dir %s failed: %v\n", filepath.Dir(s.sockPath), err)
		}
		_ = os.Remove(s.sockPath)
		unixListener, err := net.Listen("unix", s.sockPath)
		if err != nil {
			return fmt.Errorf("listen unix socket: %w", err)
		}
		ln = unixListener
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
	}
	var tcpListener net.Listener
	var err error
	if address != "" {
		if token == "" {
			return errors.New("tcp token is required")
		}
		tcpListener, err = net.Listen("tcp", address)
		if err != nil {
			return fmt.Errorf("listen tcp: %w", err)
		}
		defer tcpListener.Close()
		go func() {
			for {
				conn, acceptErr := tcpListener.Accept()
				if acceptErr != nil {
					return
				}
				go s.handleTCPConn(conn, token)
			}
		}()
	}

	stopCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-stopCtx.Done()
		if ln != nil {
			_ = ln.Close()
		}
		if tcpListener != nil {
			_ = tcpListener.Close()
		}
	}()

	if ln == nil {
		// TCP-only: nothing to accept locally, wait for shutdown.
		<-stopCtx.Done()
		return nil
	}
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
	owner := &fileWriteOwner{}
	defer s.closeFileWriteOwner(owner)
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
		req.writeOwner = owner
		resp := s.dispatch(req)
		err := writeResponse(conn, resp)
		if resp.afterWrite != nil {
			resp.afterWrite(err)
		}
		if err != nil {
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
	case daemonrpc.MethodBeginFileWrite, daemonrpc.MethodWriteFileChunk, daemonrpc.MethodCommitFileWrite, daemonrpc.MethodAbortFileWrite:
		return s.fileWriteRequest(req)
	}
	if req.Method == daemonrpc.MethodSessionRuntimeFence {
		var params runtimeFenceParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Code: "bad_params", Error: err.Error()}
		}
		result, err := s.fenceRuntime(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	}
	release, err := s.admitRuntimeRequest(req)
	if err != nil {
		return errorResponse(err)
	}
	defer release()
	return s.dispatchRuntime(req)
}

func (s *Server) dispatchRuntime(req request) response {
	switch req.Method {
	case "roam_status":
		return response{OK: true, Result: s.roamStatus()}
	case "roam_start":
		var params roamStartParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		return s.startRoam(params)
	case "roam_install":
		return s.installRoam()
	case "report":
		return response{OK: true, Result: s.collectReport()}
	case "runtime_inventory_refresh":
		if s.runtimeInventoryRefresh == nil {
			return response{OK: false, Error: "unknown method: runtime_inventory_refresh", Code: "unknown_method"}
		}
		result, err := s.runtimeInventoryRefresh()
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "ping":
		return response{OK: true, Result: map[string]string{"status": "ok"}}
	case "publish_plugin":
		var params publishPluginParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		//lint:ignore SA4023 Non-Windows builds intentionally reject plugin publication.
		if err := s.publishPlugin(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"published": true}}
	case "write_file":
		var params writeFileParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		written, err := s.writeFileResult(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"written": written}}
	case daemonrpc.MethodReadText:
		return s.readTextRequest(req.Params)
	case daemonrpc.MethodReadFileChunk:
		return s.readFileChunkRequest(req.Params)
	case daemonrpc.MethodReadFile:
		var params readFileParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		data, err := s.readFile(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{
			OK:     true,
			Result: daemonrpc.ReadFileResult{Content: base64.StdEncoding.EncodeToString(data)},
		}
	case daemonrpc.MethodListDir:
		var params listDirParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		rows, err := s.listDir(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: rows}
	case "list_roots":
		return response{OK: true, Result: s.listRoots()}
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
	case daemonrpc.MethodPathInfo:
		var params listDirParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		path, err := s.resolveFilePath(params.Path, params.Root, false, params.AgentAccess)
		if err != nil {
			return errorResponse(err)
		}
		canonicalPath, err := canonicalRuntimePath(path)
		if err != nil {
			return errorResponse(err)
		}
		info, err := os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			return response{
				OK:     true,
				Result: daemonrpc.PathInfo{CanonicalPath: canonicalPath},
			}
		}
		if err != nil {
			return errorResponse(err)
		}
		size := info.Size()
		return response{
			OK:     true,
			Result: daemonrpc.PathInfo{Exists: true, IsDir: info.IsDir(), CanonicalPath: canonicalPath, Size: &size},
		}
	case "remove_path":
		var params pathOperationParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.removePath(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"removed": true}}
	case "rename_path":
		var params pathOperationParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.renamePath(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"renamed": true}}
	case "copy_path":
		var params pathOperationParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.copyPath(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"copied": true}}
	case "copy_directory":
		var params copyDirectoryParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		count, err := s.copyDirectoryWithOptions(
			params.Source, params.Target, params.RelocateInternalLinks, params.IgnoreNames...,
		)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]int{"files_copied": count}}
	case "create_directory":
		var params createDirectoryParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		path, err := s.resolveProjectPath(params.Path, params.Root, false)
		if err != nil {
			return errorResponse(err)
		}
		var createErr error
		if params.Exclusive {
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				return errorResponse(err)
			}
			createErr = os.Mkdir(path, 0o755)
		} else {
			createErr = os.MkdirAll(path, 0o755)
		}
		if createErr != nil {
			return errorResponse(createErr)
		}
		return response{OK: true, Result: map[string]bool{"created": true}}
	case "remove_directory":
		var params listDirParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		path, err := s.resolvePath(params.Path, false)
		if err != nil {
			return errorResponse(err)
		}
		if err := os.RemoveAll(path); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"removed": true}}
	case "upgrade_probe":
		return response{OK: true, Result: s.Probe()}
	case "upgrade_apply":
		var params upgradeApplyParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.applyUpgrade(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result, afterWrite: result.start}
	case "transfer_push":
		var params transferParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		params.baseURL = s.transferBaseURL
		if err := s.startTransferPush(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"accepted": true}}
	case "transfer_pull":
		var params transferParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		params.baseURL = s.transferBaseURL
		if err := s.startTransferPull(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"accepted": true}}
	case daemonrpc.MethodExecuteCommand:
		var params executeCommandParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.executeCommand(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case daemonrpc.MethodPrepareExecution:
		var params cancelExecutionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.prepareExecutionScoped(params.ExecutionID, params.runtimeScope); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: daemonrpc.PrepareExecutionResult{Prepared: true}}
	case daemonrpc.MethodCancelExecution:
		var params cancelExecutionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		cancelled, err := s.cancelExecution(params.ExecutionID, params.PreparePending)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: daemonrpc.CancelResult{Cancelled: cancelled}}
	case "native_chat":
		var params nativeCodexParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.nativeCodexChat(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"accepted": true}}
	case "native_session_init":
		var params nativeCodexInitParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.nativeCodexInit(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "native_cancel":
		var params nativeCancelParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.cancelNativeCodex(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"cancelled": true}}
	case "native_respond":
		var params nativeRespondParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		if err := s.nativeCodexRespond(params); err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: map[string]bool{"sent": true}}
	case "terminal_session_start":
		var params terminalStartParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.startTerminalSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "terminal_session_list":
		return response{OK: true, Result: s.listTerminalSessions()}
	case "terminal_session_input":
		var params terminalSessionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.inputTerminalSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "terminal_session_poll":
		var params terminalSessionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.pollTerminalSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "terminal_session_resize":
		var params terminalSessionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.resizeTerminalSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	case "terminal_session_stop":
		var params terminalSessionParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return response{OK: false, Error: err.Error(), Code: "bad_params"}
		}
		result, err := s.stopTerminalSession(params)
		if err != nil {
			return errorResponse(err)
		}
		return response{OK: true, Result: result}
	default:
		return response{OK: false, Error: "unknown method", Code: "unknown_method"}
	}
}

// roamStatus is deliberately discovery-only. Installation and upgrades are
// orchestrated by the server after it has selected and verified an asset; the
// daemon never downloads arbitrary URLs and never falls back to WSL.
func (s *Server) roamStatus() map[string]any {
	name := "roam"
	if runtime.GOOS == "windows" {
		name = "roam.exe"
	}
	path, err := exec.LookPath(name)
	if err != nil {
		for _, candidate := range []string{filepath.Join(s.home, ".blade", "bin", name), filepath.Join(s.home, ".local", "bin", name)} {
			if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
				path, err = candidate, nil
				break
			}
		}
	}
	if err != nil {
		return map[string]any{"installed": false, "running": false, "platform": runtime.GOOS, "arch": runtime.GOARCH}
	}
	version := ""
	if out, vErr := hideConsole(exec.Command(path, "--version")).Output(); vErr == nil {
		version = strings.TrimSpace(string(out))
	}
	running := false
	if conn, dialErr := net.DialTimeout("tcp", "127.0.0.1:13579", 300*time.Millisecond); dialErr == nil {
		running = true
		_ = conn.Close()
	}
	return map[string]any{"installed": true, "running": running, "platform": runtime.GOOS, "arch": runtime.GOARCH, "path": path, "version": version, "url": "http://127.0.0.1:13579"}
}

func (s *Server) startRoam(params roamStartParams) response {
	path := params.Path
	if path == "" {
		name := "roam"
		if runtime.GOOS == "windows" {
			name = "roam.exe"
		}
		var err error
		path, err = exec.LookPath(name)
		if err != nil {
			for _, candidate := range []string{filepath.Join(s.home, ".blade", "bin", name), filepath.Join(s.home, ".local", "bin", name)} {
				if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
					path, err = candidate, nil
					break
				}
			}
		}
		if err != nil {
			return response{OK: false, Error: "未找到 Roam 原生程序", Code: "not_installed"}
		}
	}
	if !filepath.IsAbs(path) {
		return response{OK: false, Error: "Roam 程序路径必须是绝对路径", Code: "invalid_path"}
	}
	port := params.Port
	if port == 0 {
		port = 13579
	}
	if port < 1024 || port > 65535 {
		return response{OK: false, Error: "Roam 端口无效", Code: "invalid_port"}
	}
	cmd := hideConsole(exec.Command(path, "-addr", fmt.Sprintf("127.0.0.1:%d", port)))
	cmd.Dir = s.workspace
	if err := cmd.Start(); err != nil {
		return errorResponse(err)
	}
	return response{OK: true, Result: map[string]any{"started": true, "pid": cmd.Process.Pid, "port": port, "path": path}}
}

func (s *Server) installRoam() response {
	if runtime.GOOS == "windows" {
		return response{OK: false, Error: "Roam 安装脚本当前不支持 Windows 原生环境", Code: "unsupported_platform"}
	}
	path := filepath.Join(s.home, ".blade", "bin", "roam-install.sh")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return errorResponse(err)
	}
	if out, err := exec.Command("curl", "-fL", "--silent", "--show-error", "https://raw.githubusercontent.com/ybz21/Roam/main/install.sh", "-o", path).CombinedOutput(); err != nil {
		return response{OK: false, Error: strings.TrimSpace(string(out)), Code: "download_failed"}
	}
	if err := os.Chmod(path, 0o700); err != nil {
		return errorResponse(err)
	}
	if out, err := exec.Command("bash", path).CombinedOutput(); err != nil {
		return response{OK: false, Error: strings.TrimSpace(string(out)), Code: "install_failed"}
	}
	return response{OK: true, Result: map[string]any{"installed": true, "path": filepath.Join(s.home, ".local", "bin", "roam")}}
}

const agentWorkspaceDirName = "智能助手工作空间"

func (s *Server) initSession(params initSessionParams) (map[string]string, error) {
	sid := strings.TrimSpace(params.SessionID)
	if sid == "" {
		return nil, errors.New("session_id is required")
	}
	sessionDir := filepath.Join(s.home, agentWorkspaceDirName, sid)
	if err := os.MkdirAll(filepath.Dir(sessionDir), 0o755); err != nil {
		return nil, fmt.Errorf("mkdir session root: %w", err)
	}
	if err := os.Mkdir(sessionDir, 0o755); err != nil {
		return nil, fmt.Errorf("mkdir session dir: %w", err)
	}
	absPath, err := filepath.Abs(sessionDir)
	if err != nil {
		absPath = sessionDir
	}
	return map[string]string{"workspace_path": absPath}, nil
}

func runtimeNameKey(name string) string {
	return strings.ToLower(name)
}

func (s *Server) copyDirectory(sourcePath, targetPath string, ignoreNames ...string) (int, error) {
	return s.copyDirectoryWithOptions(sourcePath, targetPath, false, ignoreNames...)
}

func (s *Server) copyDirectoryWithOptions(sourcePath, targetPath string, relocateInternalLinks bool, ignoreNames ...string) (int, error) {
	source, err := s.resolvePath(sourcePath, false)
	if err != nil {
		return 0, err
	}
	target, err := s.resolvePath(targetPath, false)
	if err != nil {
		return 0, err
	}
	canonicalSource, err := filepath.EvalSymlinks(source)
	if err != nil {
		return 0, fmt.Errorf("resolve source links: %w", err)
	}
	canonicalTargetParent, err := filepath.EvalSymlinks(filepath.Dir(target))
	if err != nil {
		return 0, fmt.Errorf("resolve target parent links: %w", err)
	}
	canonicalTarget := filepath.Join(canonicalTargetParent, filepath.Base(target))
	if under(canonicalTarget, canonicalSource) {
		return 0, fmt.Errorf("target must not be inside source: %s", targetPath)
	}
	if err := os.Mkdir(target, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return 0, fmt.Errorf("target already exists: %s", targetPath)
		}
		return 0, err
	}
	ignored := make(map[string]struct{}, len(ignoreNames))
	for _, name := range ignoreNames {
		if name == "" || name == "." || filepath.Base(name) != name {
			_ = os.RemoveAll(target)
			return 0, fmt.Errorf("invalid ignored name: %q", name)
		}
		ignored[runtimeNameKey(name)] = struct{}{}
	}
	type pendingLink struct {
		link, destination string
	}
	var pendingLinks []pendingLink
	count := 0
	err = filepath.WalkDir(source, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		if relative != "." {
			nameKey := runtimeNameKey(entry.Name())
			if _, skip := ignored[nameKey]; skip {
				if entry.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
		}
		destination := filepath.Join(target, relative)
		if entry.IsDir() {
			return os.MkdirAll(destination, 0o755)
		}
		if entry.Type()&os.ModeSymlink != 0 {
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if relocateInternalLinks && filepath.IsAbs(link) {
				linkTarget := filepath.Clean(link)
				linkSource := source
				if !under(linkTarget, linkSource) {
					linkSource = canonicalSource
				}
				if under(linkTarget, linkSource) {
					linkRelative, err := filepath.Rel(linkSource, linkTarget)
					if err != nil {
						return err
					}
					link, err = filepath.Rel(filepath.Dir(destination), filepath.Join(target, linkRelative))
					if err != nil {
						return err
					}
					// Windows needs the directory target to exist before os.Symlink
					// can choose the correct link type.
					pendingLinks = append(pendingLinks, pendingLink{link, destination})
					return nil
				}
			}
			if err := os.Symlink(link, destination); err != nil {
				return err
			}
			count++
			return nil
		}
		sourceFile, err := os.Open(path)
		if err != nil {
			return err
		}
		defer sourceFile.Close()
		info, err := entry.Info()
		if err != nil {
			return err
		}
		destinationFile, err := os.OpenFile(destination, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode())
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(destinationFile, sourceFile)
		closeErr := destinationFile.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		count++
		return nil
	})
	if err != nil {
		_ = os.RemoveAll(target)
		return 0, err
	}
	for len(pendingLinks) > 0 {
		remaining := make([]pendingLink, 0, len(pendingLinks))
		created := 0
		for _, pending := range pendingLinks {
			linkTarget := filepath.Join(filepath.Dir(pending.destination), pending.link)
			if _, err := os.Stat(linkTarget); err != nil {
				remaining = append(remaining, pending)
				continue
			}
			if err := os.Symlink(pending.link, pending.destination); err != nil {
				_ = os.RemoveAll(target)
				return 0, err
			}
			created++
			count++
		}
		if created == 0 {
			// Keep dangling or cyclic source links even when their target cannot exist.
			for _, pending := range remaining {
				if err := os.Symlink(pending.link, pending.destination); err != nil {
					_ = os.RemoveAll(target)
					return 0, err
				}
				count++
			}
			break
		}
		pendingLinks = remaining
	}
	return count, nil
}

func (s *Server) writeFile(params writeFileParams) error {
	_, err := s.writeFileResult(params)
	return err
}

func (s *Server) writeFileResult(params writeFileParams) (bool, error) {
	data, err := base64.StdEncoding.DecodeString(params.ContentBase64)
	if err != nil {
		return false, fmt.Errorf("decode content: %w", err)
	}
	return s.writeFileFromReader(params, bytes.NewReader(data), int64(len(data)))
}

func (s *Server) writeFileFromReader(params writeFileParams, source io.Reader, size int64) (bool, error) {
	if strings.TrimSpace(params.Root) != "" && len(params.Tags) > 0 {
		return false, fmt.Errorf("file tags are not supported for confined writes")
	}
	path, err := s.resolveFileMutationPath(
		params.Path,
		params.Root,
		params.AgentAccess,
	)
	if err != nil {
		return false, err
	}
	var confinedRoot *os.Root
	relativePath := ""
	if strings.TrimSpace(params.Root) != "" {
		confinedRoot, relativePath, err = s.openConfinedRootPath(params.Root, path)
		if err != nil {
			return false, err
		}
		defer confinedRoot.Close()
	}
	if !params.AgentAccess || strings.TrimSpace(params.Root) != "" {
		var info os.FileInfo
		var inspectErr error
		if confinedRoot != nil {
			info, inspectErr = confinedRoot.Lstat(relativePath)
		} else {
			info, inspectErr = os.Lstat(path)
		}
		if inspectErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return false, fmt.Errorf("refusing to write through symlink path %q", params.Path)
			}
		} else if !errors.Is(inspectErr, os.ErrNotExist) {
			return false, fmt.Errorf("inspect write path: %w", inspectErr)
		}
	}
	mode := os.FileMode(0o644)
	if params.Mode != nil {
		if *params.Mode & ^uint32(0o777) != 0 {
			return false, runtimeFailure("bad_params", "mode may contain only ordinary permission bits")
		}
		mode |= os.FileMode(*params.Mode & 0o111)
	}
	if confinedRoot != nil {
		if err := mkdirAllWithinRoot(confinedRoot, filepath.Dir(relativePath), 0o755); err != nil {
			return false, fmt.Errorf("mkdir confined parent: %w", err)
		}
	} else if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return false, fmt.Errorf("mkdir parent: %w", err)
	}
	if params.Exclusive {
		if confinedRoot != nil {
			return writeRuntimeFileRoot(confinedRoot, relativePath, source, size, mode)
		}
		return writeRuntimeFile(path, source, size, mode)
	}
	var file *os.File
	if confinedRoot != nil {
		file, err = confinedRoot.OpenFile(relativePath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	} else {
		file, err = os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	}
	if err != nil {
		return false, err
	}
	_, err = io.CopyN(file, source, size)
	if err == nil && params.Mode != nil {
		err = file.Chmod(mode)
	}
	closeErr := file.Close()
	if err != nil {
		return false, err
	}
	if closeErr != nil {
		return false, closeErr
	}
	if params.Mode != nil && confinedRoot == nil {
		if err := os.Chmod(path, mode); err != nil {
			return false, err
		}
	}
	if confinedRoot == nil {
		if err := setFileTags(path, params.Tags); err != nil {
			return false, err
		}
	}
	return true, nil
}

func mkdirAllWithinRoot(root *os.Root, name string, perm os.FileMode) error {
	name = filepath.Clean(name)
	if name == "." || name == "" {
		return nil
	}
	current := ""
	for _, part := range strings.Split(name, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		current = filepath.Join(current, part)
		if err := root.Mkdir(current, perm); err == nil {
			continue
		} else if !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := root.Stat(current)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("confined parent %q is not a directory", current)
		}
	}
	return nil
}

func (s *Server) readFile(params readFileParams) ([]byte, error) {
	path, err := s.resolveFilePath(
		params.Path,
		params.Root,
		true,
		params.AgentAccess,
	)
	if err != nil {
		return nil, err
	}
	var file *os.File
	if strings.TrimSpace(params.Root) != "" {
		confinedRoot, relativePath, err := s.openConfinedRootPath(params.Root, path)
		if err != nil {
			return nil, err
		}
		defer confinedRoot.Close()
		flags := os.O_RDONLY
		if params.MaxBytes > 0 {
			flags |= syscall.O_NONBLOCK
		}
		file, err = confinedRoot.OpenFile(relativePath, flags, 0)
		if err != nil {
			return nil, err
		}
	} else {
		flags := os.O_RDONLY
		if params.MaxBytes > 0 {
			flags |= syscall.O_NONBLOCK
		}
		file, err = os.OpenFile(path, flags, 0)
		if err != nil {
			return nil, err
		}
	}
	defer file.Close()
	if params.MaxBytes > 0 {
		info, err := file.Stat()
		if err != nil {
			return nil, err
		}
		if info.Size() > params.MaxBytes {
			return nil, fmt.Errorf(
				"file exceeds daemon RPC limit: %d > %d",
				info.Size(),
				params.MaxBytes,
			)
		}
		if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("bounded reads require a regular file")
		}
		limit := params.MaxBytes
		if limit < 1<<63-1 {
			limit++
		}
		data, err := io.ReadAll(io.LimitReader(file, limit))
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > params.MaxBytes {
			return nil, fmt.Errorf("file exceeds daemon RPC limit: %d > %d", len(data), params.MaxBytes)
		}
		return data, nil
	}
	return io.ReadAll(file)
}

func (s *Server) listDir(params listDirParams) ([]listDirEntry, error) {
	path, err := s.resolveFilePath(
		params.Path,
		params.Root,
		true,
		params.AgentAccess,
	)
	if err != nil {
		return nil, err
	}
	path, err = filepath.EvalSymlinks(path)
	if err != nil {
		return nil, err
	}
	restricted := !params.AgentAccess
	if restricted && !s.canonicalPathAllowed(path, true) {
		return nil, fmt.Errorf("path %q resolves outside allowed roots", params.Path)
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
		isDir := item.IsDir()
		if item.Type()&os.ModeSymlink != 0 {
			target, resolveErr := filepath.EvalSymlinks(filepath.Join(path, item.Name()))
			if resolveErr == nil && (!restricted || s.canonicalPathAllowed(target, true)) {
				if targetInfo, statErr := os.Stat(target); statErr == nil {
					isDir = targetInfo.IsDir()
				}
			}
		}
		rows = append(rows, listDirEntry{
			Name:      item.Name(),
			IsDir:     isDir,
			Size:      info.Size(),
			CreatedAt: float64(info.ModTime().UnixMilli()) / 1000,
		})
	}
	sort.Slice(rows, func(i, j int) bool {
		return rows[i].Name < rows[j].Name
	})
	return rows, nil
}

func (s *Server) listRoots() []string {
	s.mu.RLock()
	roots := append([]string{s.workspace}, s.extraRoots...)
	s.mu.RUnlock()

	result := make([]string, 0, len(roots))
	seen := make(map[string]struct{}, len(roots))
	for _, root := range roots {
		path := filepath.Clean(root)
		if _, ok := seen[path]; ok {
			continue
		}
		seen[path] = struct{}{}
		result = append(result, path)
	}
	return result
}

func (s *Server) removePath(params pathOperationParams) error {
	path, err := s.resolveProjectMutationPath(params.Path, params.Root)
	if err != nil {
		return err
	}
	root, err := s.resolvePath(params.Root, false)
	if err != nil {
		return err
	}
	canonicalRoot, err := canonicalRuntimePath(root)
	if err != nil {
		return err
	}
	if sameRemovalPath(path, root) || sameRemovalPath(path, canonicalRoot) {
		return errors.New("cannot remove workspace root")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return os.RemoveAll(path)
	}
	return os.Remove(path)
}

func sameRemovalPath(path, root string) bool {
	// Match containment's platform case rules and the existing Windows prefix
	// normalization without following the mutation's symlink leaf.
	path = normalizeRuntimeCanonicalPath(path)
	root = normalizeRuntimeCanonicalPath(root)
	return path == root || (runtime.GOOS == "windows" && strings.EqualFold(path, root))
}

func (s *Server) renamePath(params pathOperationParams) error {
	source, err := s.resolveProjectMutationPath(params.Source, params.Root)
	if err != nil {
		return err
	}
	target, err := s.resolveProjectMutationPath(params.Target, params.Root)
	if err != nil {
		return err
	}
	root, err := s.resolvePath(params.Root, false)
	if err != nil {
		return err
	}
	if filepath.Clean(source) == filepath.Clean(root) {
		return errors.New("cannot rename workspace root")
	}
	if _, err := os.Lstat(target); err == nil {
		return fmt.Errorf("target already exists: %s", params.Target)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Rename(source, target)
}

func (s *Server) copyPath(params pathOperationParams) error {
	source, err := s.resolveProjectPath(params.Source, params.Root, true)
	if err != nil {
		return err
	}
	target, err := s.resolveProjectPath(params.Target, params.Root, false)
	if err != nil {
		return err
	}
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if info.IsDir() {
		_, err = s.copyDirectory(source, target)
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	sourceFile, err := os.Open(source)
	if err != nil {
		return err
	}
	defer sourceFile.Close()
	targetFile, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode())
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(targetFile, sourceFile)
	closeErr := targetFile.Close()
	if copyErr != nil {
		_ = os.Remove(target)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(target)
		return closeErr
	}
	return nil
}

func (s *Server) executeCommand(params executeCommandParams) (any, error) {
	return s.executeCommandWithOutput(params, nil)
}

func (s *Server) executeCommandWithOutput(params executeCommandParams, onOutput func([]byte)) (any, error) {
	if params.MaxOutputBytes < 0 {
		return nil, errors.New("max_output_bytes must not be negative")
	}
	executionID := strings.TrimSpace(params.ExecutionID)
	if executionID == "" {
		return nil, errors.New("execution_id is required")
	}
	defer func() {
		s.runningMu.Lock()
		delete(s.prepared, executionID)
		delete(s.preparedScopes, executionID)
		s.runningMu.Unlock()
	}()
	command := strings.TrimSpace(params.Command)
	var cmd *exec.Cmd
	if params.Argv != nil {
		if params.Command != "" || len(params.Argv) == 0 || strings.TrimSpace(params.Argv[0]) == "" {
			return nil, errors.New("provide either command or a nonempty argv, not both")
		}
		// Internal controls must not source the user's login profile or BASH_ENV.
		// Use the same execution lifecycle below, without inserting a shell.
		cmd = exec.Command(params.Argv[0], params.Argv[1:]...)
	} else {
		if command == "" {
			return nil, errors.New("command is required")
		}
		if s.isCaptureCommand(command) {
			result, err := s.executeCaptureCommand(command, params)
			// Streaming callers (TCP) receive output only through frames and an
			// empty final output, the same contract as ordinary commands.
			if err == nil && onOutput != nil {
				if out, ok := result["output"].(string); ok && out != "" {
					onOutput([]byte(out))
					result["output"] = ""
				}
			}
			return result, err
		}
		cmd = shellCommand(command)
	}
	cwd := strings.TrimSpace(params.Cwd)
	if cwd == "" {
		cwd = s.workspace
	}
	var dir string
	var err error
	if params.AgentAccess {
		dir = s.resolveAgentPath(cwd)
	} else {
		dir, err = s.resolvePath(cwd, false)
		if err != nil {
			return nil, err
		}
	}
	timeoutSec := params.TimeoutSec
	if timeoutSec <= 0 {
		timeoutSec = 120
	}
	cmd.Dir = dir
	cmd.Env = mergeEnvironment(os.Environ(), params.Env)
	output := boundedCommandOutput{limit: params.MaxOutputBytes, onOutput: onOutput}
	cmd.Stdout = &output
	cmd.Stderr = &output
	running, err := s.startPreparedExecution(params, cmd)
	if err != nil {
		return nil, err
	}

	waitResult := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		if running.onExited != nil {
			running.onExited()
		}
		close(running.done)
		running.closeProcessGroup()
		s.unregisterExecution(executionID, running)
		waitResult <- err
	}()

	timer := time.NewTimer(time.Duration(timeoutSec * float64(time.Second)))
	defer timer.Stop()
	var waitErr error
	timedOut := false
	select {
	case waitErr = <-waitResult:
	case <-timer.C:
		timedOut = true
		running.terminate()
		waitErr = <-waitResult
	}
	exitCode := 0
	if waitErr != nil {
		if timedOut {
			exitCode = -1
		} else if exitErr, ok := waitErr.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else {
			return nil, waitErr
		}
	}
	resultOutput := output.buffer.String()
	if onOutput != nil {
		resultOutput = ""
	}
	return daemonrpc.CommandResult{Output: resultOutput, ExitCode: &exitCode, TimedOut: timedOut, Truncated: output.truncated}, nil
}

// mergeEnvironment applies request-scoped values as overrides.  exec.Cmd.Env
// is passed verbatim to execve; appending an existing key creates duplicate
// entries and needlessly counts the old value and the new value against
// ARG_MAX.  Keep one entry per key while preserving the inherited order.
func mergeEnvironment(base []string, overrides map[string]string) []string {
	env := make([]string, 0, len(base)+len(overrides))
	indexes := make(map[string]int, len(env)+len(overrides))
	for _, item := range base {
		key, _, found := environmentEntry(item)
		if !found {
			env = append(env, item)
			continue
		}
		if i, ok := indexes[key]; ok {
			env[i] = item
		} else {
			indexes[key] = len(env)
			env = append(env, item)
		}
	}
	for key, value := range overrides {
		item := key + "=" + value
		if i, ok := indexes[key]; ok {
			env[i] = item
			continue
		}
		indexes[key] = len(env)
		env = append(env, item)
	}
	return env
}

// environmentEntry parses the environment key, including Windows' drive
// current-directory entries (for example, "=C:=C:\\work").
func environmentEntry(item string) (key, value string, found bool) {
	separator := strings.IndexByte(item, '=')
	if separator == 0 {
		separator = strings.IndexByte(item[1:], '=')
		if separator >= 0 {
			separator++
		}
	}
	if separator < 0 {
		return "", "", false
	}
	return item[:separator], item[separator+1:], true
}

func (s *Server) prepareExecution(id string) error {
	return s.prepareExecutionScoped(id, runtimeScope{})
}

func (s *Server) prepareExecutionScoped(id string, scope runtimeScope) error {
	executionID := strings.TrimSpace(id)
	if executionID == "" {
		return errors.New("execution_id is required")
	}
	s.runningMu.Lock()
	defer s.runningMu.Unlock()
	s.pruneCancelledPreparationsLocked(time.Now())
	if _, cancelled := s.cancelledPrep[executionID]; cancelled {
		delete(s.cancelledPrep, executionID)
		return context.Canceled
	}
	if _, exists := s.running[executionID]; exists {
		return fmt.Errorf("execution_id %q is already running", executionID)
	}
	if _, exists := s.prepared[executionID]; exists {
		return fmt.Errorf("execution_id %q is already prepared", executionID)
	}
	if s.prepared == nil {
		s.prepared = make(map[string]struct{})
	}
	s.prepared[executionID] = struct{}{}
	if s.preparedScopes == nil {
		s.preparedScopes = make(map[string]runtimeScope)
	}
	s.preparedScopes[executionID] = scope
	return nil
}

func (s *Server) unregisterExecution(id string, running *runningExecution) {
	s.runningMu.Lock()
	defer s.runningMu.Unlock()
	if s.running[id] == running {
		delete(s.running, id)
	}
}

func (s *Server) cancelExecution(id string, preparePending bool) (bool, error) {
	executionID := strings.TrimSpace(id)
	if executionID == "" {
		return false, errors.New("execution_id is required")
	}
	s.runningMu.Lock()
	running := s.running[executionID]
	if running == nil {
		if _, wasPrepared := s.prepared[executionID]; !wasPrepared {
			if preparePending {
				s.recordCancelledPreparationLocked(executionID, time.Now())
				s.runningMu.Unlock()
				return true, nil
			}
			s.runningMu.Unlock()
			return false, nil
		}
		delete(s.prepared, executionID)
		delete(s.preparedScopes, executionID)
	}
	s.runningMu.Unlock()
	if running == nil {
		return true, nil
	}
	running.terminate()
	return true, nil
}

func (s *Server) recordCancelledPreparationLocked(id string, now time.Time) {
	s.pruneCancelledPreparationsLocked(now)
	if s.cancelledPrep == nil {
		s.cancelledPrep = make(map[string]time.Time)
	}
	if _, exists := s.cancelledPrep[id]; !exists &&
		len(s.cancelledPrep) >= maxCancelledPreparations {
		var oldestID string
		var oldestExpiry time.Time
		for candidateID, expiry := range s.cancelledPrep {
			if oldestID == "" || expiry.Before(oldestExpiry) {
				oldestID = candidateID
				oldestExpiry = expiry
			}
		}
		delete(s.cancelledPrep, oldestID)
	}
	s.cancelledPrep[id] = now.Add(cancelledPreparationTTL)
}

func (s *Server) pruneCancelledPreparationsLocked(now time.Time) {
	for id, expiry := range s.cancelledPrep {
		if !expiry.After(now) {
			delete(s.cancelledPrep, id)
		}
	}
}

func (running *runningExecution) terminate() {
	running.terminateOnce.Do(func() {
		if running.terminationDone != nil {
			defer close(running.terminationDone)
		}
		running.processGroupMu.Lock()
		defer running.processGroupMu.Unlock()
		_ = signalCommandProcessGroup(running.cmd, running.processGroup, false)
		select {
		case <-running.done:
		case <-time.After(100 * time.Millisecond):
		}
		_ = signalCommandProcessGroup(running.cmd, running.processGroup, true)
	})
}

func (running *runningExecution) closeProcessGroup() {
	running.processGroupMu.Lock()
	defer running.processGroupMu.Unlock()
	running.closeOnce.Do(func() {
		closeCommandProcessGroup(running.processGroup)
	})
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

func (s *Server) resolveAgentPath(rawPath string) string {
	// Agent-originated calls intentionally trust the daemon process permissions.
	// Platform file operations pass Root and continue through the confined resolver.
	text := strings.TrimSpace(rawPath)
	if text == "" {
		text = "."
	}
	if filepath.IsAbs(text) {
		return filepath.Clean(text)
	}
	return filepath.Clean(filepath.Join(s.workspace, text))
}

func (s *Server) canonicalPathAllowed(path string, includeReadOnly bool) bool {
	roots := []string{s.workspace, s.home}
	s.mu.RLock()
	roots = append(roots, s.extraRoots...)
	s.mu.RUnlock()
	if includeReadOnly {
		roots = append(roots, s.readOnlyRoots...)
	}
	for _, root := range roots {
		canonicalRoot, err := filepath.EvalSymlinks(root)
		if err == nil && under(path, canonicalRoot) {
			return true
		}
	}
	return false
}

func (s *Server) resolveProjectPath(rawPath string, rawRoot string, includeReadOnly bool) (string, error) {
	if strings.TrimSpace(rawRoot) == "" {
		return s.resolvePath(rawPath, includeReadOnly)
	}

	lexicalRoot, err := s.resolvePath(rawRoot, false)
	if err != nil {
		return "", fmt.Errorf("resolve project root: %w", err)
	}
	root, err := filepath.EvalSymlinks(lexicalRoot)
	if err != nil {
		return "", fmt.Errorf("resolve project root links: %w", err)
	}
	rootInfo, err := os.Stat(root)
	if err != nil {
		return "", fmt.Errorf("stat project root: %w", err)
	}
	if !rootInfo.IsDir() {
		return "", fmt.Errorf("project root %q is not a directory", rawRoot)
	}

	text := strings.TrimSpace(rawPath)
	if text == "" {
		text = "."
	}
	candidate := text
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(lexicalRoot, candidate)
	}
	candidate = filepath.Clean(candidate)
	if !under(candidate, lexicalRoot) {
		return "", fmt.Errorf("path %q is outside project root", rawPath)
	}

	relative, err := filepath.Rel(lexicalRoot, candidate)
	if err != nil {
		return "", fmt.Errorf("resolve project-relative path: %w", err)
	}
	current := root
	parts := strings.Split(relative, string(filepath.Separator))
	for index, part := range parts {
		if part == "" || part == "." {
			continue
		}
		next := filepath.Join(current, part)
		if _, err := os.Lstat(next); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				unresolved := filepath.Join(append([]string{current}, parts[index:]...)...)
				if !under(unresolved, root) {
					return "", fmt.Errorf("path %q is outside project root", rawPath)
				}
				return unresolved, nil
			}
			return "", fmt.Errorf("inspect project path: %w", err)
		}
		resolved, err := filepath.EvalSymlinks(next)
		if err != nil {
			return "", fmt.Errorf("resolve project path links: %w", err)
		}
		if !under(resolved, root) {
			return "", fmt.Errorf("path %q escapes project root through a link", rawPath)
		}
		current = resolved
	}
	return current, nil
}

func (s *Server) resolveProjectMutationPath(rawPath string, rawRoot string) (string, error) {
	if strings.TrimSpace(rawRoot) == "" {
		lexicalPath, err := s.resolvePath(rawPath, false)
		if err != nil {
			return "", err
		}
		root, err := s.mutationRootForPath(lexicalPath)
		if err != nil {
			return "", err
		}
		return s.resolveProjectMutationPath(rawPath, root)
	}

	lexicalRoot, err := s.resolvePath(rawRoot, false)
	if err != nil {
		return "", fmt.Errorf("resolve project root: %w", err)
	}
	root, err := filepath.EvalSymlinks(lexicalRoot)
	if err != nil {
		return "", fmt.Errorf("resolve project root links: %w", err)
	}

	text := strings.TrimSpace(rawPath)
	if text == "" {
		text = "."
	}
	candidate := text
	if !filepath.IsAbs(candidate) {
		candidate = filepath.Join(lexicalRoot, candidate)
	}
	candidate = filepath.Clean(candidate)
	if !under(candidate, lexicalRoot) {
		return "", fmt.Errorf("path %q is outside project root", rawPath)
	}
	if candidate == filepath.Clean(lexicalRoot) {
		return root, nil
	}

	parent, err := s.resolveProjectPath(filepath.Dir(candidate), lexicalRoot, false)
	if err != nil {
		return "", fmt.Errorf("resolve project parent: %w", err)
	}
	path := filepath.Join(parent, filepath.Base(candidate))
	if !under(path, root) {
		return "", fmt.Errorf("path %q is outside project root", rawPath)
	}
	return path, nil
}

func (s *Server) resolveFilePath(
	rawPath string,
	rawRoot string,
	includeReadOnly bool,
	agentAccess bool,
) (string, error) {
	if agentAccess && strings.TrimSpace(rawRoot) == "" {
		return s.resolveAgentPath(rawPath), nil
	}
	return s.resolveProjectPath(rawPath, rawRoot, includeReadOnly)
}

// openConfinedRootPath pins the workspace directory and returns a relative
// target. Callers must perform the actual operation through this os.Root; using
// the returned absolute path with os.Open/OpenFile would reintroduce a symlink
// check/use race.
func (s *Server) openConfinedRootPath(rawRoot, fullPath string) (*os.Root, string, error) {
	lexicalRoot, err := s.resolvePath(rawRoot, false)
	if err != nil {
		return nil, "", fmt.Errorf("resolve confined root: %w", err)
	}
	canonicalRoot, err := filepath.EvalSymlinks(lexicalRoot)
	if err != nil {
		return nil, "", fmt.Errorf("resolve confined root links: %w", err)
	}
	relative, err := filepath.Rel(canonicalRoot, fullPath)
	if err != nil || !under(fullPath, canonicalRoot) {
		return nil, "", fmt.Errorf("path is outside confined root")
	}
	root, err := os.OpenRoot(canonicalRoot)
	if err != nil {
		return nil, "", fmt.Errorf("open confined root: %w", err)
	}
	return root, relative, nil
}

func (s *Server) resolveFileMutationPath(
	rawPath string,
	rawRoot string,
	agentAccess bool,
) (string, error) {
	if agentAccess && strings.TrimSpace(rawRoot) == "" {
		return s.resolveAgentPath(rawPath), nil
	}
	return s.resolveProjectMutationPath(rawPath, rawRoot)
}

func (s *Server) mutationRootForPath(path string) (string, error) {
	roots := []string{s.workspace, s.home}
	s.mu.RLock()
	roots = append(roots, s.extraRoots...)
	s.mu.RUnlock()

	var selected string
	for _, root := range roots {
		cleanRoot := filepath.Clean(root)
		if under(path, cleanRoot) && len(cleanRoot) > len(selected) {
			selected = cleanRoot
		}
	}
	if selected == "" {
		return "", fmt.Errorf("path %q is outside allowed mutation roots", path)
	}
	return selected, nil
}

func under(path string, root string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func shellCommand(command string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		return exec.Command("powershell.exe", "-NoProfile", "-Command", command)
	}
	shell := "bash"
	if p, err := exec.LookPath("bash"); err != nil {
		if p2, err2 := exec.LookPath("sh"); err2 == nil {
			shell = p2
		}
	} else {
		shell = p
	}
	return exec.Command(shell, "-lc", command)
}

func errorResponse(err error) response {
	var runtimeErr *runtimeError
	if errors.As(err, &runtimeErr) {
		return response{OK: false, Error: err.Error(), Code: runtimeErr.code}
	}
	code := "internal"
	switch {
	case errors.Is(err, os.ErrNotExist):
		code = "not_found"
	case errors.Is(err, os.ErrPermission):
		code = "permission_denied"
	}
	return response{OK: false, Error: err.Error(), Code: code}
}
