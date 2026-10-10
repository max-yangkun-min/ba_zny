package sandbox

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type docker struct {
	client *http.Client
	base   string
}
type dockerError struct {
	code    int
	message string
}

func (e *dockerError) Error() string { return fmt.Sprintf("Docker 返回 %d: %s", e.code, e.message) }
func newDocker() (*docker, error) {
	host := os.Getenv("DOCKER_HOST")
	if host == "" {
		host = "unix:///var/run/docker.sock"
	}
	transport := &http.Transport{MaxIdleConnsPerHost: 16}
	base := "http://docker"
	if strings.HasPrefix(host, "unix://") {
		socket := strings.TrimPrefix(host, "unix://")
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}
	} else if strings.HasPrefix(host, "tcp://") {
		base = "http://" + strings.TrimPrefix(host, "tcp://")
		if os.Getenv("DOCKER_TLS_VERIFY") != "" {
			certPath := os.Getenv("DOCKER_CERT_PATH")
			if certPath == "" {
				home, err := os.UserHomeDir()
				if err != nil {
					return nil, err
				}
				certPath = filepath.Join(home, ".docker")
			}
			pair, err := tls.LoadX509KeyPair(filepath.Join(certPath, "cert.pem"), filepath.Join(certPath, "key.pem"))
			if err != nil {
				return nil, err
			}
			ca, err := os.ReadFile(filepath.Join(certPath, "ca.pem"))
			if err != nil {
				return nil, err
			}
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(ca) {
				return nil, errors.New("Docker CA 证书无效")
			}
			transport.TLSClientConfig = &tls.Config{Certificates: []tls.Certificate{pair}, RootCAs: pool, MinVersion: tls.VersionTLS12}
			base = "https://" + strings.TrimPrefix(host, "tcp://")
		}
	} else {
		return nil, errors.New("当前 Docker 连接方式尚未支持 Go 沙盒准备")
	}
	return &docker{client: &http.Client{Transport: transport}, base: base}, nil
}
func (d *docker) request(ctx context.Context, method, path string, body io.Reader, contentType string, result any) error {
	req, err := http.NewRequestWithContext(ctx, method, d.base+path, body)
	if err != nil {
		return err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		var reply struct{ Message string }
		_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&reply)
		return &dockerError{resp.StatusCode, reply.Message}
	}
	if result != nil {
		return json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(result)
	}
	_, err = io.Copy(io.Discard, resp.Body)
	return err
}
func (d *docker) json(ctx context.Context, method, path string, body, result any) error {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(data)
	}
	return d.request(ctx, method, path, reader, "application/json", result)
}

type container struct {
	ID    string `json:"Id"`
	State struct {
		Running bool
		Paused  bool
	}
	Config struct {
		Labels map[string]string
		Image  string
	}
	Mounts []struct {
		Source, Destination, Type, Name string
		RW                              bool
	}
	NetworkSettings struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string
		}
	}
}

