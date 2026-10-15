package daemonrpc

const (
	MethodMCPOpen  = "mcp_stdio_open"
	MethodMCPWrite = "mcp_stdio_write"
	MethodMCPClose = "mcp_stdio_close"
)

type MCPOpenParams struct {
	Archive     string            `json:"archive,omitempty"`
	PackageRoot string            `json:"package_root,omitempty"`
	ID          string            `json:"id"`
	Command     string            `json:"command"`
	Args        []string          `json:"args"`
	DataDir     string            `json:"data_dir"`
	CWD         string            `json:"cwd"`
	Env         map[string]string `json:"env"`
}
type MCPWriteParams struct {
	ID   string `json:"id"`
	Data string `json:"data"`
}
