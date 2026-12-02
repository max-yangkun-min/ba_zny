package pack

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

const MaxZipBytes = 8 << 20
const MaxZipFiles = 512

// DecodeMiniappZip never writes archive paths to disk or trusts declared sizes.
func DecodeMiniappZip(raw []byte) (PackageInput, error) {
	out := PackageInput{Files: map[string]string{}}
	if len(raw) > MaxZipBytes {
		return out, fmt.Errorf("压缩包超过 8 MiB")
	}
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return out, fmt.Errorf("请选择有效的 ZIP 小程序压缩包")
	}
	if len(z.File) > MaxZipFiles {
		return out, fmt.Errorf("压缩包最多包含 %d 项", MaxZipFiles)
	}
	seen := map[string]bool{}
	total := 0
	for _, f := range z.File {
		if !utf8.ValidString(f.Name) {
			return out, fmt.Errorf("文件名不是 UTF-8: %q", f.Name)
		}
		name := strings.TrimSuffix(f.Name, "/")
		if !FilePath(name) || strings.Contains(name, "\\") || strings.Contains(name, ":") {
			return out, fmt.Errorf("无效的包文件路径: %s", f.Name)
		}
		if seen[name] {
			return out, fmt.Errorf("重复的包文件路径: %s", name)
		}
		seen[name] = true
		if f.Mode() & ^(f.Mode().Perm()|fs.ModeDir) != 0 {
			return out, fmt.Errorf("不接受链接或特殊文件: %s", name)
		}
		if f.FileInfo().IsDir() {
			continue
		}
		if strings.HasPrefix(name, "__MACOSX/") || strings.Contains(name, "/__MACOSX/") || path.Base(name) == ".DS_Store" {
			continue
		}
		reader, e := f.Open()
		if e != nil {
			return out, fmt.Errorf("无法读取文件: %s", name)
		}
		b, e := io.ReadAll(io.LimitReader(reader, int64(MaxPlatformPackageBytes-total+1)))
		reader.Close()
		total += len(b)
		if total > MaxPlatformPackageBytes {
			return out, fmt.Errorf("解压内容超过 6 MiB")
		}
		if e != nil {
			return out, fmt.Errorf("无法读取文件: %s", name)
		}
		if !utf8.Valid(b) || strings.ContainsFunc(string(b), func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) {
			return out, fmt.Errorf("文件 %s 不是 UTF-8 文本；图片请使用 data: URL", name)
		}
		out.Files[name] = string(b)
	}
	if _, ok := out.Files["pack.json"]; !ok {
		top := ""
		for name := range out.Files {
			dir, _, ok := strings.Cut(name, "/")
			if !ok || top != "" && top != dir {
				return out, fmt.Errorf("压缩包须包含 pack.json")
			}
			top = dir
		}
		stripped := map[string]string{}
		for name, value := range out.Files {
			stripped[strings.TrimPrefix(name, top+"/")] = value
		}
		out.Files = stripped
	}
	manifest, ok := out.Files["pack.json"]
	if !ok {
		return out, fmt.Errorf("压缩包须包含 pack.json")
	}
	out.Manifest = []byte(manifest)
	delete(out.Files, "pack.json")
	return out, nil
}
