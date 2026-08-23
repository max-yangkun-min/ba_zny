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

// 打包 + registry 侧建 repo/同步 main 可能耗时，超时放宽。
const solutionPublishTimeout = 120 * time.Second

// 打包时跳过的目录与文件（凭证 / 版本控制 / 缓存 / 会话技能快照）。
// ".agents" 是会话本地技能快照目录（<workspace>/.agents/skills），从工作区根发布时必须排除，
// 否则会把缓存技能一并打进包里。
var (
	solutionExcludeDirs  = map[string]bool{".git": true, "__pycache__": true, "node_modules": true, ".venv": true, ".agent": true, ".agents": true}
	solutionExcludeFiles = map[string]bool{".env": true}
	// 保留的 env 示例文件（不含真实密钥），不排除。
	solutionEnvExamples = map[string]bool{".env.example": true, ".env.sample": true, ".env.template": true}
)

// isExcludedSolutionFile 判断某个文件名是否应跳过：显式排除表、或 .env / .env.<变体>（密钥文件），
// 但保留 .env.example 等示例。
func isExcludedSolutionFile(name string) bool {
	if solutionExcludeFiles[name] {
		return true
	}
	if name == ".env" || strings.HasPrefix(name, ".env.") {
		return !solutionEnvExamples[name]
	}
	return false
}

// readManifestID 从 solution.yaml 读取 id 字段（发布名默认用它，保证与 manifest 一致，
// 避免 registry 目录名与 manifest id 不符导致 /open-solution 加载失败）。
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

// solutionUploadResp 对应 registry 的 SolutionUploadResponse。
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
			// 发布名默认取 solution.yaml 的 id（而非目录名）：registry 下载后按
			// <root>/<name> 落盘，而 SolutionRegistry 要求目录名与 manifest id 一致，
			// 用目录名会导致改名/包一层目录后 /open-solution 加载失败。目录名仅作兜底。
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

// preCompileCheck 是 custom 方案发布前的预编译测试：对 deploy compose 里每个带 build 的
// service，按它声明的 build.context + Dockerfile 跑一次 `docker build`——与 blade-os 部署时
// 的构建方式**完全一致**（部署也是 docker build 同一 context/Dockerfile），从而在发布阶段
// 就 fail-fast 暴露 Dockerfile 里会失败的编译，而不是等真部署才发现。只对 type: custom 生效。
//
// 关键：这里必须用 Dockerfile 构建，绝不能退化成宿主机跑 `npm run build`——那与 Dockerfile
// 的 node 版本 / 包管理器 / 构建步骤可能不一致，给出误导性的通过/失败结论。docker 不可用时
// 直接跳过（部署侧仍会按 Dockerfile 构建），而不是换一套构建。
func preCompileCheck(dir string) error {
	metaRaw, err := os.ReadFile(filepath.Join(dir, "solution.yaml"))
	if err != nil {
		return nil // solution.yaml 缺失交给后续校验
	}
	var meta struct {
		Type string `yaml:"type"`
	}
	_ = yaml.Unmarshal(metaRaw, &meta)
	if strings.TrimSpace(meta.Type) != "custom" {
		return nil // 只测 custom
	}
	composeRaw, err := os.ReadFile(filepath.Join(dir, "deploy", "docker-compose.yaml"))
	if err != nil {
		return nil // 没 compose，交给静态校验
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
			continue // 用 image: 的 service 无需构建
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
		// context 相对 compose 文件(deploy/)，dockerfile 相对 context —— 与 blade-os 一致。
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

// buildSpec 从 compose 的 build 字段取 (context, dockerfile)。支持 "ctx" 简写或
// {context, dockerfile}；dockerfile 缺省 "Dockerfile"（相对 context，同 docker 惯例）。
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

// dockerAvailable 判断本机 docker 是否可用（有 CLI 且 daemon 起着）。
func dockerAvailable() bool {
	if _, err := exec.LookPath("docker"); err != nil {
		return false
	}
	return exec.Command("docker", "info").Run() == nil
}

// runDockerBuild 按 Dockerfile 构建镜像，与 blade-os 部署一致：docker build --pull --rm -f <dockerfile> <context>。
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
		// 跳过软链接（文件或目录）：os.ReadFile 会跟随符号链接，恶意工作区里
		// logo.svg -> /etc/passwd 之类会把链接目标字节打进包，泄露方案目录外的内容。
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
