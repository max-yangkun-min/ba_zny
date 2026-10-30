// Package managedconnectors defines deployment-owned connector policies.
// Package metadata cannot add providers, routes or credential privileges.
package managedconnectors

type Definition struct {
	Name, Provider, MCPPath, Authorization string
	RequireApp                             bool
	UploadLimit, DownloadLimit             int64
}

func Lookup(name string) (Definition, bool) {
	switch name {
	case "connector.builtin.feishu":
		return Definition{name, "feishu", "/mcp", "device", true, 20 << 20, 100 << 20}, true // Feishu message resources go up to 100 MiB.
	case "connector.builtin.qq-mail":
		return Definition{name, "qq-mail", "/mcp/mail", "managed", false, 15 << 20, 25 << 20}, true
	case "connector.builtin.netease-mail":
		return Definition{name, "netease-mail", "/mcp/mail", "managed", false, 15 << 20, 25 << 20}, true
	}
	return Definition{}, false
}
func Definitions() []Definition {
	out := []Definition{}
	for _, name := range []string{"connector.builtin.feishu", "connector.builtin.qq-mail", "connector.builtin.netease-mail"} {
		d, _ := Lookup(name)
		out = append(out, d)
	}
	return out
}
