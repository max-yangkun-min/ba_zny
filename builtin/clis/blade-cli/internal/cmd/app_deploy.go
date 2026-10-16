package cmd

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const deployBase = "/api/deploy-to-os"

const deployUpTimeout = 10 * time.Minute

func newAppDeployCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "deploy",
		Short: "软件工厂应用上线（转发到 Blade OS 服务托管）",
	}
	c.AddCommand(newAppDeployPickPortCmd())
	c.AddCommand(newAppDeploySandboxImageCmd())
	c.AddCommand(newAppDeploySearchIconsCmd())
	c.AddCommand(newAppDeployUpCmd())
	c.AddCommand(newAppDeployStatusCmd())
	c.AddCommand(newAppDeployVerifyCmd())
	c.AddCommand(newAppDeployLogsCmd())
	c.AddCommand(newAppDeployActionCmd("stop"))
	c.AddCommand(newAppDeployActionCmd("start"))
	c.AddCommand(newAppDeployActionCmd("retry"))
	c.AddCommand(newAppDeployDownCmd())
	c.AddCommand(newAppDeployChangeIconCmd())
	return c
}

func newAppDeployPickPortCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "pick-port",
		Short: "为当前会话分配一个可用的托管端口",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			if err := cli.Get(deployBase+"/allocate-port", nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

func newAppDeploySandboxImageCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "sandbox-image",
		Short: "查询当前部署环境使用的沙盒基础镜像",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var resp map[string]any
			if err := cli.Get(deployBase+"/sandbox-image", nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

func newAppDeploySearchIconsCmd() *cobra.Command {
	var category string
	c := &cobra.Command{
		Use:   "search-icons",
		Short: "搜索可用作应用图标的候选图片",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			query := map[string]string{}
			if category != "" {
				query["category"] = category
			}
			var resp map[string]any
			if err := cli.Get(deployBase+"/search-icons", query, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().StringVar(&category, "category", "", "按分类过滤候选图标")
	return c
}

type appDeployComposeParams struct {
	ContainerPort int `json:"container_port"`
	HostPort      int `json:"host_port"`
	// build_context 不能带 omitempty：空字符串是合法值（意思是"context 就是
	// deploy/ 目录自己"），--build-context "" 是显式给出的，不能被 omitempty
	// 悄悄丢掉、让服务端套用自己的默认值 ".."——那样传的和收到的语义完全相反
	// （Codex review 指出的真实问题）。--build-context 的 flag 默认值是 ".."
	// 而不是空串，所以这里为空只可能是调用方显式传了空字符串。
	BuildContext         string            `json:"build_context"`
	Dockerfile           string            `json:"dockerfile,omitempty"`
	Command              string            `json:"command,omitempty"`
	Environment          map[string]string `json:"environment,omitempty"`
	PersistContainerPath string            `json:"persist_container_path,omitempty"`
	HealthCheckPath      string            `json:"health_check_path,omitempty"`
}

type appDeployUpRequest struct {
	SessionID      string                  `json:"session_id"`
	AppDir         string                  `json:"app_dir,omitempty"`
	Title          string                  `json:"title,omitempty"`
	URLName        string                  `json:"url_name,omitempty"`
	IconName       string                  `json:"icon_name,omitempty"`
	IconBackground string                  `json:"icon_background,omitempty"`
	Compose        *appDeployComposeParams `json:"compose,omitempty"`
}

func parseEnvFlags(pairs []string) (map[string]string, error) {
	if len(pairs) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(pairs))
	for _, pair := range pairs {
		key, value, found := strings.Cut(pair, "=")
		if !found || key == "" {
			return nil, client.NewInputError("--env 格式不对，要 KEY=VALUE：%q", pair)
		}
		out[key] = value
	}
	return out, nil
}

func newAppDeployUpCmd() *cobra.Command {
	var (
		appDir               string
		title                string
		urlName              string
		iconName             string
		iconBackground       string
		wait                 bool
		waitTimeout          int
		containerPort        int
		hostPort             int
		buildContext         string
		dockerfile           string
		command              string
		envPairs             []string
		persistContainerPath string
		healthCheckPath      string
	)
	c := &cobra.Command{
		Use:   "up",
		Short: "把当前应用提交给 Blade OS 上线",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if waitTimeout < 0 {
				return client.NewInputError("--wait-timeout 不能为负数")
			}
			if !cmd.Flags().Changed("container-port") || !cmd.Flags().Changed("host-port") {
				return client.NewInputError("--container-port 和 --host-port 必须一起提供")
			}
			if cmd.Flags().Changed("dockerfile") && dockerfile == "" {
				return client.NewInputError("--dockerfile 不能是空字符串")
			}
			env, err := parseEnvFlags(envPairs)
			if err != nil {
				return err
			}
			compose := &appDeployComposeParams{
				ContainerPort:        containerPort,
				HostPort:             hostPort,
				BuildContext:         buildContext,
				Dockerfile:           dockerfile,
				Command:              command,
				Environment:          env,
				PersistContainerPath: persistContainerPath,
				HealthCheckPath:      healthCheckPath,
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			resolvedAppDir := appDir
			if resolvedAppDir == "" {
				cwd, err := os.Getwd()
				if err != nil {
					return fmt.Errorf("读取当前工作目录失败: %w", err)
				}
				resolvedAppDir = cwd
			}
			compileNativeModules(resolvedAppDir)

			cli, err := newClient()
			if err != nil {
				return err
			}
			body := appDeployUpRequest{
				SessionID:      sessionID,
				AppDir:         resolvedAppDir,
				Title:          title,
				URLName:        urlName,
				IconName:       iconName,
				IconBackground: iconBackground,
				Compose:        compose,
			}
			var upResp map[string]any
			if err := cli.PostWithTimeout(deployBase, body, &upResp, deployUpTimeout); err != nil {
				return err
			}
			if !wait {
				return format.Render(os.Stdout, currentFormatOptions(), upResp, renderRawJSON)
			}
			final, waitErr := waitUntilRunning(cli, sessionID, upResp, time.Duration(waitTimeout)*time.Second)
			if renderErr := format.Render(os.Stdout, currentFormatOptions(), final, renderRawJSON); renderErr != nil {
				return renderErr
			}
			return waitErr
		},
	}
	c.Flags().StringVar(&appDir, "app-dir", "", "应用代码目录（默认当前目录）")
	c.Flags().StringVar(&title, "title", "", "应用展示名称")
	c.Flags().StringVar(&urlName, "url-name", "", "访问地址中使用的短名")
	c.Flags().StringVar(&iconName, "icon-name", "", "应用图标名")
	c.Flags().StringVar(&iconBackground, "icon-background", "", "应用图标背景色")
	c.Flags().BoolVar(&wait, "wait", false, "提交后轮询等待上线结果")
	c.Flags().IntVar(&waitTimeout, "wait-timeout", 180, "等待上线结果的超时时间（秒）")
	c.Flags().IntVar(&containerPort, "container-port", 0, "容器内进程实际监听的端口（必填，需要和 --host-port 一起给）")
	c.Flags().IntVar(&hostPort, "host-port", 0, "要发布到宿主机的端口（必填，一般是 pick-port 探测到的空闲端口）")
	c.Flags().StringVar(&buildContext, "build-context", "..", "Dockerfile 的 build context（相对 deploy/ 目录）")
	c.Flags().StringVar(&dockerfile, "dockerfile", "deploy/Dockerfile", "Dockerfile 路径（相对 --build-context）")
	c.Flags().StringVar(&command, "command", "", "容器启动命令（不填就用 Dockerfile 里的默认值）")
	c.Flags().StringArrayVar(&envPairs, "env", nil, "容器环境变量，KEY=VALUE，可重复指定")
	c.Flags().StringVar(&persistContainerPath, "persist-path", "", "需要持久化的容器内路径（给了就挂一个具名卷）")
	c.Flags().StringVar(&healthCheckPath, "health-check-path", "/", "健康检查探测路径")
	return c
}

func waitUntilRunning(
	cli *client.Client,
	sessionID string,
	upResp map[string]any,
	timeout time.Duration,
) (map[string]any, error) {
	archivePath, hasArchivePath := upResp["archive_path"]
	deadline := time.Now().Add(timeout)
	for {
		var statusResp map[string]any
		if err := cli.Get(deployBase+"/"+pathEscape(sessionID), nil, &statusResp); err != nil {
			return nil, err
		}
		if hasArchivePath {
			if _, exists := statusResp["archive_path"]; !exists {
				statusResp["archive_path"] = archivePath
			}
		}
		status, _ := statusResp["status"].(string)
		switch status {
		case "running":
			return statusResp, nil
		case "error":
			return statusResp, fmt.Errorf("应用上线失败：状态为 error")
		}
		if time.Now().After(deadline) {
			return statusResp, nil
		}
		time.Sleep(3 * time.Second)
	}
}

func newAppDeployStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "查看当前会话的应用上线状态",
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
			if err := cli.Get(deployBase+"/"+pathEscape(sessionID), nil, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

func newAppDeployVerifyCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "verify",
		Short: "探测已上线应用的 verify_url 是否可访问",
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
			var statusResp map[string]any
			if err := cli.Get(deployBase+"/"+pathEscape(sessionID), nil, &statusResp); err != nil {
				return err
			}
			verifyURL, _ := statusResp["verify_url"].(string)
			var result map[string]any
			if verifyURL == "" {
				result = map[string]any{
					"reachable": false,
					"url":       "",
					"reason":    "verify_url 尚未就绪",
				}
			} else {
				result = probeURL(verifyURL)
			}
			return format.Render(os.Stdout, currentFormatOptions(), result, renderRawJSON)
		},
	}
}

func probeURL(rawURL string) map[string]any {
	httpClient := &http.Client{Timeout: 5 * time.Second}
	resp, err := httpClient.Get(rawURL)
	if err != nil {
		return map[string]any{
			"reachable": false,
			"url":       rawURL,
			"reason":    err.Error(),
		}
	}
	defer resp.Body.Close()
	return map[string]any{
		"reachable":   true,
		"url":         rawURL,
		"http_status": resp.StatusCode,
	}
}

func newAppDeployLogsCmd() *cobra.Command {
	var tail int
	c := &cobra.Command{
		Use:   "logs",
		Short: "查看已上线应用的运行日志",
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
			var resp map[string]any
			query := map[string]string{"tail": fmt.Sprintf("%d", tail)}
			if err := cli.Get(deployBase+"/"+pathEscape(sessionID)+"/logs", query, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().IntVar(&tail, "tail", 100, "返回最近 N 行日志")
	return c
}

var appDeployActionShort = map[string]string{
	"stop":  "停止已上线的应用",
	"start": "启动已停止的应用",
	"retry": "重试上一次失败的上线",
}

func newAppDeployActionCmd(action string) *cobra.Command {
	return &cobra.Command{
		Use:   action,
		Short: appDeployActionShort[action],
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
			path := deployBase + "/" + pathEscape(sessionID) + "/" + action
			if err := cli.Post(path, struct{}{}, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

func newAppDeployDownCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "down",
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
			var resp map[string]any
			if err := cli.Delete(deployBase+"/"+pathEscape(sessionID), &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
}

type appDeployChangeIconRequest struct {
	IconName       string `json:"icon_name"`
	IconBackground string `json:"icon_background"`
}

func newAppDeployChangeIconCmd() *cobra.Command {
	var iconName, iconBackground string
	c := &cobra.Command{
		Use:   "change-icon",
		Short: "修改已上线应用的图标",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if iconName == "" || iconBackground == "" {
				return client.NewInputError("change-icon 需要同时提供 --icon-name 和 --icon-background")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := appDeployChangeIconRequest{IconName: iconName, IconBackground: iconBackground}
			var resp map[string]any
			if err := cli.Patch(deployBase+"/"+pathEscape(sessionID)+"/icon", body, &resp); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), resp, renderRawJSON)
		},
	}
	c.Flags().StringVar(&iconName, "icon-name", "", "应用图标名（必填）")
	c.Flags().StringVar(&iconBackground, "icon-background", "", "应用图标背景色（必填）")
	return c
}

func compileNativeModules(appDir string) {
	bundledNodeGyp := findBundledNodeGyp()
	_ = filepath.WalkDir(appDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if d.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() != "binding.gyp" {
			return nil
		}
		if !strings.Contains(path, string(filepath.Separator)+"node_modules"+string(filepath.Separator)) {
			return nil
		}
		pkgDir := filepath.Dir(path)
		if hasCompiledNativeBinary(pkgDir, 3) {
			return nil
		}
		fmt.Fprintf(os.Stderr, "编译原生模块：%s\n", pkgDir)
		if err := runNodeGypRebuild(pkgDir, bundledNodeGyp); err != nil {
			fmt.Fprintf(os.Stderr, "警告：%s 原生模块编译失败，部署后可能因缺少编译产物而崩溃：%v\n", pkgDir, err)
		}
		return nil
	})
}

func findBundledNodeGyp() string {
	out, err := exec.Command("npm", "root", "-g").Output()
	if err != nil {
		return ""
	}
	candidate := filepath.Join(strings.TrimSpace(string(out)), "npm", "node_modules", "node-gyp", "bin", "node-gyp.js")
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		return candidate
	}
	return ""
}

func hasCompiledNativeBinary(dir string, maxDepth int) bool {
	found := false
	var walk func(current string, depth int)
	walk = func(current string, depth int) {
		if found || depth > maxDepth {
			return
		}
		entries, err := os.ReadDir(current)
		if err != nil {
			return
		}
		for _, entry := range entries {
			if found {
				return
			}
			if entry.IsDir() {
				walk(filepath.Join(current, entry.Name()), depth+1)
				continue
			}
			if strings.HasSuffix(entry.Name(), ".node") {
				found = true
				return
			}
		}
	}
	walk(dir, 0)
	return found
}

func runNodeGypRebuild(pkgDir, bundledNodeGyp string) error {
	var cmd *exec.Cmd
	if bundledNodeGyp != "" {
		cmd = exec.Command("node", bundledNodeGyp, "rebuild")
	} else {
		cmd = exec.Command("npx", "--yes", "node-gyp", "rebuild")
	}
	cmd.Dir = pkgDir
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func renderRawJSON(data any) string {
	raw, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return fmt.Sprintf("%v\n", data)
	}
	output := string(raw) + "\n"
	if response, ok := data.(map[string]any); ok {
		if externalURL, _ := response["external_url"].(string); externalURL != "" {
			output += "用户访问的是域名入口：HTTP 请求带真实域名 Host，WebSocket 握手的 Host 是网关目标地址，浏览器域名保留在 Origin。按服务校验的字段放行对应来源，前端不要写死回环地址。\n"
			output += "blade app deploy verify 不经过域名入口；verify 通过不代表用户浏览器能打开应用。\n"
		}
	}
	return output
}
