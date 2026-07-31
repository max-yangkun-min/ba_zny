package cmd

import (
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type portStatus struct {
	Port       int    `json:"port"`
	State      string `json:"state"`
	Listening  bool   `json:"listening"`
	Service    string `json:"service,omitempty"`
	EnvVar     string `json:"env_var,omitempty"`
	PreviewURL string `json:"preview_url,omitempty"`
}

type portInventory struct {
	Scope struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	} `json:"scope"`
	Ports []portStatus `json:"ports"`
}

type acquiredPort struct {
	Service   string `json:"service"`
	Port      int    `json:"port"`
	EnvVar    string `json:"env_var"`
	Reused    bool   `json:"reused"`
	AccessURL string `json:"access_url,omitempty"`
	Message   string `json:"message"`
}

func newPortCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "port",
		Short: "为当前应用查询和申请稳定端口",
	}
	command.AddCommand(newPortListCmd())
	command.AddCommand(newPortAcquireCmd())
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
		Use:   "acquire <service>",
		Short: "为当前应用的服务申请或复用稳定端口",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			service := strings.TrimSpace(args[0])
			if service == "" {
				return client.NewInputError("service 不能为空")
			}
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
				map[string]string{"service": service},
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

func sessionPortsPath(sessionID string) string {
	return "/api/sessions/" + url.PathEscape(sessionID) + "/ports"
}

func renderPortInventory(data any) string {
	response, ok := data.(portInventory)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var assigned, occupied, available []string
	for _, item := range response.Ports {
		switch item.State {
		case "assigned":
			status := "未监听"
			if item.Listening {
				status = "监听中"
			}
			assigned = append(
				assigned,
				fmt.Sprintf(
					"%s: %d（%s，%s=%d）",
					item.Service,
					item.Port,
					status,
					item.EnvVar,
					item.Port,
				),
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
		output.WriteString("当前应用：尚未申请端口\n")
	}
	fmt.Fprintf(&output, "可申请：%s\n", strings.Join(available, "、"))
	fmt.Fprintf(&output, "已占用：%s\n", strings.Join(occupied, "、"))
	output.WriteString("状态是快照；启动服务前仍须执行 blade port acquire <service>。\n")
	return output.String()
}

func renderAcquiredPort(data any) string {
	response, ok := data.(acquiredPort)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	action := "已申请"
	if response.Reused {
		action = "已复用"
	}
	output := fmt.Sprintf(
		"%s服务端口：%s -> %d\n启动时设置：%s=%d\n",
		action,
		response.Service,
		response.Port,
		response.EnvVar,
		response.Port,
	)
	if response.AccessURL != "" {
		output += fmt.Sprintf("访问地址：%s\n", response.AccessURL)
	}
	return output
}
