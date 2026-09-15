package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// 知识库（Blade Hub /api/kb）经 ba server 会话级代理：/api/sessions/{id}/hub/kb...
// 知识库能力统一由沙盒里的 blade CLI 提供；Agent loop 不再注册专用搜索工具。

const (
	kbUploadTimeout = 10 * time.Minute
	kbSearchTimeout = 65 * time.Second
	kbSearchMaxTopK = 80
)

type kbCollection struct {
	ID          int    `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Visibility  string `json:"visibility"`
	OwnerName   string `json:"owner_name"`
	Installed   bool   `json:"installed"`
	DocCount    int    `json:"doc_count"`
	ReadyCount  int    `json:"ready_count"`
}

type kbDocument struct {
	ID         int    `json:"id"`
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	Status     string `json:"status"`
	Error      string `json:"error"`
	ChunkCount int    `json:"chunk_count"`
}

type kbCreateRequest struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

type kbSearchRequest struct {
	Query string `json:"q"`
	TopK  int    `json:"top_k,omitempty"`
	KbIDs []int  `json:"kb_ids,omitempty"`
}

type kbHit struct {
	N          int            `json:"n"`
	KbID       *int           `json:"kb_id"`
	KbName     string         `json:"kb_name"`
	Title      string         `json:"title"`
	Score      float64        `json:"score"`
	Text       *string        `json:"text"`
	Meta       map[string]any `json:"meta"`
	PreviewURL string         `json:"preview_url"`
}

type kbSearchResp struct {
	TookMs int     `json:"took_ms"`
	Hits   []kbHit `json:"hits"`
}

func kbBase(sessionID string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/hub/kb"
}

func kbIDArg(raw string) (int, error) {
	id, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || id <= 0 {
		return 0, client.NewInputError("kb-id 必须是正整数，用 `blade kb list` 查")
	}
	return id, nil
}

func newKbCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "kb",
		Short: "知识库：建库、传文档、检索、上架、安装（Blade Hub 托管）",
		Long: `管理和检索用户在 Blade Hub 上的知识库。搜索结果带来源和原文地址，
可直接作为回答证据：

  blade kb list                         # 我的库 + 我安装的库（对话默认检索范围）
  blade kb list --scope market          # 市场里已上架的库
  blade kb create "季度报告库" --desc "..."
  blade kb add 3 ./report.pdf ./notes.md # 把沙盒里的文件传进库（索引在后台跑）
  blade kb docs 3                       # 看文档与索引状态
  blade kb search "Q2 毛利率为什么下降" --kb 3
  blade kb refresh 3                    # 来源是网盘的文档重新拉一遍
  blade kb rm 3 --doc 12                # 删一份文档；不带 --doc 删整库（需 --yes）
  blade kb publish 3                    # 申请上架到市场（管理员审核）
  blade kb install 5                    # 安装市场里的库，之后对话默认能搜到`,
	}
	c.AddCommand(newKbListCmd(), newKbCreateCmd(), newKbDocsCmd(), newKbAddCmd(), newKbRmCmd(),
		newKbRefreshCmd(), newKbSearchCmd(), newKbPublishCmd(), newKbInstallCmd())
	return c
}

func newKbListCmd() *cobra.Command {
	var scope string
	c := &cobra.Command{
		Use:   "list",
		Short: "列出知识库（默认：我的 + 已安装；--scope market 看市场）",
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
			var resp []kbCollection
			if err := cli.Get(kbBase(sessionID), map[string]string{"scope": scope}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderKbList)
		},
	}
	c.Flags().StringVar(&scope, "scope", "default", "default | mine | installed | market | all")
	return c
}

func newKbCreateCmd() *cobra.Command {
	var desc string
	c := &cobra.Command{
		Use:   "create <name>",
		Short: "新建一个私有知识库",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			name := strings.TrimSpace(args[0])
			if name == "" {
				return client.NewInputError("name 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp kbCollection
			if err := cli.Post(kbBase(sessionID), kbCreateRequest{Name: name, Description: strings.TrimSpace(desc)}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return fmt.Sprintf("已创建知识库 #%d「%s」\n下一步：blade kb add %d <文件...>\n", resp.ID, resp.Name, resp.ID)
			})
		},
	}
	c.Flags().StringVar(&desc, "desc", "", "描述")
	return c
}

func newKbDocsCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "docs <kb-id>",
		Short: "列出库里的文档及索引状态",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := kbIDArg(args[0])
			if err != nil {
				return err
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp []kbDocument
			if err := cli.Get(kbBase(sessionID)+"/"+strconv.Itoa(id)+"/documents", nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderKbDocs)
		},
	}
}

func newKbAddCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "add <kb-id> <file...>",
		Short: "把本地文件传进知识库（pdf/docx/pptx/xlsx/md/txt/html…），后台索引",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := kbIDArg(args[0])
			if err != nil {
				return err
			}
			files := make([]client.MultipartFile, 0, len(args)-1)
			for _, p := range args[1:] {
				info, err := os.Stat(p)
				if err != nil {
					return client.NewInputError("文件不存在: %s", p)
				}
				if info.IsDir() {
					return client.NewInputError("不支持传目录，请逐个指定文件: %s", p)
				}
				files = append(files, client.MultipartFile{Name: filepath.Base(p), Path: p})
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp []kbDocument
			if err := cli.PostMultipartFiles(kbBase(sessionID)+"/"+strconv.Itoa(id)+"/upload", nil, files, nil, &resp, kbUploadTimeout); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				var b strings.Builder
				fmt.Fprintf(&b, "已上传 %d 份文档到知识库 #%d，索引在后台进行：\n", len(resp), id)
				for _, d := range resp {
					fmt.Fprintf(&b, "  #%d %s\n", d.ID, d.Path)
				}
				fmt.Fprintf(&b, "查看进度：blade kb docs %d\n", id)
				return b.String()
			})
		},
	}
}

func newKbRmCmd() *cobra.Command {
	var docID int
	var yes bool
	c := &cobra.Command{
		Use:   "rm <kb-id> [--doc <doc-id>]",
		Short: "删一份文档（--doc），或删整个知识库（需 --yes）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := kbIDArg(args[0])
			if err != nil {
				return err
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			// 按 --doc 有没有显式给出选模式，而不是看值：`--doc 0` 是打错了，不能悄悄变成删整库。
			if cmd.Flags().Changed("doc") {
				if docID <= 0 {
					return client.NewInputError("--doc 必须是正整数（doc-id 见 blade kb docs）")
				}
				if err := cli.Delete(kbBase(sessionID)+"/"+strconv.Itoa(id)+"/documents/"+strconv.Itoa(docID), nil); err != nil {
					return err
				}
				return format.Render(os.Stdout, currentFormatOptions(), map[string]any{"kb_id": id, "doc_id": docID, "deleted": "document"}, func(any) string {
					return fmt.Sprintf("已删除知识库 #%d 的文档 #%d\n", id, docID)
				})
			}
			if !yes {
				return client.NewInputError("删除整个知识库会连同全部文档和索引一起删掉，且不可恢复；确认请加 --yes，只删一份文档请用 --doc")
			}
			if err := cli.Delete(kbBase(sessionID)+"/"+strconv.Itoa(id), nil); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), map[string]any{"kb_id": id, "deleted": "collection"}, func(any) string {
				return fmt.Sprintf("已删除知识库 #%d\n", id)
			})
		},
	}
	c.Flags().IntVar(&docID, "doc", 0, "只删这一份文档（doc-id 见 blade kb docs）")
	c.Flags().BoolVar(&yes, "yes", false, "确认删除整个知识库")
	return c
}

func newKbRefreshCmd() *cobra.Command {
	var docID int
	c := &cobra.Command{
		Use:   "refresh <kb-id> [--doc <doc-id>]",
		Short: "来源是网盘的文档重新从源文件拉取并索引（整库或单份）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := kbIDArg(args[0])
			if err != nil {
				return err
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			path := kbBase(sessionID) + "/" + strconv.Itoa(id) + "/refresh"
			if cmd.Flags().Changed("doc") {
				if docID <= 0 {
					return client.NewInputError("--doc 必须是正整数（doc-id 见 blade kb docs）")
				}
				path = kbBase(sessionID) + "/" + strconv.Itoa(id) + "/documents/" + strconv.Itoa(docID) + "/refresh"
			}
			var resp map[string]any
			if err := cli.Post(path, nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(any) string {
				return fmt.Sprintf("已触发刷新，查看进度：blade kb docs %d\n", id)
			})
		},
	}
	c.Flags().IntVar(&docID, "doc", 0, "只刷新这一份文档")
	return c
}

