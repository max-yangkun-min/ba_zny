package sandbox

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Prepare holds the same cross-process user lifecycle lock used by Python's
// explicit browser startup. A canceled create is found by its stable
// name on retry; it never forces removal of another session's container.
func Prepare(ctx context.Context, spec Spec, user, session, workspace string, token func(string) (string, error), probe func(context.Context, Binding, string) error) (Binding, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	digest := sha256.Sum256([]byte(user))
	lockDir := filepath.Join(workspace, ".sandbox-port-locks")
	if err := os.MkdirAll(lockDir, 0700); err != nil {
		return Binding{}, err
	}
	lock, err := acquireUserLock(ctx, filepath.Join(lockDir, hex.EncodeToString(digest[:])+".lock"))
	if err != nil {
		return Binding{}, err
	}
	defer lock.Close()
	d, err := newDocker()
	if err != nil {
		return Binding{}, err
	}
	defer d.client.CloseIdleConnections()
	mounts, err := d.mounts(ctx, spec)
	if err != nil {
		return Binding{}, err
	}
	c, err := d.inspect(ctx, spec.Name)
	if isMissing(err) {
		c, err = d.create(ctx, spec, user, session, mounts)
	}
	if err != nil {
		return Binding{}, err
	}
	if c.Config.Labels["blade.user_id"] != user || c.Config.Labels["blade.sandbox_type"] != "default" ||
		c.Config.Labels["blade.persistent"] != fmt.Sprint(spec.Persistent) || (!spec.Persistent && c.Config.Labels["blade.session_id"] != session) {
		return Binding{}, errors.New("沙盒身份与当前用户不一致")
	}
	if c.Config.Labels["blade.host_id"] != spec.HostID {
		if c.Config.Labels["blade.host_id"] == "" {
			return Binding{}, errors.New("旧运行环境缺少节点归属标识，无法安全复用；请联系管理员核验归属、保留数据后恢复，不要反复重试")
		}
		return Binding{}, errors.New("沙盒所属节点与当前服务不一致，请联系管理员核验运行环境归属")
	}
	legacySkills := false
	for _, desired := range mounts {
		found, present := false, false
		for _, actual := range c.Mounts {
			if actual.Destination == desired.Target {
				present = true
				source := actual.Source
				if desired.Volume {
					source = actual.Name
				}
				found = source == desired.Source && actual.RW != desired.Readonly
				break
			}
		}
		if !found {
			// Older persistent containers kept skills inside HOME. Only a missing
			// mount is deferrable; a different source or mode still needs review.
			if spec.Persistent && desired.Target == "/root/.agents/skills" && !present {
				legacySkills = true
				continue
			}
			return Binding{}, fmt.Errorf("沙盒共享目录不一致: %s，请先停止旧运行环境", desired.Target)
		}
	}
	extraTargets := make(map[string]bool)
	for _, desired := range mounts {
		if desired.Extra {
			extraTargets[desired.Target] = true
		}
	}
	for _, actual := range c.Mounts {
		if (actual.Destination == "/opt/apps" || strings.HasPrefix(actual.Destination, "/opt/apps/")) && !extraTargets[actual.Destination] {
			return Binding{}, errors.New("应用配置已更新，请先停止旧运行环境再重试")
		}
	}
	if legacySkills && !c.State.Running {
		// Finish every identity and mount check before migrating. Docker's
		// non-force removal refuses a container that started in the meantime;
		// without volume removal, the same HOME mount retains all user files.
		if err = d.json(ctx, "DELETE", "/containers/"+c.ID, nil, nil); err != nil {
			return Binding{}, err
		}
		c, err = d.create(ctx, spec, user, session, mounts)
		if err != nil {
			return Binding{}, err
		}
	}
	if err = d.updateResources(ctx, c.ID, spec); err != nil {
		return Binding{}, err
	}
	if c.State.Paused {
		err = d.json(ctx, "POST", "/containers/"+c.ID+"/unpause", nil, nil)
	} else if !c.State.Running {
		err = d.json(ctx, "POST", "/containers/"+c.ID+"/start", nil, nil)
	}
	if err != nil {
		return Binding{}, err
	}
	c, err = d.inspect(ctx, c.ID)
	if err != nil {
		return Binding{}, err
	}
	// The existing idle reaper reads this marker, not Go runner liveness.
	if err = d.exec(ctx, c.ID, "date +%s > /tmp/.blade_last_active", nil); err != nil {
		return Binding{}, err
	}
	ports := c.NetworkSettings.Ports["9225/tcp"]
	if len(ports) == 0 {
		return Binding{}, errors.New("运行环境缺少执行通道，请先停止旧运行环境")
	}
	host := spec.ProxyHost
	if host == "" {
		host = ports[0].HostIP
	}
	if host == "" {
		host = "127.0.0.1"
	}
	binding := Binding{net.JoinHostPort(host, ports[0].HostPort), c.ID}
	auth, err := token(c.ID)
	if err != nil {
		return Binding{}, err
	}
	if err = d.install(ctx, c, spec.Assets); err != nil {
		return Binding{}, err
	}
	if probe(ctx, binding, auth) == nil {
		return binding, nil
	}
	root := quote(spec.DaemonRoot)
	pid := quote(spec.DaemonRoot + "/blade-daemon.pid")
	log := quote(spec.DaemonRoot + "/blade-daemon.log")
	command := "set -e; mkdir -p " + root + " /root/.blade /root/.agents && cp /opt/blade/sandbox-meta/AGENTS.md /root/.blade/SANDBOX_DESC.md && " +
		"(git config --global --includes --get user.name >/dev/null 2>&1 || git config --global user.name " + quote(spec.GitName) + ") && " +
		"(git config --global --includes --get user.email >/dev/null 2>&1 || git config --global user.email " + quote(spec.GitEmail) + ") && " +
		"if [ -s " + pid + " ]; then old_pid=$(cat " + pid + "); if kill -0 \"$old_pid\" 2>/dev/null && tr '\\0' ' ' < /proc/\"$old_pid\"/cmdline 2>/dev/null | grep -F '/usr/local/bin/blade daemon ' >/dev/null; then exit 75; fi; fi; " +
		// The daemon_root lives on a bind mount; clearing a stale pid there must
		// never abort preparation on its own.
		"rm -f " + pid + " || true; (nohup /usr/local/bin/blade daemon --tcp 0.0.0.0:9225 --workspace /root --home /root >" + log + " 2>&1 </dev/null & echo $! > " + pid + ")"
	if err = d.exec(ctx, c.ID, command, []string{"BLADE_SANDBOX_DAEMON_TOKEN=" + auth}); err != nil {
		return Binding{}, err
	}
	for {
		if err = probe(ctx, binding, auth); err == nil {
			return binding, nil
		}
		select {
		case <-ctx.Done():
			return Binding{}, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}
