package cmd

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 打包 + registry 侧建 repo/同步 main 可能耗时，超时放宽。
const solutionPublishTimeout = 120 * time.Second

// 打包时跳过的目录与文件（凭证 / 版本控制 / 缓存）。
var (
	solutionExcludeDirs  = map[string]bool{".git": true, "__pycache__": true, "node_modules": true, ".venv": true, ".agent": true}
	solutionExcludeFiles = map[string]bool{".env": true}
)

// solutionUploadResp 对应 registry 的 SolutionUploadResponse。
type solutionUploadResp struct {
	ID      string `json:"id"`
	Message string `json:"message"`
}

func newSolutionCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "solution",
		Short: "解决方案：发布到解决方案库",
	}
	c.AddCommand(newSolutionPublishCmd())
	return c
}

func newSolutionPublishCmd() *cobra.Command {
	var org, name string
	var overwrite bool
	c := &cobra.Command{
		Use:     "publish --org <organization> [path]",
		Short:   "把解决方案目录发布到解决方案库",
		Example: `blade solution publish --org blade solutions/my-solution`,
		Long: "把一个解决方案目录打包发布到解决方案库（path 缺省为当前目录）。\n" +
			"解决方案的合法性由解决方案库统一校验，校验未通过会列出全部要修正的问题。",
		Args: cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			org = strings.TrimSpace(org)
			if org == "" {
				return client.NewInputError("--org 不能为空")
			}
			dir := "."
			if len(args) == 1 {
				dir = strings.TrimSpace(args[0])
			}
			if info, err := os.Stat(filepath.Join(dir, "solution.yaml")); err != nil || info.IsDir() {
				return client.NewInputError("%s 下没有 solution.yaml，不是解决方案目录", dir)
			}
			solutionName := strings.TrimSpace(name)
			if solutionName == "" {
				abs, err := filepath.Abs(dir)
				if err != nil {
					return client.NewInputError("无法解析目录：%v", err)
				}
				solutionName = filepath.Base(abs)
			}

			zipBytes, err := zipSolutionDir(dir)
			if err != nil {
				return client.NewInputError("打包失败：%v", err)
			}

			cli, err := newClient()
			if err != nil {
				return err
			}
			query := map[string]string{"overwrite": "false"}
			if overwrite {
				query["overwrite"] = "true"
			}
			var resp solutionUploadResp
			if err := cli.PostMultipart(
				"/api/registry/solutions/"+pathEscape(org)+"/"+pathEscape(solutionName),
				query,
				"file",
				solutionName+".zip",
				zipBytes,
				&resp,
				solutionPublishTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSolutionPublish)
		},
	}
	c.Flags().StringVar(&org, "org", "", "发布到的组织")
	c.Flags().StringVar(&name, "name", "", "解决方案名（缺省取目录名）")
	c.Flags().BoolVar(&overwrite, "overwrite", false, "覆盖同名解决方案（再次发布时需要）")
	return c
}

// zipSolutionDir 把解决方案目录打成 zip：顶层即 solution.yaml 所在层，剔除敏感/缓存文件。
func zipSolutionDir(dir string) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		for _, p := range parts {
			if solutionExcludeDirs[p] {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
		}
		if d.IsDir() {
			return nil
		}
		if solutionExcludeFiles[d.Name()] {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		w, err := zw.Create(filepath.ToSlash(rel))
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func renderSolutionPublish(data any) string {
	resp, ok := data.(solutionUploadResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if resp.ID == "" {
		return "发布未完成\n"
	}
	action := "已更新"
	if resp.Message == "created" {
		action = "已创建"
	}
	return fmt.Sprintf("发布成功（%s）：%s\n打开链接：/open-solution?id=%s\n", action, resp.ID, resp.ID)
}
