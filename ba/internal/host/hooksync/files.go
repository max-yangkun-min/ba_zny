package hooksync

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const manifestLimit = 256 << 10
const unpackLimit = 200 << 20

var ErrInvalid = errors.New("invalid hook package or snapshot")

func digest(raw []byte) string {
	x := sha256.Sum256(raw)
	return hex.EncodeToString(x[:])
}

// Walk by descriptor so a symlink swapped into a sandbox directory cannot
// redirect a host read or write.
func directory(path string, create bool) (*os.File, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	root, err := os.Open("/")
	if err != nil {
		return nil, err
	}
	if path == "/" {
		return root, nil
	}
	result, err := descend(root, strings.TrimPrefix(path, "/"), create)
	root.Close()
	return result, err
}

func descend(root *os.File, path string, create bool) (*os.File, error) {
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW
	fd, err := unix.Openat(int(root.Fd()), ".", flags, 0)
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(path, "/") {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			unix.Close(fd)
			return nil, ErrInvalid
		}
		next, openErr := unix.Openat(fd, part, flags, 0)
		if errors.Is(openErr, unix.ENOENT) && create {
			if err := unix.Mkdirat(fd, part, 0755); err != nil && !errors.Is(err, unix.EEXIST) {
				unix.Close(fd)
				return nil, err
			}
			next, openErr = unix.Openat(fd, part, flags, 0)
		}
		unix.Close(fd)
		if openErr != nil {
			return nil, openErr
		}
		fd = next
	}
	return os.NewFile(uintptr(fd), path), nil
}

func readRegular(dir *os.File, name string, limit int64) ([]byte, error) {
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, ErrInvalid
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(raw)) > limit {
		return nil, ErrInvalid
	}
	return raw, err
}

var matcher = regexp.MustCompile(`^[A-Za-z0-9_.:\-|*^$ ]*$`)

func validate(raw []byte) error {
	var config struct {
		Hooks map[string][]struct {
			Matcher json.RawMessage `json:"matcher"`
			Hooks   []struct {
				Type    json.RawMessage `json:"type"`
				Command json.RawMessage `json:"command"`
				Module  json.RawMessage `json:"module"`
				Timeout json.RawMessage `json:"timeout"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if !utf8.Valid(raw) || json.Unmarshal(raw, &config) != nil || config.Hooks == nil {
		return ErrInvalid
	}
	var count int
	for _, rules := range config.Hooks {
		if rules == nil {
			return ErrInvalid
		}
		for _, rule := range rules {
			pattern, ok := readString(rule.Matcher)
			if !ok || rule.Hooks == nil || !matcher.MatchString(pattern) || strings.Count(pattern, "*") > 2 {
				return ErrInvalid
			}
			if _, err := regexp.Compile(pattern); err != nil {
				return ErrInvalid
			}
			for _, item := range rule.Hooks {
				count++
				typeName, validType := readString(item.Type)
				command, validCommand := readString(item.Command)
				_, validModule := readString(item.Module)
				if count > 32 || !validType || !validCommand || !validModule ||
					(typeName == "" || typeName == "command") && strings.TrimSpace(command) == "" {
					return ErrInvalid
				}
				if len(item.Timeout) != 0 {
					var timeout float64
					if json.Unmarshal(item.Timeout, &timeout) != nil || timeout <= 0 || math.IsInf(timeout, 0) {
						return ErrInvalid
					}
				}
			}
		}
	}
	return nil
}

func readString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 {
		return "", true
	}
	var value string
	if raw[0] != '"' || json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

type contextReader struct {
	context.Context
	io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func unpack(ctx context.Context, raw []byte, dir *os.File) error {
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return ErrInvalid
	}
	var count int
	var remaining = int64(unpackLimit)
	for _, member := range z.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.TrimSuffix(member.Name, "/")
		for _, part := range strings.Split(name, "/") {
			if part == "" || part == "." || part == ".." || strings.ContainsAny(part, "\\:\x00") {
				return ErrInvalid
			}
		}
		mode := member.Mode()
		if mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
			return ErrInvalid
		}
		if mode.IsDir() {
			continue
		}
		count++
		if !mode.IsRegular() || count > 500 || member.UncompressedSize64 > uint64(remaining) {
			return ErrInvalid
		}
		parent, err := descend(dir, filepath.Dir(name), true)
		if err != nil {
			return err
		}
		n, err := extractFile(ctx, parent, filepath.Base(name), member, remaining)
		parent.Close()
		if err != nil {
			return err
		}
		remaining -= n
	}
	return nil
}

func extractFile(ctx context.Context, dir *os.File, name string, member *zip.File, remaining int64) (int64, error) {
	in, err := member.Open()
	if err != nil {
		return 0, ErrInvalid
	}
	defer in.Close()
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC,
		uint32(0644|member.Mode().Perm()&0111))
	if err != nil {
		return 0, err
	}
	out := os.NewFile(uintptr(fd), name)
	defer out.Close()
	n, err := io.Copy(out, io.LimitReader(contextReader{ctx, in}, remaining+1))
	if err != nil {
		return n, err
	}
	if n > remaining {
		return n, ErrInvalid
	}
	return n, out.Sync()
}

func lock(ctx context.Context, workspace, sid string) (*os.File, error) {
	dir, err := directory(filepath.Join(workspace, ".resource-locks"), true)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	name := sid + ".lock"
	fd, err := unix.Openat(int(dir.Fd()), name, unix.O_RDWR|unix.O_CREAT|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), name)
	for {
		if ctx.Err() != nil {
			file.Close()
			return nil, ctx.Err()
		}
		err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			return file, nil
		}
		if !errors.Is(err, unix.EWOULDBLOCK) {
			file.Close()
			return nil, fmt.Errorf("lock hook resources: %w", err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func atomicWrite(ctx context.Context, path string, data []byte) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".hooks-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// Remove only entries below the pinned runtime directory, without following
// any symlinks left by the sandbox.
func removeTree(dir *os.File, name string) error {
	child, err := descend(dir, name, false)
	if err != nil {
		if errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.ELOOP) {
			return unix.Unlinkat(int(dir.Fd()), name, 0)
		}
		return err
	}
	names, err := child.Readdirnames(-1)
	if err == nil {
		for _, entry := range names {
			err = removeTree(child, entry)
			if err != nil {
				break
			}
		}
	}
	child.Close()
	if err != nil {
		return err
	}
	return unix.Unlinkat(int(dir.Fd()), name, unix.AT_REMOVEDIR)
}
