package daemon

import "strings"

// Version is injected together with the BladeAgent/CLI version at build time.
// An empty value is never sent: an old binary simply has no daemon_version
// query parameter and is treated as legacy by the server.
var Version = "dev"

// Commit 与 Version 一起由构建注入。dev 构建光看版本号分不出是哪次构建，
// 自动更新和切版本都要靠它认人。
var Commit = "unknown"

// BuildTime is injected by the release build (RFC3339 UTC). It is empty for
// local/legacy binaries, so they retain the existing version label.
var BuildTime = ""

// VersionLabel 把版本与 commit 拼成给人看的一行，例如 "dev (bc3ad71d1)"。
//
// dev 构建的版本号全是 "dev"，光看它分不出是哪次构建的二进制——上报给服务端的
// daemon_version、`blade daemon list`、设置页显示的都用这一份格式，别各拼各的。
//
// 拼成一个串而不是分两个字段：仓库里没有任何地方比较 daemon 版本，CLAUDE.md 也
// 明令禁止新增版本校验，所以它只有展示价值；合成一个串能让服务端、设置页和
// computers 接口一行不改就显示正确。
func VersionLabel(version, commit string) string {
	version = strings.TrimSpace(version)
	if version == "" {
		return "legacy"
	}
	commit = strings.TrimSpace(commit)
	if commit == "" || commit == "unknown" {
		if strings.TrimSpace(BuildTime) != "" {
			return version + " (built " + strings.TrimSpace(BuildTime) + ")"
		}
		return version
	}
	if len(commit) > 9 {
		commit = commit[:9]
	}
	label := version + " (" + commit + ")"
	if strings.TrimSpace(BuildTime) != "" {
		label += " (built " + strings.TrimSpace(BuildTime) + ")"
	}
	return label
}
