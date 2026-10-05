package execution

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// Immutable package bytes travel over the existing sandbox file channel.
// Session projections remain user-editable and never serve as MCP executables.
func prepareMCPPackage(ctx context.Context, client *Client, source, destination string) (string, error) {
	root, err := os.OpenRoot(source)
	if err != nil {
		return "", err
	}
	defer root.Close()
	var archive bytes.Buffer
	writer := tar.NewWriter(&archive)
	err = fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if name == "." {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() && !info.IsDir() {
			return errors.New("插件包包含不支持的文件")
		}
		if info.Size() > 32<<20 {
			return errors.New("插件文件超过上限")
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(name)
		if err = writer.WriteHeader(header); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			file, err := root.Open(name)
			if err != nil {
				return err
			}
			_, err = io.Copy(writer, file)
			file.Close()
			if err != nil {
				return err
			}
		}
		if archive.Len() > 64<<20 {
			return errors.New("插件包超过上限")
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	if err = writer.Close(); err != nil {
		return "", err
	}
	archivePath := destination + "-" + newID() + ".tar"
	err = writeFileChunks(ctx, daemonrpc.BeginFileWriteParams{Path: archivePath, AgentAccess: true}, archive.Bytes(), func(ctx context.Context, method string, params any) (json.RawMessage, error) {
		return client.Call(ctx, "mcp-package-"+newID(), method, params, nil)
	})
	return archivePath, err
}
