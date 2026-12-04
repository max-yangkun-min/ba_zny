package tools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
)

func backgroundID() string {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(data[:])
}

func writeBackgroundFile(root *os.Root, name string, content []byte, mode os.FileMode) error {
	file, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = file.Write(content)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	return closeErr
}

func (d *Dispatcher) bgBash(ctx context.Context, args map[string]any) loop.ToolResult {

	command, cwd, env, err := d.bashInput(args)
	if err != nil {
		return environmentError(err)
	}
	if d.spec.BgHostRoot == "" || d.spec.BgContainerRoot == "" {
		return toolError("后台任务存储暂不可用")
	}
	if err := os.MkdirAll(d.spec.BgHostRoot, 0700); err != nil {
		return toolError("后台任务存储暂不可用")
	}
	unlock, err := runner.BackgroundBudgetLock(d.spec.BgHostRoot)
	if err != nil {
		return toolError("后台任务存储暂不可用")
	}
	defer unlock()
	if message := runner.CheckBackgroundAdmission(d.spec.BgHostRoot, ""); message != "" {
		payload, _ := json.Marshal(map[string]string{"error": message})
		return loop.ToolResult{Output: string(payload), IsError: true}
	}
	description := textArg(args, "description")
	root, err := os.OpenRoot(d.spec.BgHostRoot)
	if err != nil {
		return toolError("后台任务存储暂不可用")
	}
	defer root.Close()
	taskID := "bg-" + backgroundID()[:8]
	if err := root.Mkdir(taskID, 0700); err != nil {
		return toolError("无法创建后台任务")
	}
	taskRoot, err := root.OpenRoot(taskID)
	if err != nil {
		_ = os.RemoveAll(filepath.Join(d.spec.BgHostRoot, taskID))
		return toolError("无法创建后台任务")
	}
	defer taskRoot.Close()
	if err := taskRoot.Mkdir("artifacts", 0700); err != nil {
		return toolError("无法创建后台任务")
	}
	created := false
	defer func() {
		if !created {
			runner.UnregisterBackgroundTask(d.workspace, d.spec.SessionID, taskID)
			_ = os.RemoveAll(filepath.Join(d.spec.BgHostRoot, taskID))
		}
	}()
	nonce := backgroundID()
	meta := map[string]any{"id": taskID, "command": command, "description": description,
		"cwd": cwd, "run_nonce": nonce, "owner": nil,
		"log_path":   filepath.ToSlash(filepath.Join(d.spec.BgContainerRoot, taskID, "combined.log")),
		"created_at": float64(time.Now().UnixNano()) / 1e9}
	resources := map[string]string{
		"context_snapshot_id": strings.TrimSuffix(path.Base(env["BLADE_APP_CONTEXT_FILE"]), ".json"),
	}
	for _, bin := range strings.Split(env["PATH"], ":") {
		parent := path.Dir(bin)
		if path.Base(bin) == "bin" && path.Base(path.Dir(parent)) == "generations" && path.Base(path.Dir(path.Dir(parent))) == "app-cli" {
			resources["cli_generation"] = path.Base(parent)
			break
		}
	}
	meta["app_resources"] = resources
	encoded, _ := json.Marshal(meta)
	if err := writeBackgroundFile(taskRoot, "meta.json", encoded, 0600); err != nil {
		return toolError("无法保存后台任务")
	}
	if err := writeBackgroundFile(taskRoot, "cmd.sh", []byte(command), 0700); err != nil {
		return toolError("无法保存后台任务")
	}
	monitor := backgroundBudgetScript(d.spec.BgContainerRoot, taskID, nonce)
	if err := writeBackgroundFile(taskRoot, "budget.sh", []byte(monitor), 0700); err != nil {
		return toolError("无法保存后台任务")
	}
	task := runner.BackgroundTask{SessionID: d.spec.SessionID, UserID: d.spec.UserID, TaskID: taskID,
		RunNonce: nonce, HostRoot: d.spec.BgHostRoot, ContainerRoot: d.spec.BgContainerRoot,
		Command: command, Description: description, CWD: cwd, CreatedAt: meta["created_at"].(float64),
		Replay: d.spec.StartReason == "replay"}
	if d.spec.SandboxServiceSpec != nil {
		binding, err := execution.CodeModeBinding(ctx, d.execution)
		if err != nil {
			return environmentError(err)
		}
		instance := binding.Runtime.Open
		task.SandboxID, task.NodeID, task.Generation = instance.ContainerId, instance.NodeId, instance.Generation
	}
	if err := runner.RegisterBackgroundTask(d.workspace, task); err != nil {
		return toolError("无法登记后台任务")
	}
	monitorPath := shellQuote(filepath.ToSlash(filepath.Join(d.spec.BgContainerRoot, taskID, "budget.sh")))
	wrapperPath := d.spec.BgWrapperPath
	if wrapperPath == "" {
		wrapperPath = "/var/blade/_bg_wrapper.sh"
	}
	quotedWrapper := shellQuote(wrapperPath)
	launch := "command -v setsid >/dev/null 2>&1 && command -v bash >/dev/null 2>&1 || exit 127; " +
		"test -x " + quotedWrapper + " || exit 126; " +
		"test -r " + monitorPath + " || exit 125; " +
		"setsid " + quotedWrapper + " " + shellQuote(taskID) + " " + shellQuote(nonce) + " " + shellQuote(cwd) + " </dev/null >/dev/null 2>&1 & " +
		"setsid bash " + monitorPath + " </dev/null >/dev/null 2>&1 &"
	env["BLADE_BG_ROOT"] = d.spec.BgContainerRoot
	result, err := d.execution.Execute(ctx, execution.Command{Text: launch, CWD: cwd, Env: env, Timeout: 10 * time.Second}, nil)
	if err != nil || result.ExitCode == nil {
		created = true
		return loop.ToolResult{Interrupted: true}
	}
	if *result.ExitCode != 0 {
		switch *result.ExitCode {
		case 125:
			return toolError("后台任务控制文件不可见：请检查 runner 与 BSS 的用户目录挂载是否一致")
		case 126:
			return toolError("后台任务包装脚本缺失或不可执行：请重新准备沙盒执行环境")
		case 127:
			return toolError("后台任务需要沙盒内的 setsid 和 bash，请检查沙盒镜像")
		}
		return toolError("启动后台命令失败")
	}
	created = true
	response := map[string]any{"task_id": taskID, "nonce": nonce, "status": "running", "description": description, "cwd": cwd}
	if cwd != d.cwd() {
		response["cwd_reset"] = d.cwd()
		response["cwd_reset_note"] = "工作目录已恢复为 " + d.cwd()
	}
	payload, _ := json.Marshal(response)
	return loop.ToolResult{Output: string(payload), Metadata: map[string]any{"task_id": taskID}}
}

