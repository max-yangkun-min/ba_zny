package cmd

import (
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const topicFileLimit int64 = 100 << 20
const topicFileTimeout = 10 * time.Minute

type topicAsset struct {
	Path            string `json:"path"`
	IsDir           bool   `json:"is_dir"`
	Size            int64  `json:"size"`
	SubmittedBy     string `json:"submitted_by"`
	SubmittedByName string `json:"submitted_by_name"`
	UpdatedAt       string `json:"updated_at"`
	Message         string `json:"message"`
}
type topicAssetsResponse struct {
	GroupID string       `json:"group_id"`
	Items   []topicAsset `json:"items"`
}

func newTopicCmd() *cobra.Command {
	topic := &cobra.Command{Use: "topic", Short: "主题共享资产"}
	files := &cobra.Command{Use: "files", Short: "主题资产：列出、拉取、提交", Long: "主题由当前会话确定。资产是共享副本，提交不会移动本地文件，拉取不会自动同步。"}
	files.AddCommand(newTopicFilesLsCmd(), newTopicFilesGetCmd(), newTopicFilesPutCmd())
	topic.AddCommand(files)
	return topic
}
func newTopicFilesLsCmd() *cobra.Command {
	return &cobra.Command{Use: "ls", Short: "列出主题资产与提交说明", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		session, err := currentSessionID()
		if err != nil {
			return err
		}
		cli, err := newClient()
		if err != nil {
			return err
		}
		var response topicAssetsResponse
		if err = cli.Get("/api/topic-agent/files", map[string]string{"session_id": session}, &response); err != nil {
			return err
		}
		return format.Render(os.Stdout, currentFormatOptions(), response, func(data any) string {
			result := data.(topicAssetsResponse)
			if len(result.Items) == 0 {
				return "（主题还没有资产）\n"
			}
			var out strings.Builder
			for _, file := range result.Items {
				if file.IsDir {
					fmt.Fprintf(&out, "%s/\n", file.Path)
					continue
				}
				name := file.SubmittedByName
				if name == "" {
					name = file.SubmittedBy
				}
				fmt.Fprintf(&out, "%s\t%d 字节\t%s\t%s", file.Path, file.Size, name, file.UpdatedAt)
				if file.Message != "" {
					fmt.Fprintf(&out, "\t%s", file.Message)
				}
				out.WriteByte('\n')
			}
			return out.String()
		})
	}}
}
func newTopicFilesGetCmd() *cobra.Command {
	return &cobra.Command{Use: "get <资产路径> [本地路径]", Short: "拉取资产，默认写到当前目录同名文件", Args: cobra.RangeArgs(1, 2), RunE: func(cmd *cobra.Command, args []string) error {
		session, err := currentSessionID()
		if err != nil {
			return err
		}
		cli, err := newClient()
		if err != nil {
			return err
		}
		target := path.Base(args[0])
		if len(args) == 2 {
			target = args[1]
		}
		if target == "" || target == "." || target == "/" {
			return client.NewInputError("请指定文件路径")
		}
		if err = os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		// Failed downloads never truncate a local draft, even on auth failures or
		// interrupted transfers. Rename the complete copy in the destination dir.
		file, err := os.CreateTemp(filepath.Dir(target), ".blade-topic-*")
		if err != nil {
			return err
		}
		defer func() { file.Close(); os.Remove(file.Name()) }()
		if err = cli.GetToWriterSlow("/api/topic-agent/files/content", map[string]string{"session_id": session, "path": args[0]}, file, topicFileTimeout); err != nil {
			return err
		}
		if err = file.Sync(); err != nil {
			return err
		}
		if err = file.Close(); err != nil {
			return err
		}
		if err = os.Rename(file.Name(), target); err != nil {
			return err
		}
		fmt.Fprintf(os.Stdout, "已取到 %s\n", target)
		return nil
	}}
}
func newTopicFilesPutCmd() *cobra.Command {
	var directory, message string
	command := &cobra.Command{Use: "put <本地路径>", Short: "把本地文件复制到主题资产", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		session, err := currentSessionID()
		if err != nil {
			return err
		}
		cli, err := newClient()
		if err != nil {
			return err
		}
		file, err := os.Open(args[0])
		if err != nil {
			return err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return client.NewInputError("请选择普通文件")
		}
		if info.Size() > topicFileLimit {
			return client.NewInputError("单个文件不能超过 100MB")
		}
		target := filepath.Base(args[0])
		if directory != "" {
			target = strings.TrimSuffix(directory, "/") + "/" + target
		}
		var response struct {
			File topicAsset `json:"file"`
		}
		// Send a bounded stream; server validates the full target and current role.
		err = cli.PostMultipartReader("/api/topic-agent/files", map[string]string{"session_id": session, "path": target}, map[string]string{"message": message}, "file", info.Name(), io.LimitReader(file, topicFileLimit+1), &response, topicFileTimeout)
		if err != nil {
			return err
		}
		fmt.Fprintf(os.Stdout, "已提交到主题资产：%s\n", response.File.Path)
		return nil
	}}
	command.Flags().StringVar(&directory, "to", "", "目标资产文件夹（默认根目录）")
	command.Flags().StringVarP(&message, "message", "m", "", "提交说明")
	return command
}
