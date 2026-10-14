package cmd

import (
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const envSessionID = "BLADE_SESSION_ID"

func currentSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv(envSessionID))
	if sessionID == "" {
		return "", client.NewInputError("%s 未设置；请在 Blade Agent 会话沙盒内运行 blade", envSessionID)
	}
	return sessionID, nil
}

type fileEntry struct {
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	IsDir     bool     `json:"is_dir"`
	CreatedAt float64  `json:"created_at"`
	Tags      []string `json:"tags"`
}

type copyFileResp struct {
	Path string `json:"path"`
}

func newSessionCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "session",
		Short: "会话文件：上传、查看目录树、下载文件或目录",
	}
	c.AddCommand(newSessionCopyFileCmd())
	c.AddCommand(newSessionUploadCmd())
	c.AddCommand(newSessionUploadSkillCmd())
	c.AddCommand(newSessionTreeCmd())
	c.AddCommand(newSessionCopyDirCmd())
	return c
}

func newSessionCopyFileCmd() *cobra.Command {
	var out string
	c := &cobra.Command{
		Use:   "copy-file <session-id> <file-path>",
		Short: "复制历史会话文件到本地",
		Example: `blade session copy-file abc12345 "output/年度报告.pptx"
blade session copy-file abc12345 "output/年度报告.pptx" --out ./report.pptx`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			target, err := deduplicateOutputPath(out, args[1])
			if err != nil {
				return err
			}
			if err := downloadToFile(cli, sessionFilePath(args[0], args[1]), target); err != nil {
				return err
			}
			abs, err := filepath.Abs(target)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), copyFileResp{Path: abs}, renderCopyFile)
		},
	}
	c.Flags().StringVar(&out, "out", "", "输出路径")
	return c
}

func sessionLSPath(sessionID, dir string) string {
	base := "/api/sessions/" + pathEscape(sessionID) + "/ls/"
	dir = strings.Trim(strings.TrimSpace(dir), "/")
	if dir == "" {
		return base
	}
	return base + escapePathSegments(dir)
}

func sessionFilePath(sessionID, filePath string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/files/" + escapePathSegments(strings.TrimLeft(filePath, "/"))
}

func escapePathSegments(p string) string {
	parts := strings.Split(p, "/")
	for i, part := range parts {
		parts[i] = pathEscape(part)
	}
	return strings.Join(parts, "/")
}

func pathEscape(s string) string {
	return url.PathEscape(path.Clean("/" + s)[1:])
}

func deduplicateOutputPath(out, sourcePath string) (string, error) {
	target := strings.TrimSpace(out)
	if target == "" {
		target = filepath.Base(filepath.Clean(sourcePath))
	}
	target = filepath.Clean(target)
	if !filepath.IsAbs(target) && (target == ".." || strings.HasPrefix(target, ".."+string(filepath.Separator))) {
		return "", fmt.Errorf("--out must stay within the current directory unless it is an absolute path")
	}
	info, err := os.Stat(target)
	if err == nil && info.IsDir() {
		target = filepath.Join(target, filepath.Base(filepath.Clean(sourcePath)))
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	dir := filepath.Dir(target)
	ext := filepath.Ext(target)
	base := strings.TrimSuffix(filepath.Base(target), ext)
	candidate := target
	for i := 1; ; i++ {
		if _, err := os.Stat(candidate); os.IsNotExist(err) {
			return candidate, nil
		} else if err != nil {
			return "", err
		}
		candidate = filepath.Join(dir, fmt.Sprintf("%s_%d%s", base, i, ext))
	}
}

func renderCopyFile(data any) string {
	resp, ok := data.(copyFileResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf("copied to: %s\n", resp.Path)
}
