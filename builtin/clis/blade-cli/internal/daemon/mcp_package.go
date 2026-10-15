package daemon

import (
	"archive/tar"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func unpackMCPPackage(archive, destination string) error {
	defer os.Remove(archive)
	if destination == "" {
		return errors.New("empty package destination")
	}
	if _, err := os.Stat(filepath.Join(destination, ".blade-mcp-ready")); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0700); err != nil {
		return err
	}
	staging, err := os.MkdirTemp(filepath.Dir(destination), ".mcp-staging-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	root, err := os.OpenRoot(staging)
	if err != nil {
		return err
	}
	defer root.Close()
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	reader := tar.NewReader(io.LimitReader(file, 65<<20))
	var total int64
	count := 0
	for {
		header, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		count++
		total += header.Size
		if count > 10000 || header.Size < 0 || total > 64<<20 || !filepath.IsLocal(header.Name) || strings.Contains(header.Name, "\\") {
			return errors.New("invalid package member")
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err = mkdirPackageDirs(root, header.Name); err != nil {
				return err
			}
		// tar.Reader.Next normalizes legacy regular-file flags to TypeReg.
		case tar.TypeReg:
			if err = mkdirPackageDirs(root, filepath.Dir(header.Name)); err != nil {
				return err
			}
			out, err := root.OpenFile(header.Name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, os.FileMode(header.Mode)&0777)
			if err != nil {
				return err
			}
			_, err = io.CopyN(out, reader, header.Size)
			closeErr := out.Close()
			if err != nil {
				return err
			}
			if closeErr != nil {
				return closeErr
			}
		default:
			return errors.New("unsupported package member")
		}
	}
	marker, err := root.OpenFile(".blade-mcp-ready", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err = marker.Close(); err != nil {
		return err
	}
	if err = os.Rename(staging, destination); err != nil {
		if _, ready := os.Stat(filepath.Join(destination, ".blade-mcp-ready")); ready == nil {
			return nil
		}
		return err
	}
	return nil
}

func mkdirPackageDirs(root *os.Root, name string) error {
	if name == "." {
		return nil
	}
	path := ""
	for _, part := range strings.Split(filepath.Clean(name), string(filepath.Separator)) {
		path = filepath.Join(path, part)
		if err := root.Mkdir(path, 0700); err != nil {
			if !os.IsExist(err) {
				return err
			}
			info, statErr := root.Stat(path)
			if statErr != nil || !info.IsDir() {
				return errors.New("package directory unavailable")
			}
		}
	}
	return nil
}