func newKbSearchCmd() *cobra.Command {
	var kbs string
	var topK int
	c := &cobra.Command{
		Use:   "search <query>",
		Short: "在知识库里检索（--kb 显式限定库）",
		Long: `检索知识库并输出来源、页码和原文地址。命中序号只用于定位当前命令的输出，
回答引用时使用文档名、页码和原文地址，避免多次搜索的序号重复。需要限定用户选择的库时，
必须显式传 --kb；省略时由 Hub 搜索当前用户可见的默认范围。--json 提供稳定结构化输出。`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			query := strings.TrimSpace(args[0])
			if query == "" {
				return client.NewInputError("query 不能为空")
			}
			var ids []int
			seen := map[int]bool{}
			for _, part := range strings.Split(kbs, ",") {
				part = strings.TrimSpace(part)
				if part == "" {
					continue
				}
				id, err := kbIDArg(part)
				if err != nil {
					return client.NewInputError("--kb 里的 %q 不是合法的 kb-id", part)
				}
				if !seen[id] {
					ids = append(ids, id)
					seen[id] = true
				}
			}
			if (cmd.Flags().Changed("top-k") && topK < 1) || topK > kbSearchMaxTopK {
				return client.NewInputError("--top-k 必须在 1 到 %d 之间；省略时使用服务端默认值", kbSearchMaxTopK)
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp kbSearchResp
			if err := cli.PostWithTimeout(kbBase(sessionID)+":search", kbSearchRequest{Query: query, TopK: topK, KbIDs: ids}, &resp, kbSearchTimeout); err != nil {
				return err
			}
			if resp.Hits == nil {
				return client.NewServerError("知识库返回了无法解析的结果：缺少 hits")
			}
			for _, hit := range resp.Hits {
				if hit.KbID == nil || *hit.KbID <= 0 || hit.Text == nil {
					return client.NewServerError("知识库返回了无法解析的命中")
				}
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderKbSearch)
		},
	}
	c.Flags().StringVar(&kbs, "kb", "", "只在这些库里搜，逗号分隔的 kb-id")
	c.Flags().IntVar(&topK, "top-k", 0, "返回条数（默认由服务端决定，8）")
	return c
}

func newKbPublishCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "publish <kb-id>",
		Short: "申请把自己的库上架到市场（管理员审核通过后所有人可安装）",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return kbSimplePost(args[0], "publish", "已提交上架申请，等待管理员审核")
		},
	}
}

func newKbInstallCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "install <kb-id>",
		Short: "安装市场里的库，使其进入 Hub 的默认可见检索范围",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return kbSimplePost(args[0], "install", "已安装，已进入 Hub 的默认可见检索范围")
		},
	}
}

func kbSimplePost(rawID, action, done string) error {
	id, err := kbIDArg(rawID)
	if err != nil {
		return err
	}
	sessionID, err := currentSessionID()
	if err != nil {
		return err
	}
	cli, err := newClient()
	if err != nil {
		return err
	}
	if err := cli.Post(kbBase(sessionID)+"/"+strconv.Itoa(id)+"/"+action, nil, nil); err != nil {
		return err
	}
	return format.Render(os.Stdout, currentFormatOptions(), map[string]any{"kb_id": id, "action": action, "ok": true}, func(any) string {
		return fmt.Sprintf("知识库 #%d：%s\n", id, done)
	})
}

var kbVisibilityLabel = map[string]string{"private": "私有", "pending": "审核中", "public": "已上架"}

func renderKbList(data any) string {
	items, ok := data.([]kbCollection)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(items) == 0 {
		return "没有知识库。新建：blade kb create <name>；看市场：blade kb list --scope market\n"
	}
	var b strings.Builder
	for _, k := range items {
		label := kbVisibilityLabel[k.Visibility]
		if label == "" {
			label = k.Visibility
		}
		extra := ""
		if k.Installed {
			extra = " [已安装]"
		}
		if k.OwnerName != "" {
			extra += " by " + k.OwnerName
		}
		fmt.Fprintf(&b, "#%d %s（%s，%d/%d 份已索引）%s\n", k.ID, k.Name, label, k.ReadyCount, k.DocCount, extra)
		if k.Description != "" {
			fmt.Fprintf(&b, "    %s\n", k.Description)
		}
	}
	return b.String()
}

func renderKbDocs(data any) string {
	items, ok := data.([]kbDocument)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(items) == 0 {
		return "库里还没有文档。上传：blade kb add <kb-id> <文件...>\n"
	}
	var b strings.Builder
	for _, d := range items {
		fmt.Fprintf(&b, "#%d %s  %s  %d 块", d.ID, d.Path, d.Status, d.ChunkCount)
		if d.Error != "" {
			fmt.Fprintf(&b, "  错误: %s", d.Error)
		}
		b.WriteString("\n")
	}
	return b.String()
}

func renderKbSearch(data any) string {
	resp, ok := data.(kbSearchResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Hits) == 0 {
		return "没有检索到相关内容；换个说法，或用 --kb 指定库\n"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%d 条命中（%d ms）：\n", len(resp.Hits), resp.TookMs)
	for i, h := range resp.Hits {
		where := ""
		if page, ok := h.Meta["page"]; ok && page != nil {
			where = fmt.Sprintf(" 第 %v 页", page)
		}
		if heading, ok := h.Meta["heading"].(string); ok && heading != "" {
			where += " · " + heading
		}
		fmt.Fprintf(&b, "命中 %d · 《%s》%s（%s）\n", i+1, h.Title, where, h.KbName)
		text := strings.TrimSpace(*h.Text)
		if len([]rune(text)) > 300 {
			text = string([]rune(text)[:300]) + "…"
		}
		fmt.Fprintf(&b, "    %s\n", strings.ReplaceAll(text, "\n", "\n    "))
		if h.PreviewURL != "" {
			fmt.Fprintf(&b, "    原文: %s\n", h.PreviewURL)
		}
	}
	return b.String()
}
