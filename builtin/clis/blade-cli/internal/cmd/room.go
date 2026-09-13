package cmd

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

// blade room —— 协同空间通道。
//
// 房间在哪由服务端从「会话 → 成员」的绑定推导，所以这里**不传 room id**，也就
// 不可能说错房间。
//
// 协同消息流是房间的唯一事实源，人和智能体读的是同一份。read 想拉就拉，say 想说
// 才调；不调 say 就是听完不说话，协同空间里不会出现任何东西。

type roomAuthor struct {
	MemberID    string `json:"member_id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
	Removed     bool   `json:"removed"`
}

type roomMention struct {
	Kind        string `json:"kind"`
	MemberID    string `json:"member_id"`
	DisplayName string `json:"display_name"`
	Removed     bool   `json:"removed"`
}

type roomMessage struct {
	ID           string        `json:"id"`
	Seq          int           `json:"seq"`
	Author       roomAuthor    `json:"author"`
	Text         string        `json:"text"`
	Mentions     []roomMention `json:"mentions"`
	InReplyToSeq *int          `json:"in_reply_to_seq,omitempty"`
	CreatedAt    string        `json:"created_at"`
}

type roomMessagesResp struct {
	RoomID    string        `json:"room_id"`
	MemberID  string        `json:"member_id"`
	Items     []roomMessage `json:"items"`
	LatestSeq int           `json:"latest_seq"`
}

func newRoomCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "room",
		Short: "协同：读消息、发言",
		Long: "协同空间通道。房间由当前会话的成员绑定推导，不需要指定房间。\n\n" +
			"协同空间里只看得到你说出来的话——你的工具调用和思考过程不会同步过去。",
	}
	c.AddCommand(newRoomReadCmd())
	c.AddCommand(newRoomSayCmd())
	c.AddCommand(newRoomShowCmd())
	c.AddCommand(newRoomFilesCmd())
	return c
}

// ---- read ----------------------------------------------------------------

func newRoomReadCmd() *cobra.Command {
	var after, limit int
	c := &cobra.Command{
		Use:     "read",
		Short:   "读协同消息",
		Example: "blade room read --after 12 --limit 30",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			q := map[string]string{
				"session_id": sessionID,
				"limit":      strconv.Itoa(limit),
			}
			if after >= 0 {
				q["after"] = strconv.Itoa(after)
			}
			var resp roomMessagesResp
			if err := cli.Get("/api/room-agent/messages", q, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRoomMessages)
		},
	}
	// -1 = 不带 after，让服务端给最近一页。拉到的可能比你上次看到的更新，这没关系：
	// seq 是稳定的，重复拿到同一条自己按 seq 去重即可。
	c.Flags().IntVar(&after, "after", -1, "只要这个 seq 之后的消息")
	c.Flags().IntVar(&limit, "limit", 50, "返回条数上限")
	return c
}

func renderRoomMessages(data any) string {
	resp, ok := data.(roomMessagesResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(resp.Items) == 0 {
		return fmt.Sprintf("（这个位置之后还没有新消息，最新 seq=%d）\n", resp.LatestSeq)
	}
	var b strings.Builder
	for _, m := range resp.Items {
		name := m.Author.DisplayName
		if m.Author.Kind == "agent" {
			name += "（智能体）"
		}
		// 成员 id 一起打出来：要 @ 谁得用 id，名字可能重、可能改。
		fmt.Fprintf(&b, "#%d %s [%s]：%s\n", m.Seq, name, m.Author.MemberID, m.Text)
	}
	fmt.Fprintf(&b, "\n最新 seq=%d\n", resp.LatestSeq)
	return b.String()
}

// ---- say -----------------------------------------------------------------

func newRoomSayCmd() *cobra.Command {
	var replyTo int
	var mentions []string
	c := &cobra.Command{
		Use:   "say <内容>",
		Short: "在协同空间里说一句",
		Long: "在协同空间里说一句。可以说多次，也可以先干活再说。\n\n" +
			"不调这个命令就是听完不说话——协同空间里不会出现任何东西，这是正常的选择。",
		Example: `blade room say "报销单我看了，差一张发票" --reply-to 42`,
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
			body := map[string]any{
				"session_id": sessionID,
				"text":       args[0],
			}
			if replyTo > 0 {
				body["in_reply_to_seq"] = replyTo
			}
			if len(mentions) > 0 {
				refs := make([]map[string]string, 0, len(mentions))
				for _, raw := range mentions {
					// 提及用成员标识，不是名字——重名、改名、退出协同空间都不影响归属。
					id := strings.TrimSpace(raw)
					if id == "" {
						continue
					}
					refs = append(refs, map[string]string{"kind": "user", "member_id": id})
				}
				body["mentions"] = refs
			}
			var out roomMessage
			if err := cli.Post("/api/room-agent/say", body, &out); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), out, func(data any) string {
				if m, ok := data.(roomMessage); ok {
					return fmt.Sprintf("已发送 #%d\n", m.Seq)
				}
				return fmt.Sprintf("%v\n", data)
			})
		},
	}
	c.Flags().IntVar(&replyTo, "reply-to", 0, "你读到哪个 seq 就回的（界面据此标注）")
	c.Flags().StringSliceVar(&mentions, "mention", nil, "要 @ 的成员 id（read 的输出里有）")
	return c
}

// ---- files ---------------------------------------------------------------
//
// 协同文件属于这个协同空间，不归任何人的工作区。用法是 get 拉进自己的工作区处理、put 把产出写
// 回去——房间的共享存储不会挂到沙盒里，所以不能直接用路径去读写它。

type roomFile struct {
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	UpdatedAt string `json:"updated_at"`
}

type roomFilesResp struct {
	RoomID string     `json:"room_id"`
	Items  []roomFile `json:"items"`
}

type roomUploadResp struct {
	File roomFile `json:"file"`
}

const roomFileTimeout = 10 * time.Minute

func newRoomFilesCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "files",
		Short: "协同文件：列出、取用、写回",
	}
	c.AddCommand(newRoomFilesLsCmd())
	c.AddCommand(newRoomFilesGetCmd())
	c.AddCommand(newRoomFilesPutCmd())
	return c
}

func newRoomFilesLsCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "ls",
		Short: "列出协同文件",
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
			var resp roomFilesResp
			if err := cli.Get("/api/room-agent/files", map[string]string{"session_id": sessionID}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(data any) string {
				r, ok := data.(roomFilesResp)
				if !ok {
					return fmt.Sprintf("%v\n", data)
				}
				if len(r.Items) == 0 {
					return "协同空间里还没有文件。\n"
				}
				var b strings.Builder
				for _, f := range r.Items {
					fmt.Fprintf(&b, "%-40s %8d B  %s\n", f.Name, f.Size, f.UpdatedAt)
				}
				return b.String()
			})
		},
	}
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

// ---- show ----------------------------------------------------------------

type roomStage struct {
	FileName       string `json:"file_name"`
	HolderMemberID string `json:"holder_member_id"`
	Since          string `json:"since"`
}

type roomStageResp struct {
	Stage *roomStage `json:"stage"`
}

func newRoomShowCmd() *cobra.Command {
	var clear bool
	c := &cobra.Command{
		Use:   "show [协同文件名]",
		Short: "把一个协同文件放上共享大屏（所有人都会看到）",
		Long: "把一个协同文件放上共享大屏。这会换掉当前正在演示的内容，并在消息流里\n" +
			"留下一条通知——抢得动，但大家看得见是谁抢的。\n\n" +
			"文件要先在协同空间里（blade room files put 发上去）。--clear 下屏。",
		Example: `blade room show 今日要闻.html`,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !clear && len(args) == 0 {
				return client.NewInputError("要放上大屏的协同文件名；下屏用 --clear")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			name := ""
			if !clear && len(args) == 1 {
				name = args[0]
			}
			var resp roomStageResp
			if err := cli.Post("/api/room-agent/stage", map[string]any{
				"session_id": sessionID,
				"file_name":  name,
			}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, func(data any) string {
				r, ok := data.(roomStageResp)
				if !ok || r.Stage == nil {
					return "大屏已清空\n"
				}
				return fmt.Sprintf("已上屏：%s\n", r.Stage.FileName)
			})
		},
	}
	c.Flags().BoolVar(&clear, "clear", false, "结束演示，清空大屏")
	return c
}
