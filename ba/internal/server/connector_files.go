package server

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

// copyConnectorPackage publishes a server-private, validated package through a
// directory descriptor. No sandbox-controlled absolute path is used for writes;
// exclusive file creation also refuses existing destination files or symlinks.
func copyConnectorPackage(source string, target *os.Root) error {
	sourceFS := os.DirFS(source)
	return fs.WalkDir(sourceFS, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if name == "." {
			return nil
		}
		relative := filepath.FromSlash(name)
		if entry.IsDir() {
			return target.Mkdir(relative, 0700)
		}
		if !entry.Type().IsRegular() {
			return errors.New("connector package must contain regular files")
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		input, err := sourceFS.Open(name)
		if err != nil {
			return err
		}
		defer input.Close()
		output, err := target.OpenFile(relative, os.O_CREATE|os.O_EXCL|os.O_WRONLY, info.Mode().Perm())
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(output, input)
		closeErr := output.Close()
		if copyErr != nil {
			return copyErr
		}
		return closeErr
	})
}
