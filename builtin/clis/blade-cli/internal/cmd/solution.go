package cmd

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

const solutionPublishTimeout = 120 * time.Second

var (
	solutionExcludeDirs  = map[string]bool{".git": true, "__pycache__": true, "node_modules": true, ".venv": true, ".agent": true, ".agents": true}
	solutionExcludeFiles = map[string]bool{".env": true}
	solutionEnvExamples = map[string]bool{".env.example": true, ".env.sample": true, ".env.template": true}
)

func isExcludedSolutionFile(name string) bool {
	if solutionExcludeFiles[name] {
		return true
	}
	if name == ".env" || strings.HasPrefix(name, ".env.") {
		return !solutionEnvExamples[name]
	}
	return false
}

func readManifestID(dir string) string {
	raw, err := os.ReadFile(filepath.Join(dir, "solution.yaml"))
	if err != nil {
		return ""
	}
	var meta struct {
		ID string `yaml:"id"`
	}
	if err := yaml.Unmarshal(raw, &meta); err != nil {
		return ""
	}
	return strings.TrimSpace(meta.ID)
}

type solutionUploadResp struct {
	ID      string `json:"id"`
	Message string `json:"message"`
}

func newHubSolutionCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "solution",
		Short: "解决方案：发布到解决方案库",
	}
	c.AddCommand(newSolutionPublishCmd())
	return c
}

func newSolutionPublishCmd() *cobra.Command {
	var org, name string
	var overwrite, skipBuildCheck bool
	c := &cobra.Command{
		Use:     "publish --org <organization> [path]",
		Short:   "把解决方案目录发布到解决方案库",
		Example: `blade hub solution publish --org blade solutions/my-solution`,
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
				solutionName = readManifestID(dir)
			}
			if solutionName == "" {
				abs, err := filepath.Abs(dir)
				if err != nil {
					return client.NewInputError("无法解析目录：%v", err)
				}
				solutionName = filepath.Base(abs)
			}

			if !skipBuildCheck {
				if err := preCompileCheck(dir); err != nil {
					return err
				}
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
	c.Flags().BoolVar(&skipBuildCheck, "skip-build-check", false, "跳过 custom 方案发布前的预编译测试")
	return c
}

func preCompileCheck(dir string) error {
	metaRaw, err := os.ReadFile(filepath.Join(dir, "solution.yaml"))
	if err != nil {
		return nil
	}
	var meta struct {
		Type string `yaml:"type"`
	}
	_ = yaml.Unmarshal(metaRaw, &meta)
	if strings.TrimSpace(meta.Type) != "custom" {
		return nil
	}
	composeRaw, err := os.ReadFile(filepath.Join(dir, "deploy", "docker-compose.yaml"))
	if err != nil {
		return nil
	}
	var cf struct {
		Services map[string]struct {
			Build any `yaml:"build"`
		} `yaml:"services"`
	}
	if err := yaml.Unmarshal(composeRaw, &cf); err != nil {
		return client.NewInputError("deploy/docker-compose.yaml 不是合法 YAML：%v", err)
	}

	type buildSvc struct{ name, context, dockerfile string }
	var svcs []buildSvc
	for name, svc := range cf.Services {
		ctx, dockerfile := buildSpec(svc.Build)
		if ctx == "" {
			continue
		}
		svcs = append(svcs, buildSvc{name, ctx, dockerfile})
	}
	if len(svcs) == 0 {
		return nil
	}
	if !dockerAvailable() {
		fmt.Fprintln(os.Stderr, "提示：docker 不可用，跳过预编译测试（部署时仍会按 Dockerfile 构建镜像）")
		return nil
	}
	for _, s := range svcs {
		ctx := filepath.Clean(filepath.Join(dir, "deploy", s.context))
		if info, err := os.Stat(ctx); err != nil || !info.IsDir() {
			return client.NewInputError("service %s 的 build context 不存在：%s", s.name, s.context)
		}
		dockerfilePath := filepath.Join(ctx, s.dockerfile)
		fmt.Fprintf(os.Stderr, "预编译测试 service %q：docker build %s（Dockerfile: %s）…\n", s.name, ctx, s.dockerfile)
		if out, err := runDockerBuild(ctx, dockerfilePath); err != nil {
			return client.NewInputError(
				"预编译失败（service %s，docker build 未通过）——修好再发布，或 --skip-build-check 跳过：\n%s",
				s.name, tailLines(out, 40),
			)
		}
	}
	return nil
}

func buildSpec(b any) (context, dockerfile string) {
	dockerfile = "Dockerfile"
	switch v := b.(type) {
	case string:
		return v, dockerfile
	case map[string]any:
		ctx, _ := v["context"].(string)
		if df, ok := v["dockerfile"].(string); ok && strings.TrimSpace(df) != "" {
			dockerfile = df
		}
		return ctx, dockerfile
	}
	return "", dockerfile
}

func dockerAvailable() bool {
	if _, err := exec.LookPath("docker"); err != nil {
		return false
	}
	return exec.Command("docker", "info").Run() == nil
}

func runDockerBuild(ctx, dockerfilePath string) (string, error) {
	cmd := exec.Command("docker", "build", "--pull", "--rm", "-f", dockerfilePath, ctx)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func tailLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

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
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if isExcludedSolutionFile(d.Name()) {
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