func backgroundBudgetScript(containerRoot, taskID, nonce string) string {
	root := shellQuote(containerRoot)
	return fmt.Sprintf(`#!/bin/bash
root=%s
task=%s
nonce=%s
own="$root/$task"
scope="$root"
pattern='*/combined.log'
depth=2
idle_limit=300
idle=0
same_wrapper() {
  local current
  current=$(tr '\0' ' ' 2>/dev/null < "/proc/$pgid/cmdline") || return 1
  [[ "$current" == *"$task $nonce"* ]]
}
if [[ "${root##*/}" == bg_logs ]]; then
  scope="$(dirname "$(dirname "$root")")"
  pattern='*/bg_logs/*/combined.log'
  depth=4
fi
while [[ ! -f "$own/result.json" && ! -f "$own/result.synthesized.json" ]]; do
  sleep 1
  [[ -f "$own/stop_request.json" ]] && exit 0
  pgid=$(cat "$own/pgid" 2>/dev/null) || continue
  [[ "$pgid" =~ ^[0-9]+$ ]] || continue
  if same_wrapper; then
    idle=0
  elif [[ -d "/proc/$pgid" ]]; then
    continue
  elif (( idle ++ >= idle_limit )); then
    printf '{"run_nonce":"%%s","exit_code":null,"signal_forwarded":false,"ended_at":%%s,"synthesized":true,"synthesized_reason":"monitor_orphaned"}\n' "$nonce" "$(date +%%s)" > "$own/result.synthesized.json.tmp" &&
      mv "$own/result.synthesized.json.tmp" "$own/result.synthesized.json"
    exit 0
  else
    continue
  fi
  largest=''
  largest_size=-1
  while IFS= read -r -d '' log; do
    dir="${log%%/combined.log}"
    [[ -f "$dir/result.json" || -f "$dir/result.synthesized.json" ]] && continue
    size=$(stat -c %%s "$log" 2>/dev/null) || continue
    if (( size > largest_size )); then largest="$log"; largest_size=$size; fi
  done < <(find "$root" -mindepth 2 -maxdepth 2 -type f -name combined.log -print0 2>/dev/null)
  [[ "$largest" == "$own/combined.log" ]] || continue
  total=$(find "$scope" -mindepth "$depth" -maxdepth "$depth" -type f -path "$pattern" -printf '%%s\n' 2>/dev/null | awk '{sum += $1} END {printf "%%.0f", sum}')
  (( total >= 2147483648 )) || continue
  printf '{"reason":"log_budget","requested_at":%%s}\n' "$(date +%%s)" > "$own/stop_request.json.tmp" || continue
  mv "$own/stop_request.json.tmp" "$own/stop_request.json" || continue
  kill -TERM -- "-$pgid"
  for i in {1..15}; do
    [[ -f "$own/result.json" ]] && exit 0
    same_wrapper || break
    sleep 0.2
  done
  if same_wrapper; then kill -KILL -- "-$pgid"; fi
  for i in {1..100}; do
    [[ -f "$own/result.json" ]] && exit 0
    same_wrapper || break
    sleep 0.2
  done
  if ! same_wrapper && [[ ! -f "$own/result.json" ]]; then
    printf '{"run_nonce":"%%s","exit_code":null,"signal_forwarded":false,"ended_at":%%s,"synthesized":true,"synthesized_reason":"killed_before_result"}\n' "$nonce" "$(date +%%s)" > "$own/result.synthesized.json.tmp" &&
      mv "$own/result.synthesized.json.tmp" "$own/result.synthesized.json"
  fi
  exit 0
done
`, root, shellQuote(taskID), shellQuote(nonce))
}
