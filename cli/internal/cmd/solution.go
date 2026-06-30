package cmd

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 打包 + 上传到 registry 可能耗时，超时放宽。
const (
	solutionValidateTimeout = 60 * time.Second
	solutionPublishTimeout  = 120 * time.Second
)

type solutionValidateRequest struct {
	Path string `json:"path,omitempty"`
}

type solutionValidateResp struct {
	OK       bool     `json:"ok"`
	Dir      string   `json:"dir"`
	Problems []string `json:"problems,omitempty"`
}

type solutionPublishRequest struct {
	Org       string `json:"org"`
	Name      string `json:"name,omitempty"`
	Path      string `json:"path,omitempty"`
	Overwrite bool   `json:"overwrite,omitempty"`
}

type solutionPublishResp struct {
	Success    bool   `json:"success"`
	RegistryID string `json:"registry_id"`
	OpenURL    string `json:"open_url,omitempty"`
}

func newSolutionCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "solution",
		Short: "解决方案：本地校验、发布到解决方案库",
	}
	c.AddCommand(newSolutionValidateCmd())
	c.AddCommand(newSolutionPublishCmd())
	return c
}

func newSolutionValidateCmd() *cobra.Command {
	c := &cobra.Command{
		Use:     "validate [path]",
		Short:   "发布前本地校验解决方案目录（不联网）",
		Example: `blade solution validate solutions/my-solution`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			req := solutionValidateRequest{}
			if len(args) == 1 {
				req.Path = strings.TrimSpace(args[0])
			}
			var resp solutionValidateResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/solution:validate",
				req,
				&resp,
				solutionValidateTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSolutionValidate)
		},
	}
	return c
}

func newSolutionPublishCmd() *cobra.Command {
	var org, name string
	var overwrite bool
	c := &cobra.Command{
		Use:     "publish --org <organization> [path]",
		Short:   "把当前会话工作区的解决方案发布到解决方案库",
		Example: `blade solution publish --org blade solutions/my-solution`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			org = strings.TrimSpace(org)
			if org == "" {
				return client.NewInputError("--org 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			req := solutionPublishRequest{
				Org:       org,
				Name:      strings.TrimSpace(name),
				Overwrite: overwrite,
			}
			if len(args) == 1 {
				req.Path = strings.TrimSpace(args[0])
			}
			var resp solutionPublishResp
			if err := cli.PostWithTimeout(
				"/api/sessions/"+pathEscape(sessionID)+"/solution-publish",
				req,
				&resp,
				solutionPublishTimeout,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderSolutionPublish)
		},
	}
	c.Flags().StringVar(&org, "org", "", "发布到的组织")
	c.Flags().StringVar(&name, "name", "", "解决方案名（缺省取 solution.yaml 的 id）")
	c.Flags().BoolVar(&overwrite, "overwrite", false, "覆盖同名解决方案（再次发布时需要）")
	return c
}

func renderSolutionValidate(data any) string {
	resp, ok := data.(solutionValidateResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if resp.OK {
		return fmt.Sprintf("校验通过：%s\n", resp.Dir)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "校验未通过（%s），请修正以下问题：\n", resp.Dir)
	for _, p := range resp.Problems {
		fmt.Fprintf(&b, "· %s\n", p)
	}
	return b.String()
}

func renderSolutionPublish(data any) string {
	resp, ok := data.(solutionPublishResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if !resp.Success {
		return "发布未完成\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "发布成功：%s\n", resp.RegistryID)
	if resp.OpenURL != "" {
		fmt.Fprintf(&b, "打开链接：%s\n", resp.OpenURL)
	}
	return b.String()
}
