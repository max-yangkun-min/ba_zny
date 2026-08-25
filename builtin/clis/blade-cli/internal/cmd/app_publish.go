package cmd

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// publishBase 是 blade-agent server 上代理到 blade-os 应用市场接口的固定前缀。
// 跟 deploy 是两回事：这里管的是市场条目的上架/下架，不影响应用本身是否在运行。
const publishBase = "/api/market-publish"

// publishUploadTimeout 给截图上传单独放宽超时——上传加 registry 侧建条目可能较慢，
// 跟 deploy.sh 里 curl 不带超时限制的行为对齐（默认 client 是 30s）。
const publishUploadTimeout = 60 * time.Second

func newAppPublishCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "publish",
		Short: "把已上线的应用发布到应用市场",
	}
	c.AddCommand(newAppPublishCategoriesCmd())
	c.AddCommand(newAppPublishPublishCmd())
	c.AddCommand(newAppPublishStatusCmd())
	c.AddCommand(newAppPublishUnpublishCmd())
	c.AddCommand(newAppPublishScreenshotCmd())
	return c
}

func newAppPublishCategoriesCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "categories",
		Short: "查看应用市场可选分类",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			if err := cli.Get(publishBase+"/categories", nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

type appPublishRequest struct {
	SessionID   string   `json:"session_id"`
	Summary     string   `json:"summary"`
	Description string   `json:"description"`
	Category    string   `json:"category"`
	Tags        []string `json:"tags,omitempty"`
	Name        string   `json:"name,omitempty"`
}

func newAppPublishPublishCmd() *cobra.Command {
	var summary, description, category, tags, name string
	c := &cobra.Command{
		Use:   "publish",
		Short: "把当前会话的应用发布到应用市场",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if summary == "" || description == "" || category == "" {
				return client.NewInputError("publish 需要同时提供 --summary、--description 和 --category")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := appPublishRequest{
				SessionID:   sessionID,
				Summary:     summary,
				Description: description,
				Category:    category,
				Name:        name,
			}
			if strings.TrimSpace(tags) != "" {
				var parsed []string
				for _, t := range strings.Split(tags, ",") {
					t = strings.TrimSpace(t)
					if t != "" {
						parsed = append(parsed, t)
					}
				}
				body.Tags = parsed
			}
			var resp map[string]any
			if err := cli.Post(publishBase, body, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().StringVar(&summary, "summary", "", "应用市场卡片简介（必填）")
	c.Flags().StringVar(&description, "description", "", "应用详细介绍（必填）")
	c.Flags().StringVar(&category, "category", "", "应用市场分类（必填）")
	c.Flags().StringVar(&tags, "tags", "", "逗号分隔的标签列表")
	c.Flags().StringVar(&name, "name", "", "应用市场展示名称")
	return c
}

func newAppPublishStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "查看当前会话应用的市场发布状态",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			if err := cli.Get(publishBase+"/"+pathEscape(sessionID), nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

func newAppPublishUnpublishCmd() *cobra.Command {
	var reason string
	c := &cobra.Command{
		Use:   "unpublish",
		Short: "从应用市场下架当前会话的应用",
		Long: `从应用市场下架市场条目，不影响应用本身是否在运行——已经安装的用户不受影响，
跟 deploy 的 up/down 是两回事。`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			path := publishBase + "/" + pathEscape(sessionID)
			if reason != "" {
				path += "?" + url.Values{"reason": []string{reason}}.Encode()
			}
			if err := cli.Delete(path, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().StringVar(&reason, "reason", "", "下架原因")
	return c
}

// newAppPublishScreenshotCmd 上传的截图通常是沙盒里用 chrome 工具对着
// verify_url 现拍的 PNG，不是真人手动挑图；必须先 publish 成功（已有市场条目）
// 才能传，具体格式/数量限制由服务端校验，这里不重复做本地校验。
func newAppPublishScreenshotCmd() *cobra.Command {
	var file string
	c := &cobra.Command{
		Use:   "screenshot",
		Short: "给已发布的市场条目上传一张截图",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if file == "" {
				return client.NewInputError("screenshot 需要提供 --file")
			}
			data, err := os.ReadFile(file)
			if err != nil {
				return client.NewInputError("读取截图文件失败：%v", err)
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			path := publishBase + "/" + pathEscape(sessionID) + "/screenshots"
			if err := cli.PostMultipart(path, nil, "file", filepath.Base(file), data, &resp, publishUploadTimeout); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().StringVar(&file, "file", "", "本地截图文件路径（必填）")
	return c
}
