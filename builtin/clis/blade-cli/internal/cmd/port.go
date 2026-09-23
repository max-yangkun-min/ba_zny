package cmd

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type portStatus struct {
	Port       int    `json:"port"`
	State      string `json:"state"`
	Listening  bool   `json:"listening"`
	Command    string `json:"command,omitempty"`
	PreviewURL string `json:"preview_url,omitempty"`
	AccessURL  string `json:"access_url,omitempty"`
	ViaGateway bool   `json:"via_gateway"`
}

type portInventory struct {
	Scope struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	} `json:"scope"`
	Ports []portStatus `json:"ports"`
}

type heldPort struct {
	Port    int    `json:"port"`
	Command string `json:"command,omitempty"`
}

type acquiredPort struct {
	Port       int        `json:"port"`
	AccessURL  string     `json:"access_url,omitempty"`
	ViaGateway bool       `json:"via_gateway"`
	LocalURL   string     `json:"local_url,omitempty"`
	HeldPorts  []heldPort `json:"held_ports,omitempty"`
	Message    string     `json:"message"`
}

type releasedPort struct {
	Port    int    `json:"port"`
	Message string `json:"message"`
}

func newPortCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "port",
		Short: "为当前应用查询、申请和归还稳定端口",
	}
	command.AddCommand(newPortListCmd())
	command.AddCommand(newPortAcquireCmd())
	command.AddCommand(newPortReleaseCmd())
	return command
}

func newPortListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "查看当前应用的端口状态",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var response portInventory
			if err := api.Get(sessionPortsPath(sessionID), nil, &response); err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				response,
				renderPortInventory,
			)
		},
	}
}

func newPortAcquireCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "acquire",
		Short: "为当前应用的一个新服务取一个端口",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var response acquiredPort
			if err := api.Post(
				sessionPortsPath(sessionID)+"/acquire",
				map[string]string{},
				&response,
			); err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				response,
				renderAcquiredPort,
			)
		},
	}
}

func newPortReleaseCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "release <port>",
		Short: "归还当前应用不再使用的端口",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			port, err := strconv.Atoi(strings.TrimSpace(args[0]))
			if err != nil || port <= 0 || port > 65535 {
				return client.NewInputError("port 必须是有效的端口号")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var response releasedPort
			if err := api.Delete(
				fmt.Sprintf("%s/%d", sessionPortsPath(sessionID), port),
				&response,
			); err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				response,
				renderReleasedPort,
			)
		},
	}
}

func sessionPortsPath(sessionID string) string {
	return "/api/sessions/" + url.PathEscape(sessionID) + "/ports"
}

func renderPortInventory(data any) string {
	response, ok := data.(portInventory)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var assigned, occupied, available []string
	viaGateway := false
	for _, item := range response.Ports {
		switch item.State {
		case "assigned":
			detail := "未启动"
			if item.Listening {
				detail = "运行中"
			}
			if item.Command != "" {
				detail = fmt.Sprintf("%s：%s", detail, item.Command)
			}
			if item.ViaGateway && item.AccessURL != "" {
				detail += fmt.Sprintf("；访问地址：%s", item.AccessURL)
				viaGateway = true
			}
			assigned = append(
				assigned,
				fmt.Sprintf("%d（%s）", item.Port, detail),
			)
		case "occupied", "unregistered_listener":
			occupied = append(occupied, fmt.Sprintf("%d", item.Port))
		default:
			available = append(available, fmt.Sprintf("%d", item.Port))
		}
	}
	var output strings.Builder
	if len(assigned) > 0 {
		fmt.Fprintf(&output, "当前应用：%s\n", strings.Join(assigned, "；"))
	} else {
		output.WriteString("当前应用：还没有端口\n")
	}
	fmt.Fprintf(&output, "可申请：%s\n", strings.Join(available, "、"))
	fmt.Fprintf(&output, "已占用：%s\n", strings.Join(occupied, "、"))
	output.WriteString(
		"重启已有服务直接用它原来的端口；要起新服务才执行 blade port acquire。\n",
	)
	if viaGateway {
		output.WriteString(portGatewayHint)
	}
	return output.String()
}

const portGatewayHint = "这是平台网关按域名转发的入口。开发服务器收到的是网关目标 Host（默认 127.0.0.1:<端口>），不是外部域名；如框架校验 WebSocket Origin，需允许浏览器的域名来源。Vite 的 server.allowedHosts 只校验 Host，不能代替 Origin 配置；HMR 和 WebSocket 客户端应连同源入口，不要直连开发端口。\n"

func renderAcquiredPort(data any) string {
	response, ok := data.(acquiredPort)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	output := fmt.Sprintf("已分配端口：%d\n", response.Port)
	if response.AccessURL != "" {
		output += fmt.Sprintf(
			"用户访问地址：%s\n"+
				"这是平台按当前环境算好的对外入口；交给用户和 blade ui --url 都用它，"+
				"不要自己拼 host:port。\n",
			response.AccessURL,
		)
	} else {
		output += "平台暂时算不出对外访问地址；按角色提示里没有访问地址时的说明处理。\n"
	}
	if response.LocalURL != "" {
		output += fmt.Sprintf(
			"沙盒内自测地址：%s\n"+
				"它只在沙盒内可达；你自己用浏览器或 curl 验证时用它，不要发给用户。\n",
			response.LocalURL,
		)
	}
	if response.ViaGateway {
		output += portGatewayHint
	}
	if len(response.HeldPorts) > 0 {
		var held []string
		for _, item := range response.HeldPorts {
			if item.Command == "" {
				held = append(held, fmt.Sprintf("%d", item.Port))
				continue
			}
			held = append(held, fmt.Sprintf("%d（%s）", item.Port, item.Command))
		}
		output += fmt.Sprintf(
			"这个应用已经持有：%s\n要重启其中某个服务，直接用它的端口，不用新端口。\n",
			strings.Join(held, "、"),
		)
	}
	return output
}

func renderReleasedPort(data any) string {
	response, ok := data.(releasedPort)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf(
		"已归还端口 %d，它现在可以被其他应用申请。\n",
		response.Port,
	)
}
