package pluginhost

import (
	"archive/tar"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const archiveLimit = 256 << 20

// Archive excludes links and special files, including source-cache symlinks.
func Archive(root string, output io.Writer) error {
	tw := tar.NewWriter(&limitedWriter{writer: output, remaining: archiveLimit})
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if !info.IsDir() && !info.Mode().IsRegular() {
			return errors.New("插件包包含链接或特殊文件")
		}
		header, err := tar.FileInfoHeader(info, "")
		if err != nil {
			return err
		}
		header.Name = filepath.ToSlash(rel)
		if err = tw.WriteHeader(header); err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.Copy(tw, f)
		return err
	})
	if err != nil {
		return err
	}
	return tw.Close()
}
func Unpack(reader io.Reader, expected, destination string) error {
	tmp, err := os.MkdirTemp(filepath.Dir(destination), ".package-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	h := sha256.New()
	limited := io.LimitReader(reader, archiveLimit+1)
	tr := tar.NewReader(io.TeeReader(limited, h))
	total := int64(0)
	for {
		header, e := tr.Next()
		if e == io.EOF {
			break
		}
		if e != nil {
			return e
		}
		clean := filepath.Clean(header.Name)
		if clean == "." || filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(header.Name, "\\") {
			return errors.New("插件包路径无效")
		}
		path := filepath.Join(tmp, clean)
		if header.Typeflag == tar.TypeDir {
			if e = os.MkdirAll(path, 0755); e != nil {
				return e
			}
			continue
		}
		if header.Typeflag != tar.TypeReg {
			return errors.New("插件包包含特殊文件")
		}
		total += header.Size
		if total > archiveLimit {
			return errors.New("插件包超过上限")
		}
		if e = os.MkdirAll(filepath.Dir(path), 0755); e != nil {
			return e
		}
		mode := os.FileMode(0444)
		if header.Mode&0111 != 0 {
			mode = 0555
		}
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if e != nil {
			return e
		}
		_, e = io.Copy(f, tr)
		closeErr := f.Close()
		if e != nil {
			return e
		}
		if closeErr != nil {
			return closeErr
		}
	}
	// Consume tar padding, included in the transfer checksum.
	if _, err = io.Copy(io.Discard, io.TeeReader(limited, h)); err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != expected {
		return errors.New("插件包摘要不符")
	}
	if err = os.Chmod(tmp, 0755); err != nil {
		return err
	}
	return os.Rename(tmp, destination)
}

type limitedWriter struct {
	writer    io.Writer
	remaining int64
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	if int64(len(p)) > w.remaining {
		return 0, errors.New("插件包超过上限")
	}
	n, err := w.writer.Write(p)
	w.remaining -= int64(n)
	return n, err
}
