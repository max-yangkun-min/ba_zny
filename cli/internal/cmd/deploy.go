package cmd

import (
	"bufio"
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

const deployTimeout = 3 * time.Minute

const envSessionID = "BLADE_SESSION_ID"

const manifestFile = "blade-app.yaml"

type publishRequest struct {
	SessionID string `json:"session_id"`
	AppDir    string `json:"app_dir,omitempty"`
}

type publishResp struct {
	SessionID    string `json:"session_id"`
	AppName      string `json:"app_name"`
	URL          string `json:"url"`
	HostPort     int    `json:"host_port"`
	Status       string `json:"status"`
	OSRegistered bool   `json:"os_registered"`
	IsRedeploy   bool   `json:"is_redeploy"`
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
		Short: "发布当前会话的应用",
		Long: `从当前目录向上查找 blade-app.yaml（类似 npm 查找 package.json），
找到后将该目录作为应用根目录发布为独立线上实例。

重新部署机制：
  同一会话内，对同名应用（blade-app.yaml 的 name 字段）执行 blade deploy 是「重新部署」，
  会保留原有的访问端口和持久化数据（volumes），仅更新应用代码。
  如果 name 不同，则视为全新应用，分配新端口独立运行。

用法：
  1. 在应用目录下创建 blade-app.yaml
  2. cd 到该目录（或其子目录）
  3. 执行 blade deploy
  4. 修改代码后再次执行 blade deploy 即可重新部署

blade-app.yaml 字段说明：

  name:     应用显示名（必填）。同时作为重新部署的身份标识
  start:    启动命令（必填）。在 blade-app.yaml 所在目录下执行，应用须监听 0.0.0.0:<port>
  port:     监听端口（必填）。应用在容器内监听的端口号
  icon:     图标 emoji（可选，默认 🧩）。展示在应用列表和桌面图标
  include:  文件白名单（可选，glob 列表）。只打包匹配的文件，不写则打包整个目录
  exclude:  文件黑名单（可选，glob 列表）。排除匹配的文件
  version:  清单版本（可选，默认 1）。控制 YAML 的解析版本
  volumes:  持久化目录（可选，相对路径列表）。重新部署后数据仍保留，适用于 SQLite 等场景

示例 - 纯 Python 应用：

  name: 报销审批助手
  start: python app.py
  port: 8080
  icon: "📋"

示例 - 带持久化数据的应用：

  name: 任务管理系统
  start: python app.py
  port: 8080
  icon: "📝"
  volumes:
    - data
    - uploads

示例 - 前后端分离（前端构建后交后端托管）：

  name: 住宿登记系统
  start: cd backend && python -m uvicorn app:app --host 0.0.0.0 --port 5001
  port: 5001
  icon: "🏨"
  include:
    - backend/**
    - frontend/dist/**
    - blade-app.yaml

若当前目录及父目录中没有 blade-app.yaml，命令会报错并提示如何创建。`,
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
			appDir, err := findManifestRoot()
			if err != nil {
				return err
			}
			req := publishRequest{SessionID: sessionID, AppDir: appDir}
			var resp publishResp
			if err := cli.PostWithTimeout("/api/published-apps", req, &resp, deployTimeout); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderDeployResult)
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

func renderDeployResult(data any) string {
	resp, ok := data.(publishResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	if resp.IsRedeploy {
		fmt.Fprintf(&b, "应用已重新部署：%s（端口和持久化数据已保留）\n", resp.AppName)
	} else {
		fmt.Fprintf(&b, "应用已发布：%s\n", resp.AppName)
	}
	fmt.Fprintf(&b, "访问地址：%s\n", resp.URL)
	fmt.Fprintf(&b, "运行状态：%s\n", resp.Status)
	if !resp.OSRegistered && resp.OSReason != "" {
		fmt.Fprintf(&b, "桌面图标：未注册（%s）\n", resp.OSReason)
	}
	fmt.Fprintln(&b, "可以使用 blade deploy logs 查看运行日志，blade deploy status 查看发布状态")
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
