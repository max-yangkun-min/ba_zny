package cmd

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/spf13/cobra"
)

const maxUIHTMLBytes = 200 * 1024

type uiPayload struct {
	Meta uiMeta `json:"_meta"`
}

type uiMeta struct {
	UI uiSpec `json:"ui"`
}

type uiSpec struct {
	ResourceURI  string `json:"resourceUri,omitempty"`
	ResourceHTML string `json:"resourceHTML,omitempty"`
	SourcePath   string `json:"sourcePath,omitempty"`
	Target       string `json:"target"`
	Height       int    `json:"height"`
	Title        string `json:"title,omitempty"`
}

func newUiCmd() *cobra.Command {
	var urlValue string
	var htmlPath string
	var inline bool
	var preview bool
	var title string
	var height int

	c := &cobra.Command{
		Use:   "ui",
		Short: "向 Blade 发送本地 UI 预览",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			hasURL := strings.TrimSpace(urlValue) != ""
			hasHTML := strings.TrimSpace(htmlPath) != ""
			if hasURL == hasHTML {
				return client.NewInputError("必须且只能指定一个：--url 或 --html")
			}
			if inline && preview {
				return client.NewInputError("--inline 与 --preview 不能同时使用")
			}
			if height <= 0 {
				return client.NewInputError("--height 必须大于 0")
			}

			target := "preview"
			if hasHTML {
				target = "inline"
			}
			if inline {
				target = "inline"
			}
			if preview {
				target = "preview"
			}

			spec := uiSpec{
				Target: target,
				Height: height,
				Title:  strings.TrimSpace(title),
			}
			if hasURL {
				uri, err := normalizeUIURL(urlValue)
				if err != nil {
					return err
				}
				spec.ResourceURI = uri
				if target == "preview" {
					if err := registerSessionPreview(uri); err != nil {
						return err
					}
				}
			} else {
				sourcePath, err := resolveWorkspaceFile(htmlPath)
				if err != nil {
					return err
				}
				if target == "preview" {
					info, err := os.Stat(sourcePath)
					if err != nil {
						return fmt.Errorf("读取 HTML 文件信息失败: %w", err)
					}
					if !info.Mode().IsRegular() {
						return client.NewInputError("--html 必须指向普通文件")
					}
				} else {
					html, err := readUIHTML(sourcePath)
					if err != nil {
						return err
					}
					spec.ResourceHTML = html
				}
				spec.SourcePath = sourcePath
			}

			enc := json.NewEncoder(os.Stdout)
			return enc.Encode(uiPayload{Meta: uiMeta{UI: spec}})
		},
	}
	c.Flags().StringVar(&urlValue, "url", "", "要在预览区打开的 URL")
	c.Flags().StringVar(&htmlPath, "html", "", "要内联展示的 HTML 文件路径")
	c.Flags().BoolVar(&inline, "inline", false, "在对话内展示")
	c.Flags().BoolVar(&preview, "preview", false, "在右侧预览区展示")
	c.Flags().StringVar(&title, "title", "", "UI 标题")
	c.Flags().IntVar(&height, "height", 240, "内联展示高度")
	return c
}

func registerSessionPreview(previewURL string) error {
	sessionID := strings.TrimSpace(os.Getenv("BLADE_SESSION_ID"))
	if sessionID == "" {
		return nil
	}
	cli, err := newClient()
	if err != nil {
		return err
	}
	var response struct {
		PreviewURL string `json:"preview_url"`
	}
	return cli.Post(
		"/api/sessions/"+url.PathEscape(sessionID)+"/preview-url",
		map[string]string{"url": previewURL},
		&response,
	)
}

func normalizeUIURL(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", client.NewInputError("--url 必须是完整 URL")
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", client.NewInputError("--url 只支持 http 或 https")
	}
	return value, nil
}

func readUIHTML(safePath string) (string, error) {
	info, err := os.Stat(safePath)
	if err != nil {
		return "", fmt.Errorf("读取 HTML 文件失败: %w", err)
	}
	if info.IsDir() {
		return "", client.NewInputError("--html 必须指向文件，不能是目录")
	}
	maxBytes := int64(maxUIHTMLBytes)
	limitLabel := "200KB"
	if info.Size() > maxBytes {
		return "", client.NewInputError(fmt.Sprintf("--html 文件不能超过 %s", limitLabel))
	}
	content, err := os.ReadFile(safePath)
	if err != nil {
		return "", fmt.Errorf("读取 HTML 文件失败: %w", err)
	}
	if int64(len(content)) > maxBytes {
		return "", client.NewInputError(fmt.Sprintf("--html 文件不能超过 %s", limitLabel))
	}
	return string(content), nil
}

func resolveWorkspaceFile(path string) (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	workspaceRoot := findWorkspaceRoot(cwd)
	workspace, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("读取 HTML 文件失败: %w", err)
	}
	resolvedPath, err := filepath.EvalSymlinks(absPath)
	if err != nil {
		return "", fmt.Errorf("读取 HTML 文件失败: %w", err)
	}
	relative, err := filepath.Rel(workspace, resolvedPath)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return "", client.NewInputError("--html 只能读取当前工作区内的文件")
	}
	return resolvedPath, nil
}

func findWorkspaceRoot(start string) string {
	current := start
	for {
		if info, err := os.Stat(filepath.Join(current, ".agent")); err == nil && info.IsDir() {
			return current
		}
		parent := filepath.Dir(current)
		if parent == current {
			return start
		}
		current = parent
	}
}
