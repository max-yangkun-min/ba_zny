// Package sandbox owns cold preparation of the user's persistent execution container.
package sandbox

// Spec is read from an authenticated run-spec, never from tool arguments.
// Environment and host paths are removed before the run spec enters history.
type Spec struct {
	HostID               string            `json:"host_id"`
	IOLimits             *IOLimits         `json:"io_limits"`
	Name                 string            `json:"name"`
	Image                string            `json:"image"`
	User                 string            `json:"user"`
	Environment          map[string]string `json:"environment"`
	Mounts               []Mount           `json:"mounts"`
	Assets               []Asset           `json:"assets"`
	Memory               string            `json:"memory"`
	CPUShares            int               `json:"cpu_shares"`
	CPURatio             float64           `json:"cpu_ratio"`
	CPUMax               float64           `json:"cpu_max"`
	Pids                 int               `json:"pids"`
	RenderNode           string            `json:"render_node"`
	Storage              string            `json:"storage"`
	Seccomp              string            `json:"seccomp"`
	Persistent           bool              `json:"persistent"`
	Ports                []Port            `json:"ports"`
	AppmirrorPublishHost string            `json:"appmirror_publish_host"`
	PublishHost          string            `json:"publish_host"`
	ProxyHost            string            `json:"proxy_host"`
	DaemonRoot           string            `json:"daemon_root"`
	GitName              string            `json:"git_name"`
	GitEmail             string            `json:"git_email"`
}
type Mount struct {
	Source   string `json:"source"`
	Target   string `json:"target"`
	Readonly bool   `json:"readonly"`
	Volume   bool   `json:"volume"`
	Extra    bool   `json:"extra"`
}
type Asset struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Mode   int64  `json:"mode"`
}
type Port struct {
	HostPort      int `json:"host_port"`
	ContainerPort int `json:"container_port"`
}
type Binding struct{ Address, ContainerID string }

type IOLimits struct {
	DaemonID string     `json:"daemon_id"`
	Devices  []IODevice `json:"devices"`
}
type IODevice struct {
	Path      string `json:"path"`
	ReadBPS   int64  `json:"read_bps"`
	WriteBPS  int64  `json:"write_bps"`
	ReadIOPS  int64  `json:"read_iops"`
	WriteIOPS int64  `json:"write_iops"`
}