func (d *docker) inspect(ctx context.Context, name string) (container, error) {
	var c container
	err := d.json(ctx, "GET", "/containers/"+url.PathEscape(name)+"/json", nil, &c)
	return c, err
}
func isMissing(err error) bool { var e *dockerError; return errors.As(err, &e) && e.code == 404 }
func contains(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

// containerIDFromMountinfo finds the 64-hex ID in the /etc/hostname-style bind
// mounts Docker adds (…/containers/<id>/hostname). Empty if absent.
func containerIDFromMountinfo(mountinfo string) string {
	const marker = "/containers/"
	for _, line := range strings.Split(mountinfo, "\n") {
		for rest := line; ; {
			i := strings.Index(rest, marker)
			if i < 0 {
				break
			}
			rest = rest[i+len(marker):]
			if len(rest) > 64 && rest[64] == '/' && isHex(rest[:64]) {
				return rest[:64]
			}
		}
	}
	return ""
}
func isHex(s string) bool {
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// Translate through the runner's real mounts at command time. No Docker lookup
// is needed to begin a chat, and container paths never become arbitrary host paths.
func (d *docker) mounts(ctx context.Context, spec Spec) ([]Mount, error) {
	hostname, _ := os.Hostname()
	self, err := d.inspect(ctx, hostname)
	// host 网络下主机名是宿主机名，按它查不到自己；改用 mountinfo 里的容器 ID。
	if isMissing(err) {
		if raw, readErr := os.ReadFile("/proc/self/mountinfo"); readErr == nil {
			if id := containerIDFromMountinfo(string(raw)); id != "" {
				self, err = d.inspect(ctx, id)
			}
		}
	}
	inContainer := false
	if _, statErr := os.Stat("/.dockerenv"); statErr == nil {
		inContainer = true
	}
	if err != nil && inContainer {
		return nil, fmt.Errorf("无法确认运行器挂载: %w", err)
	}
	sort.Slice(self.Mounts, func(i, j int) bool { return len(self.Mounts[i].Destination) > len(self.Mounts[j].Destination) })
	mapped := append([]Mount(nil), spec.Mounts...)
	for i := range mapped {
		m := &mapped[i]
		if m.Volume {
			continue
		}
		source, err := filepath.EvalSymlinks(m.Source)
		if err != nil {
			return nil, err
		}
		if source != filepath.Clean(m.Source) {
			return nil, errors.New("沙盒挂载源是符号链接")
		}
		found := !inContainer
		for _, mount := range self.Mounts {
			if contains(mount.Destination, source) {
				rel, _ := filepath.Rel(mount.Destination, source)
				source = filepath.Join(mount.Source, rel)
				found = true
				break
			}
		}
		if !found {
			root := os.Getenv("BLADE_AGENT_HOST_DIR")
			project, _ := os.Getwd()
			if root != "" && contains(project, source) {
				rel, _ := filepath.Rel(project, source)
				source = filepath.Join(root, rel)
				found = true
			}
		}
		if !found {
			return nil, fmt.Errorf("沙盒挂载源没有共享映射: %s", m.Source)
		}
		m.Source = source
	}
	for i, m := range mapped {
		if !m.Extra {
			continue
		}
		for j, other := range mapped {
			if i == j {
				continue
			}
			if contains(m.Target, other.Target) || contains(other.Target, m.Target) || (!other.Readonly && !other.Volume && (contains(m.Source, other.Source) || contains(other.Source, m.Source))) {
				return nil, errors.New("应用只读挂载与用户目录重叠")
			}
		}
	}
	return mapped, nil
}
func memoryBytes(raw string) (int64, error) {
	value := strings.ToLower(raw)
	factor := int64(1)
	if len(value) > 0 {
		switch value[len(value)-1] {
		case 'g':
			factor = 1 << 30
			value = value[:len(value)-1]
		case 'm':
			factor = 1 << 20
			value = value[:len(value)-1]
		case 'k':
			factor = 1 << 10
			value = value[:len(value)-1]
		}
	}
	n, err := strconv.ParseInt(value, 10, 64)
	if err != nil || n <= 0 {
		return 0, errors.New("沙盒内存限制无效")
	}
	return n * factor, nil
}

type dockerInfo struct {
	NCPU                      int
	ID, CgroupVersion, Driver string
	DriverStatus              [][]string
}

func (d *docker) resources(ctx context.Context, spec Spec) (map[string]any, dockerInfo, error) {
	memory, err := memoryBytes(spec.Memory)
	if err != nil {
		return nil, dockerInfo{}, err
	}
	var info dockerInfo
	if err := d.json(ctx, "GET", "/info", nil, &info); err != nil {
		return nil, info, err
	}
	nano := int64(0)
	if spec.CPURatio > 0 && spec.CPUMax > 0 {
		nano = int64(max(min(float64(info.NCPU)*spec.CPURatio, spec.CPUMax), 1) * 1e9)
	}
	hostConfig := map[string]any{"Memory": memory, "MemorySwap": memory, "CpuShares": spec.CPUShares, "NanoCpus": nano, "PidsLimit": spec.Pids}
	if policy := spec.IOLimits; policy != nil && policy.DaemonID == info.ID && info.CgroupVersion == "2" {
		for field, rate := range map[string]func(IODevice) int64{
			"BlkioDeviceReadBps": func(d IODevice) int64 { return d.ReadBPS }, "BlkioDeviceWriteBps": func(d IODevice) int64 { return d.WriteBPS },
			"BlkioDeviceReadIOps": func(d IODevice) int64 { return d.ReadIOPS }, "BlkioDeviceWriteIOps": func(d IODevice) int64 { return d.WriteIOPS },
		} {
			devices := []map[string]any{}
			for _, device := range policy.Devices {
				devices = append(devices, map[string]any{"Path": device.Path, "Rate": rate(device)})
			}
			hostConfig[field] = devices
		}
	}
	return hostConfig, info, nil
}
func (d *docker) updateResources(ctx context.Context, id string, spec Spec) error {
	config, _, err := d.resources(ctx, spec)
	if err != nil {
		return err
	}
	return d.json(ctx, "POST", "/containers/"+id+"/update", config, nil)
}
func (d *docker) create(ctx context.Context, spec Spec, user, session string, mounts []Mount) (container, error) {
	binds := make([]string, 0, len(mounts))
	for _, m := range mounts {
		mode := "rw"
		if m.Readonly {
			mode = "ro"
		}
		binds = append(binds, m.Source+":"+m.Target+":"+mode)
	}
	ports := map[string][]map[string]string{}
	for _, p := range spec.Ports {
		if p.ContainerPort >= 9223 && p.ContainerPort <= 9225 {
			return container{}, errors.New("用户端口与运行环境固定端口冲突")
		}
		ports[fmt.Sprintf("%d/tcp", p.ContainerPort)] = []map[string]string{{"HostPort": strconv.Itoa(p.HostPort)}}
	}
	for _, port := range []string{"9223/tcp", "9224/tcp", "9225/tcp"} {
		ports[port] = []map[string]string{{"HostIp": spec.PublishHost, "HostPort": ""}}
	}
	if spec.AppmirrorPublishHost != "" {
		ports["9224/tcp"][0]["HostIp"] = spec.AppmirrorPublishHost
	}
	exposed := map[string]any{}
	for port := range ports {
		exposed[port] = map[string]any{}
	}
	env := []string{}
	for k, v := range spec.Environment {
		env = append(env, k+"="+v)
	}
	sort.Strings(env)
	hostConfig, info, err := d.resources(ctx, spec)
	if err != nil {
		return container{}, err
	}
	hostConfig["Binds"], hostConfig["PortBindings"] = binds, ports
	hostConfig["Init"], hostConfig["NetworkMode"] = true, "bridge"
	hostConfig["ExtraHosts"] = []string{"host.docker.internal:host-gateway"}
	if info.Driver == "overlay2" && spec.Storage != "" {
		for _, status := range info.DriverStatus {
			if len(status) == 2 && strings.EqualFold(status[0], "Backing Filesystem") && strings.Contains(strings.ToLower(status[1]), "xfs") {
				hostConfig["StorageOpt"] = map[string]string{"size": spec.Storage}
			}
		}
	}
	if spec.RenderNode != "" {
		hostConfig["Devices"] = []map[string]string{{"PathOnHost": spec.RenderNode, "PathInContainer": spec.RenderNode, "CgroupPermissions": "rwm"}}
	}
	if spec.Seccomp != "" {
		hostConfig["SecurityOpt"] = []string{"seccomp=" + spec.Seccomp}
	}
	labels := map[string]string{"blade.user_id": user, "blade.sandbox_type": "default", "blade.persistent": strconv.FormatBool(spec.Persistent), "blade.session_id": "", "blade.last_active": strconv.FormatFloat(float64(time.Now().Unix()), 'f', 0, 64)}
	if !spec.Persistent {
		labels["blade.session_id"] = session
	}
	labels["blade.host_id"] = spec.HostID
	var result struct {
		ID string `json:"Id"`
	}
	createConfig := map[string]any{"Image": spec.Image, "User": spec.User, "Cmd": []string{"sleep", "infinity"}, "WorkingDir": "/root", "Env": env, "Labels": labels, "ExposedPorts": exposed, "HostConfig": hostConfig}
	err = d.json(ctx, "POST", "/containers/create?name="+url.QueryEscape(spec.Name), createConfig, &result)
	var failure *dockerError
	for errors.As(err, &failure) {
		message := strings.ToLower(failure.message)
		if hostConfig["StorageOpt"] != nil && strings.Contains(message, "storage-opt") {
			delete(hostConfig, "StorageOpt")
		} else if hostConfig["Devices"] != nil && strings.Contains(message, "device") {
			delete(hostConfig, "Devices")
		} else {
			break
		}
		err = d.json(ctx, "POST", "/containers/create?name="+url.QueryEscape(spec.Name), createConfig, &result)
	}
	if err != nil {
		return container{}, err
	}
	return d.inspect(ctx, result.ID)
}
func (d *docker) install(ctx context.Context, c container, assets []Asset) error {

	// Read the actual container bytes and modes, never an in-container marker.
	// The user lock serializes this check with other preparation attempts.
	checks := make([]string, 0, len(assets))
	for _, a := range assets {
		file, err := os.Open(a.Source)
		if err != nil {
			return err
		}
		info, err := file.Stat()
		if err == nil && (!info.Mode().IsRegular() || info.Size() > 128<<20) {
			err = errors.New("沙盒 CLI 资源无效")
		}
		hash := sha256.New()
		if err == nil {
			_, err = io.Copy(hash, file)
		}
		file.Close()
		if err != nil {
			return err
		}
		path := "/usr/local/" + a.Target
		checks = append(checks, "test \"$(stat -c %a -- "+quote(path)+")\" = "+quote(fmt.Sprintf("%o", a.Mode&07777))+" && printf '%s  %s\\n' "+quote(fmt.Sprintf("%x", hash.Sum(nil)))+" "+quote(path)+" | sha256sum -c - >/dev/null 2>&1")
	}
	if len(checks) == 0 || d.exec(ctx, c.ID, strings.Join(checks, " && "), nil) == nil {
		return nil
	}
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		tw := tar.NewWriter(writer)
		var err error
		for _, a := range assets {
			var file *os.File
			file, err = os.Open(a.Source)
			if err != nil {
				break
			}
			var info os.FileInfo
			info, err = file.Stat()
			if err == nil && (!info.Mode().IsRegular() || info.Size() > 128<<20) {
				err = errors.New("沙盒 CLI 资源无效")
			}
			if err == nil {
				err = tw.WriteHeader(&tar.Header{Name: a.Target, Mode: a.Mode, Size: info.Size()})
			}
			if err == nil {
				_, err = io.Copy(tw, file)
			}
			file.Close()
			if err != nil {
				break
			}
		}
		if closeErr := tw.Close(); err == nil {
			err = closeErr
		}
		_ = writer.CloseWithError(err)
		done <- err
	}()
	err := d.request(ctx, "PUT", "/containers/"+c.ID+"/archive?path=/usr/local", reader, "application/x-tar", nil)
	_ = reader.CloseWithError(err)
	buildErr := <-done
	return errors.Join(err, buildErr)
}
func quote(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
func (d *docker) exec(ctx context.Context, id, command string, env []string) error {
	var created struct {
		ID string `json:"Id"`
	}
	if err := d.json(ctx, "POST", "/containers/"+id+"/exec", map[string]any{"Cmd": []string{"sh", "-lc", command}, "Env": env, "AttachStdout": true, "AttachStderr": true}, &created); err != nil {
		return err
	}
	if err := d.json(ctx, "POST", "/exec/"+created.ID+"/start", map[string]any{"Detach": false, "Tty": false}, nil); err != nil {
		return err
	}
	var status struct {
		Running  bool
		ExitCode int
	}
	if err := d.json(ctx, "GET", "/exec/"+created.ID+"/json", nil, &status); err != nil {
		return err
	}
	if status.Running || status.ExitCode != 0 {
		return fmt.Errorf("沙盒准备命令失败: %d", status.ExitCode)
	}
	return nil
}
