package cmd

import (
	"bufio"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const envSessionID = "BLADE_SESSION_ID"

const manifestFile = "blade-app.yaml"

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

type deployLogsResp struct {
	SessionID string   `json:"session_id"`
	Name      string   `json:"name"`
	Status    string   `json:"status"`
	Tail      int      `json:"tail"`
	Lines     []string `json:"lines"`
}

type undeployResp struct {
	OK           bool   `json:"ok"`
	OSAppID      string `json:"os_app_id,omitempty"`
	OSRegistered bool   `json:"os_registered"`
}

func newDeployCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "deploy",
		Short: "（已废弃）发布当前会话的应用",
		Long: `blade deploy 已废弃，请改用软件工厂的 deploy 技能：
生成 Dockerfile/docker-compose.yaml/meta.yaml 后提交 Blade OS 托管，
这样 Blade OS 的服务管理/应用管理才能感知到该应用。

已用 blade deploy 发布的旧应用仍可用 blade undeploy 下线、
blade deploy status / blade deploy logs 查看状态与日志。`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return client.NewInputError(
				"blade deploy 已废弃：应用上线请改用软件工厂的 deploy 技能" +
					"（生成 Dockerfile/docker-compose.yaml 后提交 Blade OS 托管）。" +
					"已发布的旧应用可继续用 blade undeploy 下线。",
			)
		},
	}
	c.AddCommand(newDeployStatusCmd())
	c.AddCommand(newDeployLogsCmd())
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
			query := map[string]string{}
			if name := readManifestAppName(); name != "" {
				query["app_name"] = name
			}
			var resp publishedAppResp
			if err := cli.Get("/api/published-apps/"+pathEscape(sessionID), query, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderDeployStatus)
		},
	}
}

func newDeployLogsCmd() *cobra.Command {
	var tail int
	c := &cobra.Command{
		Use:   "logs",
		Short: "查看已发布应用的运行日志",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if tail < 0 {
				return client.NewInputError("--tail 不能为负数")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp deployLogsResp
			query := map[string]string{"tail": strconv.Itoa(tail)}
			if name := readManifestAppName(); name != "" {
				query["app_name"] = name
			}
			if err := cli.Get("/api/published-apps/"+pathEscape(sessionID)+"/logs", query, &resp); err != nil {
				return err
			}
			if resp.Lines == nil {
				resp.Lines = []string{}
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderDeployLogs)
		},
	}
	c.Flags().IntVar(&tail, "tail", 100, "返回最近 N 行日志")
	return c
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
			path := "/api/published-apps/" + pathEscape(sessionID)
			if name := readManifestAppName(); name != "" {
				path += "?app_name=" + url.QueryEscape(name)
			}
			var resp undeployResp
			if err := cli.Delete(path, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderUndeployResult)
		},
	}
}

func currentSessionID() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv(envSessionID))
	if sessionID == "" {
		return "", client.NewInputError("%s 未设置；请在 Blade Agent 会话沙盒内运行 blade", envSessionID)
	}
	return sessionID, nil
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

func renderDeployLogs(data any) string {
	resp, ok := data.(deployLogsResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "应用名称：%s\n", resp.Name)
	fmt.Fprintf(&b, "运行状态：%s\n", resp.Status)
	fmt.Fprintf(&b, "日志：最近 %d 行\n", resp.Tail)
	for _, line := range resp.Lines {
		b.WriteString(line)
		b.WriteString("\n")
	}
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

func readManifestAppName() string {
	root, err := findManifestRoot()
	if err != nil {
		return ""
	}
	f, err := os.Open(filepath.Join(root, manifestFile))
	if err != nil {
		return ""
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "name:") {
			value := strings.TrimSpace(strings.TrimPrefix(line, "name:"))
			return strings.Trim(value, "\"'")
		}
	}
	return ""
}

func findManifestRoot() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("读取当前工作目录失败: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		resolved = cwd
	}
	cap := filepath.Clean("/root")
	current := resolved
	for {
		candidate := filepath.Join(current, manifestFile)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return current, nil
		}
		if current == cap || current == "/" {
			break
		}
		parent := filepath.Dir(current)
		if parent == current {
			break
		}
		current = parent
	}
	return "", client.NewInputError(
		"当前目录及父目录中未找到 %s（已搜索到 /root）。\n\n"+
			"请在应用目录下创建 %s，示例：\n"+
			"  name: 我的应用\n"+
			"  start: python app.py\n"+
			"  port: 8080",
		manifestFile, manifestFile,
	)
}
