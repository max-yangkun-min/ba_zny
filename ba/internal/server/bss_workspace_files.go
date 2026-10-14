package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/sessioncap"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

func resolveBSSSandboxUserID(ctx context.Context, database *sql.DB, postgres bool, ownerID string) (string, error) {
	if ownerID == "" {
		return "", errors.New("session owner is empty")
	}
	// Anonymous sandbox identities are deliberately isolated and do not have an
	// OAuth account row. They must use the same synthetic identity as Python.
	if sessioncap.SessionID(ownerID) != "" {
		return ownerID, nil
	}
	if database == nil {
		return "", errors.New("user database is unavailable")
	}
	var subject string
	if err := database.QueryRowContext(ctx,
		`SELECT provider_user_id FROM oauth_accounts WHERE user_id=`+sqlBind(postgres, 1)+` AND provider='casdoor'`, ownerID,
	).Scan(&subject); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", errors.New("session owner has no verified OAuth subject")
		}
		return "", err
	}
	if strings.TrimSpace(subject) == "" {
		return "", errors.New("session owner has an empty OAuth subject")
	}
	return subject, nil
}

// bssWorkspaceFiles keeps BA's authenticated file routes on the same user
// volume that executes the session. The BSS FileService is the only storage
// access used here; no BA-local workspace fallback is permitted.
type bssWorkspaceFiles struct {
	client      bsspb.FileServiceClient
	lifecycle   bsspb.LifecycleServiceClient
	exec        bsspb.ExecServiceClient
	token       string
	userID      string
	containerID string
	root        string
	ownerID     string
	viewerID    string
	mu          sync.RWMutex
}

func newBSSWorkspaceFiles(ctx context.Context, reader *sessions.Reader, client bsspb.FileServiceClient, lifecycle bsspb.LifecycleServiceClient, exec bsspb.ExecServiceClient, token, sessionID, ownerID, sandboxUserID, viewerID string) (*bssWorkspaceFiles, error) {
	if reader == nil || client == nil || lifecycle == nil || exec == nil || ownerID == "" || sandboxUserID == "" {
		return nil, ErrDaemonLookupUnavailable
	}
	s, err := reader.Get(ctx, sessionID)
	if err != nil || s == nil || s.UserID == nil || *s.UserID != ownerID {
		return nil, fs.ErrNotExist
	}
	root, err := reader.ExecutionWorkspace(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	if root == "" && s.WorkspacePath != nil {
		root = *s.WorkspacePath
	}
	if root == "" {
		root, err = reader.ProjectRootWorkspace(ctx, sessionID)
		if err != nil {
			return nil, err
		}
	}
	if root == "" {
		root = path.Join("/root/智能助手工作空间", sessionID)
	}
	root = path.Clean(root)
	if root != "/root" && !strings.HasPrefix(root, "/root/") {
		return nil, fmt.Errorf("workspace path outside BSS user home")
	}
	return &bssWorkspaceFiles{
		client: client, lifecycle: lifecycle, exec: exec, token: token, userID: sandboxUserID,
		root: root, ownerID: ownerID, viewerID: viewerID,
	}, nil
}

func (d *bssWorkspaceFiles) ensure(ctx context.Context) error {
	resp, err := d.lifecycle.EnsureRunning(d.rpcContext(ctx), &bsspb.EnsureRunningRequest{UserId: d.userID, SandboxType: "default"})
	if err != nil {
		return err
	}
	if resp.GetContainerId() == "" {
		return fmt.Errorf("BSS returned an empty container id")
	}
	d.mu.Lock()
	d.containerID = resp.GetContainerId()
	d.mu.Unlock()
	return nil
}

func (d *bssWorkspaceFiles) confinementRoot() string {
	if d.viewerID == d.ownerID {
		return "/root"
	}
	return d.root
}

func (d *bssWorkspaceFiles) containerIDValue() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.containerID
}

func (d *bssWorkspaceFiles) rpcContext(ctx context.Context) context.Context {
	return metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+d.token)
}

func bssShellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func (d *bssWorkspaceFiles) resolve(raw string) (string, error) {
	if raw == "" || raw == "." {
		return d.root, nil
	}
	for _, part := range strings.Split(raw, "/") {
		if part == ".." || part == ".blade" {
			return "", fs.ErrPermission
		}
	}
	var full string
	if path.IsAbs(raw) {
		full = path.Clean(raw)
	} else {
		full = path.Join(d.root, raw)
	}
	if full != "/root" && !strings.HasPrefix(full, "/root/") {
		return "", fs.ErrPermission
	}
	// A shared-session viewer is scoped to the session workspace. Only the
	// owner retains the historical ability to browse the wider user home.
	if d.viewerID != d.ownerID && full != d.root && !strings.HasPrefix(full, strings.TrimSuffix(d.root, "/")+"/") {
		return "", fs.ErrPermission
	}
	return full, nil
}

func (d *bssWorkspaceFiles) resolveRemote(ctx context.Context, raw string) (string, error) {
	full, err := d.resolve(raw)
	if err != nil {
		return "", err
	}
	root := d.confinementRoot()
	command := "root=$(realpath -e -- " + bssShellQuote(root) + ") && " +
		"target=$(realpath -m -- " + bssShellQuote(full) + ") && " +
		"printf '%s\\t%s' \"$root\" \"$target\""
	output, exitCode, err := d.runCommand(ctx, command, 5*time.Second)
	if err != nil {
		return "", err
	}
	if exitCode != 0 {
		return "", fs.ErrPermission
	}
	resolvedRoot, resolvedPath, ok := strings.Cut(strings.TrimSpace(output), "\t")
	if !ok || resolvedRoot == "" || resolvedPath == "" ||
		(resolvedPath != resolvedRoot && !strings.HasPrefix(resolvedPath, strings.TrimSuffix(resolvedRoot, "/")+"/")) {
		return "", fs.ErrPermission
	}
	return resolvedPath, nil
}

// runCommand first uses BSS's daemon fast path. If this sandbox image has no
// file-daemon socket, RunCommand reports DaemonAvailable=false without running
// the command; use BSS's ordinary Start/Attach exec API as the documented
// fallback. File listing and Stat already have their own non-daemon fallbacks.
func (d *bssWorkspaceFiles) runCommand(ctx context.Context, command string, timeout time.Duration) (string, int32, error) {
	rpcCtx := d.rpcContext(ctx)
	resp, err := d.exec.RunCommand(rpcCtx, &bsspb.RunCommandRequest{
		ContainerId: d.containerIDValue(), Command: command, Cwd: "/root", TimeoutSec: timeout.Seconds(),
	})
	if err != nil {
		return "", 0, err
	}
	if resp.GetDaemonAvailable() {
		if resp.GetTimedOut() {
			return resp.GetOutput(), resp.GetExitCode(), context.DeadlineExceeded
		}
		return resp.GetOutput(), resp.GetExitCode(), nil
	}

	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	execID, err := d.exec.Start(d.rpcContext(ctx), &bsspb.StartRequest{
		ContainerId: d.containerIDValue(),
		Cmd:         []string{"/bin/sh", "-c", "cd -- /root && " + command},
	})
	if err != nil {
		return "", 0, fmt.Errorf("BSS exec fallback start: %w", err)
	}
	stream, err := d.exec.Attach(d.rpcContext(ctx), &bsspb.AttachRequest{ExecId: execID.GetExecId()})
	if err != nil {
		return "", 0, fmt.Errorf("BSS exec fallback attach: %w", err)
	}
	var output strings.Builder
	for {
		chunk, recvErr := stream.Recv()
		if recvErr != nil {
			if errors.Is(recvErr, io.EOF) {
				return output.String(), 0, errors.New("BSS exec fallback ended before exit status")
			}
			if errors.Is(recvErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
				stopCtx, stopCancel := context.WithTimeout(context.Background(), time.Second)
				_, _ = d.exec.Signal(d.rpcContext(stopCtx), &bsspb.SignalRequest{ExecId: execID.GetExecId(), Signal: "SIGKILL"})
				stopCancel()
			}
			return output.String(), 0, fmt.Errorf("BSS exec fallback receive: %w", recvErr)
		}
		output.Write(chunk.GetStdout())
		if chunk.GetClosed() {
			return output.String(), chunk.GetExitCode(), nil
		}
	}
}

