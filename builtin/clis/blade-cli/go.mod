module github.com/so2liu/blade-agent/cli

go 1.24.0

require (
	github.com/blade-hq/blade-agent/daemonrpc v0.0.0
	github.com/creack/pty v1.1.24
	github.com/go-resty/resty/v2 v2.16.5
	github.com/google/jsonschema-go v0.3.0
	github.com/gorilla/websocket v1.5.3
	github.com/itchyny/gojq v0.12.16
	github.com/modelcontextprotocol/go-sdk v1.2.0
	github.com/spf13/cobra v1.8.1
	github.com/terrywh/conpty v0.1.4
	golang.org/x/text v0.28.0
	gopkg.in/yaml.v3 v3.0.1
)

require (
	github.com/inconshreveable/mousetrap v1.1.0 // indirect
	github.com/itchyny/timefmt-go v0.1.6 // indirect
	github.com/spf13/pflag v1.0.5 // indirect
	github.com/yosida95/uritemplate/v3 v3.0.2 // indirect
	golang.org/x/net v0.33.0 // indirect
	golang.org/x/oauth2 v0.30.0 // indirect
	golang.org/x/sys v0.28.0 // indirect
)

replace github.com/blade-hq/blade-agent/daemonrpc => ../../../daemonrpc
