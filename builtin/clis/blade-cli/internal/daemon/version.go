package daemon

// Version is injected together with the BladeAgent/CLI version at build time.
// An empty value is never sent: an old binary simply has no daemon_version
// query parameter and is treated as legacy by the server.
var Version = "dev"
