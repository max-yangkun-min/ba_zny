package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const envSessionID = "BLADE_SESSION_ID"

type publishRequest struct {
	SessionID  string `json:"session_id"`
	WorkingDir string `json:"working_dir,omitempty"`
}

type publishResp struct {
	SessionID    string `json:"session_id"`
	AppName      string `json:"app_name"`
	URL          string `json:"url"`
	HostPort     int    `json:"host_port"`
	Status       string `json:"status"`
	OSRegistered bool   `json:"os_registered"`
	OSReason     string `json:"os_reason,omitempty"`
}

type publishedAppResp struct {
	SessionID    string  `json:"session_id"`
	Name         string  `json:"name"`
	URL          string  `json:"url"`
	HostPort     int     `json:"host_port"`
	AppPort      int     `json:"app_port"`
	Icon         string  `json:"icon"`
	OpenIn       string  `json:"open_in"`
	CreatedAt    float64 `json:"created_at"`
	Status       string  `json:"status"`
	OSAppID      string  `json:"os_app_id"`
	OSRegistered bool    `json:"os_registered"`
}

type undeployResp struct {
	OK           bool   `json:"ok"`
	OSAppID      string `json:"os_app_id,omitempty"`
	OSRegistered bool   `json:"os_registered"`
}

func newDeployCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "deploy",
		Short: "发布当前会话的应用",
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
			workingDir, err := currentWorkspaceRelativeDir()
			if err != nil {
				return err
			}
			var resp publishResp
			if err := cli.Post(
				"/api/published-apps",
				publishRequest{SessionID: sessionID, WorkingDir: workingDir},
				&resp,
			); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderDeployResult)
		},
	}
	c.AddCommand(newDeployStatusCmd())
	return c
}

func newDeployStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "查看当前会话应用发布状态",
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
			var resp publishedAppResp
			if err := cli.Get("/api/published-apps/"+pathEscape(sessionID), nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderDeployStatus)
		},
	}
}

func newUndeployCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "undeploy",
		Short: "下线当前会话的应用",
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
			var resp undeployResp
			if err := cli.Delete("/api/published-apps/"+pathEscape(sessionID), &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderUndeployResult)
		},
	}
}

func currentSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv(envSessionID))
	if sessionID == "" {
		return "", client.NewInputError("%s 未设置；请在 Blade Agent 会话沙盒内运行 blade deploy", envSessionID)
	}
	return sessionID, nil
}

func currentWorkspaceRelativeDir() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	workspaceRoot := findWorkspaceRoot(cwd)
	workspace, err := filepath.EvalSymlinks(workspaceRoot)
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	relative, err := filepath.Rel(workspace, resolvedCwd)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
		return "", nil
	}
	if relative == "." {
		return "", nil
	}
	return filepath.ToSlash(relative), nil
}

func renderDeployResult(data any) string {
	resp, ok := data.(publishResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "应用已发布：%s\n", resp.AppName)
	fmt.Fprintf(&b, "访问地址：%s\n", resp.URL)
	fmt.Fprintf(&b, "运行状态：%s\n", resp.Status)
	if !resp.OSRegistered && resp.OSReason != "" {
		fmt.Fprintf(&b, "桌面图标：未注册（%s）\n", resp.OSReason)
	}
	return b.String()
}

func renderDeployStatus(data any) string {
	resp, ok := data.(publishedAppResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "应用名称：%s\n", resp.Name)
	fmt.Fprintf(&b, "访问地址：%s\n", resp.URL)
	fmt.Fprintf(&b, "运行状态：%s\n", resp.Status)
	return b.String()
}

func renderUndeployResult(data any) string {
	resp, ok := data.(undeployResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if resp.OK {
		return "应用已下线\n"
	}
	return "应用下线请求已提交\n"
}
