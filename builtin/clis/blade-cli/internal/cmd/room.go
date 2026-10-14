package cmd

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

func newRoomCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "room",
		Short: "协同文件传输",
		Long: "协同空间通道。房间由当前会话的成员绑定推导，不需要指定房间。\n\n" +
			"消息和共享大屏使用 lazy_tool_inspect / lazy_tool_run 的 room 能力。",
	}
	c.AddCommand(newRoomFilesCmd())
	return c
}

type roomFile struct {
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	UpdatedAt string `json:"updated_at"`
}

type roomUploadResp struct {
	File roomFile `json:"file"`
}

const roomFileTimeout = 10 * time.Minute

func newRoomFilesCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "files",
		Short: "协同文件：取用、写回",
	}
	c.AddCommand(newRoomFilesGetCmd())
	c.AddCommand(newRoomFilesPutCmd())
	return c
}

func newRoomFilesGetCmd() *cobra.Command {
	var out string
	c := &cobra.Command{
		Use:     "get <协同文件名>",
		Short:   "把一个协同文件取到当前工作区",
		Example: "blade room files get 报销单.xlsx -o ./报销单.xlsx",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			target := out
			if target == "" {
				// 默认落在当前目录、同名。协同文件名是平面的（服务端已规范化），
				// 不会带路径分隔符，所以这里不会写到工作区外面去。
				target = filepath.Base(args[0])
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			file, err := os.Create(target)
			if err != nil {
				return err
			}
			defer file.Close()
			path := "/api/room-agent/files/" + url.PathEscape(args[0])
			if err := cli.GetToWriterSlow(path, map[string]string{"session_id": sessionID}, file, roomFileTimeout); err != nil {
				return err
			}
			fmt.Fprintf(os.Stdout, "已取到 %s\n", target)
			return nil
		},
	}
	c.Flags().StringVarP(&out, "output", "o", "", "写到哪个本地路径（默认当前目录同名）")
	return c
}

func newRoomFilesPutCmd() *cobra.Command {
	var name, message string
	c := &cobra.Command{
		Use:   "put <本地文件>",
		Short: "把一个产出发到协同文件",
		Long: "把一个产出发到协同文件。协同空间里会同时出现一条带这个附件的消息——只存不发的话\n" +
			"没人知道你做完了。",
		Example: `blade room files put ./a.txt --message "写好了"`,
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			data, err := os.ReadFile(args[0])
			if err != nil {
				return err
			}
			target := strings.TrimSpace(name)
			if target == "" {
				target = filepath.Base(args[0])
			}
			query := map[string]string{"session_id": sessionID}
			if strings.TrimSpace(message) != "" {
				query["text"] = message
			}
			var resp roomUploadResp
			if err := cli.PostMultipart(
				"/api/room-agent/files", query, "file", target, data, &resp, roomFileTimeout,
			); err != nil {
				return err
			}
			fmt.Fprintf(os.Stdout, "已发到协同文件：%s\n", resp.File.Name)
			return nil
		},
	}
	c.Flags().StringVar(&name, "name", "", "发到协同空间里用的文件名（默认取本地文件名）")
	c.Flags().StringVar(&message, "message", "", "随文件一起说的话")
	return c
}