func (d *bssWorkspaceFiles) ListDir(ctx context.Context, raw string) ([]workspace.ListEntry, error) {
	if err := d.ensure(ctx); err != nil {
		return nil, err
	}
	full, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return nil, err
	}
	st, err := d.client.Stat(d.rpcContext(ctx), &bsspb.StatRequest{ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot()})
	if err != nil {
		return nil, err
	}
	if !st.GetExists() {
		return []workspace.ListEntry{}, nil
	}
	resp, err := d.client.List(d.rpcContext(ctx), &bsspb.ListRequest{ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot()})
	if err != nil {
		return nil, err
	}
	items := make([]workspace.ListEntry, 0, len(resp.GetEntries()))
	for _, entry := range resp.GetEntries() {
		name := entry.GetName()
		if name == "" || name == ".blade" || strings.HasPrefix(name, ".") {
			continue
		}
		items = append(items, workspace.ListEntry{Name: name, Path: path.Join(full, name), IsDir: entry.GetIsDir(), Tags: []string{}})
	}
	return items, nil
}

func (d *bssWorkspaceFiles) ReadFile(ctx context.Context, raw string) (DaemonFile, error) {
	if err := d.ensure(ctx); err != nil {
		return DaemonFile{}, err
	}
	full, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return DaemonFile{}, err
	}
	st, err := d.client.Stat(d.rpcContext(ctx), &bsspb.StatRequest{ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot()})
	if err != nil {
		return DaemonFile{}, err
	}
	if !st.GetExists() {
		return DaemonFile{}, fs.ErrNotExist
	}
	if st.GetIsDir() {
		return DaemonFile{}, fs.ErrInvalid
	}
	if st.GetSizeBytes() > 32<<20 {
		return DaemonFile{}, fmt.Errorf("file exceeds 32 MB read limit")
	}
	stream, err := d.client.ReadWorkspaceFile(d.rpcContext(ctx), &bsspb.ReadFileRequest{
		ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot(),
	})
	if err != nil {
		return DaemonFile{}, err
	}
	const maxRead = 32 << 20
	content := make([]byte, 0)
	for {
		chunk, readErr := stream.Recv()
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return DaemonFile{}, readErr
		}
		if len(content)+len(chunk.GetData()) > maxRead {
			return DaemonFile{}, fmt.Errorf("file exceeds 32 MB read limit")
		}
		content = append(content, chunk.GetData()...)
	}
	return DaemonFile{Name: path.Base(full), Content: content}, nil
}

func (d *bssWorkspaceFiles) ArchivePath(ctx context.Context, raw string) (string, string, error) {
	if err := d.ensure(ctx); err != nil {
		return "", "", err
	}
	full, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return "", "", err
	}
	stream, err := d.client.Archive(d.rpcContext(ctx), &bsspb.ArchiveRequest{ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot()})
	if err != nil {
		return "", "", archiveRPCError(err)
	}
	tmp, err := os.CreateTemp("", "blade-bss-session-*.zip")
	if err != nil {
		return "", "", err
	}
	defer tmp.Close()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmp.Name())
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return "", "", err
	}
	var received int64
	for {
		chunk, recvErr := stream.Recv()
		if errors.Is(recvErr, io.EOF) {
			break
		}
		if recvErr != nil {
			return "", "", archiveRPCError(recvErr)
		}
		received += int64(len(chunk.GetData()))
		if received > 600<<20 {
			return "", "", workspace.ErrArchiveTooLarge
		}
		if _, err := tmp.Write(chunk.GetData()); err != nil {
			return "", "", err
		}
	}
	if err := tmp.Close(); err != nil {
		return "", "", err
	}
	keep = true
	return tmp.Name(), path.Base(full) + ".zip", nil
}

func archiveRPCError(err error) error {
	switch status.Code(err) {
	case codes.ResourceExhausted:
		return workspace.ErrArchiveTooLarge
	case codes.InvalidArgument:
		return workspace.ErrSymlink
	case codes.PermissionDenied:
		return fs.ErrPermission
	case codes.NotFound:
		return workspace.ErrNotDirectory
	default:
		return err
	}
}

func (d *bssWorkspaceFiles) WriteFile(ctx context.Context, raw string, body io.Reader) error {
	if err := d.ensure(ctx); err != nil {
		return err
	}
	full, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return err
	}
	if full == d.root {
		return fs.ErrPermission
	}
	stream, err := d.client.WriteWorkspaceFile(d.rpcContext(ctx))
	if err != nil {
		return err
	}
	buf := make([]byte, 256<<10)
	first := true
	for {
		n, readErr := body.Read(buf)
		if n > 0 || first {
			chunk := &bsspb.WriteFileChunk{Data: append([]byte(nil), buf[:n]...)}
			if first {
				chunk.ContainerId, chunk.Path, chunk.WorkspaceRoot, first =
					d.containerIDValue(), full, d.confinementRoot(), false
			}
			if err := stream.Send(chunk); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	_, err = stream.CloseAndRecv()
	return err
}

func (d *bssWorkspaceFiles) RemovePath(ctx context.Context, raw string) error {
	if err := d.ensure(ctx); err != nil {
		return err
	}
	full, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return err
	}
	if full == d.root || full == "/root" {
		return fs.ErrPermission
	}
	_, err = d.client.Remove(d.rpcContext(ctx), &bsspb.RemoveRequest{ContainerId: d.containerIDValue(), Path: full, WorkspaceRoot: d.confinementRoot()})
	return err
}

func bssPathExists(err error) bool { return status.Code(err) == codes.AlreadyExists }

func validBSSName(name string) bool {
	return name != "" && name != "." && name != ".." && name != ".blade" && !strings.ContainsAny(name, "/\\\x00")
}

func (d *bssWorkspaceFiles) RenamePath(ctx context.Context, raw, newName string) (string, error) {
	if err := d.ensure(ctx); err != nil {
		return "", err
	}
	newName = strings.TrimSpace(newName)
	if !validBSSName(newName) {
		return "", fs.ErrInvalid
	}
	source, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return "", err
	}
	if source == d.root || source == "/root" {
		return "", fs.ErrPermission
	}
	target := path.Join(path.Dir(source), newName)
	_, err = d.client.Move(d.rpcContext(ctx), &bsspb.MoveRequest{ContainerId: d.containerIDValue(), SourcePath: source, TargetPath: target, WorkspaceRoot: d.confinementRoot()})
	if bssPathExists(err) {
		return "", os.ErrExist
	}
	if err != nil {
		return "", err
	}
	return path.Join(path.Dir(path.Clean(raw)), newName), nil
}

func (d *bssWorkspaceFiles) CopyPath(ctx context.Context, raw string) (string, error) {
	if err := d.ensure(ctx); err != nil {
		return "", err
	}
	source, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return "", err
	}
	if source == d.root || source == "/root" {
		return "", fs.ErrPermission
	}
	name := path.Base(source)
	stem, suffix := name, ""
	if dot := strings.LastIndex(name, "."); dot > 0 {
		stem, suffix = name[:dot], name[dot:]
	}
	for index := 1; index <= 10000; index++ {
		candidate := stem + "_copy" + suffix
		if index > 1 {
			candidate = stem + "_copy_" + strconv.Itoa(index) + suffix
		}
		target := path.Join(path.Dir(source), candidate)
		_, err := d.client.Copy(d.rpcContext(ctx), &bsspb.CopyRequest{ContainerId: d.containerIDValue(), SourcePath: source, TargetPath: target, WorkspaceRoot: d.confinementRoot()})
		if bssPathExists(err) {
			continue
		}
		if err != nil {
			return "", err
		}
		return path.Join(path.Dir(path.Clean(raw)), candidate), nil
	}
	return "", fmt.Errorf("too many conflicting copy names")
}

func (d *bssWorkspaceFiles) SharePath(ctx context.Context, sourceRaw, linkName, folder string) (string, string, error) {
	if err := d.ensure(ctx); err != nil {
		return "", "", err
	}
	if sourceRaw == "" || sourceRaw == "." {
		return "", "", fs.ErrInvalid
	}
	source, err := d.resolveRemote(ctx, sourceRaw)
	if err != nil {
		return "", "", err
	}
	if linkName == "" {
		linkName = path.Base(source)
	}
	if !validBSSName(linkName) {
		return "", "", fs.ErrInvalid
	}
	folder = strings.TrimSpace(folder)
	if path.IsAbs(folder) {
		return "", "", fs.ErrInvalid
	}
	for _, part := range strings.Split(folder, "/") {
		if part == ".." || part == ".blade" {
			return "", "", fs.ErrInvalid
		}
	}
	sharePath := path.Join(".share", folder, linkName)
	target, err := d.resolveRemote(ctx, sharePath)
	if err != nil {
		return "", "", err
	}
	_, err = d.client.Copy(d.rpcContext(ctx), &bsspb.CopyRequest{ContainerId: d.containerIDValue(), SourcePath: source, TargetPath: target, WorkspaceRoot: d.confinementRoot()})
	if bssPathExists(err) {
		return "", "", os.ErrExist
	}
	if err != nil {
		return "", "", err
	}
	return sharePath, sourceRaw, nil
}

func (d *bssWorkspaceFiles) Upload(ctx context.Context, raw string, files []DaemonUpload) (DaemonUploadResult, error) {
	if err := d.ensure(ctx); err != nil {
		return DaemonUploadResult{}, err
	}
	// Upload may be the first operation in a session, before the runner has
	// created its workspace. Mkdir is idempotent and avoids realpath -e failing
	// on that first attachment; keep it off ordinary reads and writes.
	if _, err := d.client.Mkdir(d.rpcContext(ctx), &bsspb.MkdirRequest{
		ContainerId: d.containerIDValue(), Path: d.root, WorkspaceRoot: d.confinementRoot(),
	}); err != nil {
		return DaemonUploadResult{}, fmt.Errorf("create BSS session workspace: %w", err)
	}
	base, err := d.resolveRemote(ctx, raw)
	if err != nil {
		return DaemonUploadResult{}, err
	}
	result := DaemonUploadResult{Uploaded: []string{}, Failed: []string{}}
	for _, file := range files {
		name := file.RelativePath
		if name == "" {
			name = file.Filename
		}
		invalidName := name == "" || path.IsAbs(name)
		for _, part := range strings.Split(name, "/") {
			if part == ".." || part == ".blade" {
				invalidName = true
			}
		}
		if invalidName {
			result.Failed = append(result.Failed, name)
			continue
		}
		candidateName, target := "", ""
		baseName := path.Base(name)
		stem, suffix := baseName, ""
		if dot := strings.LastIndex(baseName, "."); dot > 0 {
			stem, suffix = baseName[:dot], baseName[dot:]
		}
		for index := 0; index <= 1000; index++ {
			candidateName = name
			if index > 0 {
				candidateName = path.Join(path.Dir(name), stem+" ("+strconv.Itoa(index)+")"+suffix)
			}
			target, err = d.resolveRemote(ctx, path.Join(base, candidateName))
			if err != nil || target == d.root {
				break
			}
			st, statErr := d.client.Stat(d.rpcContext(ctx), &bsspb.StatRequest{ContainerId: d.containerIDValue(), Path: target, WorkspaceRoot: d.confinementRoot()})
			if statErr != nil {
				err = statErr
				break
			}
			if !st.GetExists() {
				break
			}
			target = ""
		}
		if err != nil || target == "" || target == d.root {
			result.Failed = append(result.Failed, name)
			continue
		}
		if err := d.WriteFile(ctx, target, file.Content); err != nil {
			result.Failed = append(result.Failed, name)
			continue
		}
		result.Uploaded = append(result.Uploaded, candidateName)
	}
	return result, nil
}

var _ DaemonFileDelegate = (*bssWorkspaceFiles)(nil)
var _ DaemonMutationDelegate = (*bssWorkspaceFiles)(nil)
