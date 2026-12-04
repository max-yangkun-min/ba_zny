package sessionmcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"time"

	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var allowlistPath = "/etc/blade/session-mcp-allowlist.json"
var dnsSlots = make(chan struct{}, 4)

type source struct {
	URL         string            `json:"url"`
	BearerToken string            `json:"bearer_token"`
	Headers     map[string]string `json:"headers,omitempty"`
}

type request struct {
	UserID    string         `json:"user_id,omitempty"`
	Source    source         `json:"source"`
	Name      string         `json:"name,omitempty"`
	Arguments map[string]any `json:"arguments,omitempty"`
	Meta      map[string]any `json:"meta,omitempty"`
}

type response struct {
	Tools     []*mcp.Tool         `json:"tools,omitempty"`
	Result    *mcp.CallToolResult `json:"result,omitempty"`
	Error     string              `json:"error,omitempty"`
	ErrorCode *int64              `json:"error_code,omitempty"`
	TimedOut  bool                `json:"timed_out,omitempty"`
}

func Handler() http.Handler { return DiscoveryHandler(nil) }

func DiscoveryHandler(connector Connector) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method != http.MethodPost || r.URL.Path != "/api/internal/session-mcp/discover" {
			http.NotFound(w, r)
			return
		}
		var input request
		requestLimit := int64(16 << 10)
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, requestLimit))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&input); err != nil || input.Source.URL == "" {
			writeError(w, http.StatusBadRequest, "invalid MCP request")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		limit := int64(1 << 20)
		var session *mcp.ClientSession
		var err error
		if connector != nil {
			session, err = connector(ctx, Identity{UserID: input.UserID}, Admission{Transport: "streamable-http", URL: input.Source.URL, BearerToken: input.Source.BearerToken})
		} else {
			session, err = connect(ctx, input.Source, limit)
		}
		if err != nil {
			writeMcpError(w, err)
			return
		}
		defer session.Close()
		tools, err := listTools(ctx, session)
		if err != nil {
			writeMcpError(w, err)
			return
		}
		if tools == nil {
			tools = []*mcp.Tool{}
		}
		_ = json.NewEncoder(w).Encode(map[string][]*mcp.Tool{"tools": tools})
	})
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(response{Error: message})
}

func writeMcpError(w http.ResponseWriter, err error) {
	result := response{Error: boundedError(err)}
	var wireErr *jsonrpc.Error
	if errors.As(err, &wireErr) {
		code := wireErr.Code
		result.ErrorCode = &code
	}
	var netErr net.Error
	result.TimedOut = errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || (errors.As(err, &netErr) && netErr.Timeout())
	w.WriteHeader(http.StatusBadGateway)
	_ = json.NewEncoder(w).Encode(result)
}

func boundedError(err error) string {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return "MCP request timed out"
	}
	message := err.Error()
	if len(message) > 300 {
		message = message[:300]
	}
	return message
}

func connect(ctx context.Context, src source, maxResponse int64) (*mcp.ClientSession, error) {
	transport, err := newPinnedTransport(src, maxResponse)
	if err != nil {
		return nil, err
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "blade-agent", Version: "1"}, &mcp.ClientOptions{
		Capabilities: mcpClientCapabilities(),
	})
	return client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: src.URL,
		HTTPClient: &http.Client{
			Transport:     transport,
			Timeout:       25 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("MCP redirect blocked") },
		},
		MaxRetries: -1,
	}, nil)
}

func listTools(ctx context.Context, session *mcp.ClientSession) ([]*mcp.Tool, error) {
	return listToolsWithMeta(ctx, session, nil)
}

func listToolsWithMeta(ctx context.Context, session *mcp.ClientSession, meta mcp.Meta) ([]*mcp.Tool, error) {
	return listToolsWithBudget(ctx, session, meta, 256, 512<<10, 32000)
}

func listToolsForAdmission(ctx context.Context, session *mcp.ClientSession, meta mcp.Meta, admitted Admission) ([]*mcp.Tool, error) {
	if admitted.ExpandedToolCatalog {
		return listToolsWithBudget(ctx, session, meta, 512, 2<<20, 256<<10)
	}
	return listToolsWithMeta(ctx, session, meta)
}

func listToolsWithBudget(ctx context.Context, session *mcp.ClientSession, meta mcp.Meta, maxTools, maxDefinitionBytes, maxSchemaBytes int) ([]*mcp.Tool, error) {
	var tools []*mcp.Tool
	definitionBytes := 0
	seen := map[string]bool{}
	names := map[string]bool{}
	cursor := ""
	for page := 0; page < 256; page++ {
		result, err := session.ListTools(ctx, &mcp.ListToolsParams{Cursor: cursor, Meta: meta})
		if err != nil {
			return nil, err
		}
		for _, tool := range result.Tools {
			if tool == nil {
				return nil, errors.New("MCP returned an empty tool definition")
			}
			retained := &mcp.Tool{Name: tool.Name, Title: tool.Title, Description: tool.Description, InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema, Meta: safeToolMeta(tool.Meta)}
			if tool.Name == "" || len(tool.Name) > 128 || len(tool.Title) > 256 || len(tool.Description) > 4000 || names[tool.Name] {
				return nil, errors.New("MCP 工具名称重复或定义过长")
			}
			names[tool.Name] = true
			schema, err := json.Marshal(tool.InputSchema)
			if err != nil {
				return nil, errors.New("MCP returned an invalid tool input schema")
			}
			if len(schema) > maxSchemaBytes {
				return nil, fmt.Errorf("MCP 工具参数定义超过上限: tool=%s actual=%d limit=%d bytes", schemaDiagnosticToolName(tool.Name), len(schema), maxSchemaBytes)
			}
			encoded, err := json.Marshal(retained)
			if err != nil {
				return nil, errors.New("MCP returned an invalid tool definition")
			}
			definitionBytes += len(encoded)
			if definitionBytes > maxDefinitionBytes {
				return nil, errors.New("MCP tool definitions exceed size limit")
			}
			tools = append(tools, retained)
		}
		if len(tools) > maxTools {
			return nil, errors.New("MCP tool count exceeds limit")
		}
		if result.NextCursor == "" {
			return tools, nil
		}
		if seen[result.NextCursor] {
			return nil, errors.New("MCP tool cursor repeated")
		}
		seen[result.NextCursor] = true
		cursor = result.NextCursor
	}
	return nil, errors.New("MCP tool pagination exceeds limit")
}

// Only a plain tool identifier may enter diagnostics; never echo URL-like names.
func schemaDiagnosticToolName(name string) string {
	for _, char := range name {
		if char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' || char == '_' || char == '-' || char == '.' {
			continue
		}
		return "[redacted]"
	}
	return name
}

type pinnedTransport struct {
	deploymentEndpoint bool
	ssePaths           bool
	endpoint           *url.URL
	bearer             string
	headers            map[string]string
	limit              int64
	base               *http.Transport
}

func newPinnedTransport(src source, limit int64) (*pinnedTransport, error) {
	endpoint, err := url.Parse(src.URL)
	if err != nil || endpoint.Hostname() == "" || (endpoint.Scheme != "https" && endpoint.Scheme != "http") || endpoint.User != nil {
		return nil, errors.New("invalid MCP endpoint")
	}
	base := http.DefaultTransport.(*http.Transport).Clone()
	base.Proxy = nil
	base.DisableKeepAlives = true
	return &pinnedTransport{endpoint: endpoint, bearer: src.BearerToken, headers: src.Headers, limit: limit, base: base}, nil
}

func (t *pinnedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.String() != t.endpoint.String() && !(t.ssePaths && req.URL.Scheme == t.endpoint.Scheme && req.URL.Host == t.endpoint.Host && req.URL.User == nil && req.URL.Fragment == "") {
		return nil, errors.New("MCP request left its configured endpoint")
	}
	if req.Method == http.MethodDelete {
		ctx, cancel := context.WithTimeout(req.Context(), time.Second)
		defer cancel()
		req = req.Clone(ctx)
	}
	port := t.endpoint.Port()
	if port == "" {
		if t.endpoint.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
	defer cancel()
	select {
	case dnsSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, fmt.Errorf("MCP DNS lookup capacity exhausted: %w", ctx.Err())
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, t.endpoint.Hostname())
	<-dnsSlots
	if err != nil {
		return nil, fmt.Errorf("MCP endpoint DNS lookup failed: %w", err)
	}
	if len(addresses) == 0 {
		return nil, errors.New("MCP endpoint DNS lookup returned no addresses")
	}
	var allowed map[netip.Addr]bool
	if !t.deploymentEndpoint {
		allowed, err = allowedAddresses(t.endpoint.String())
		if err != nil {
			return nil, err
		}
	}
	for _, address := range addresses {
		ip, ok := netip.AddrFromSlice(address.IP)
		if !ok {
			return nil, errors.New("invalid MCP DNS address")
		}
		ip = ip.Unmap()
		if len(allowed) > 0 {
			if !allowed[ip] {
				return nil, errors.New("MCP endpoint resolved outside deployment allowlist")
			}
		} else if !t.deploymentEndpoint && !publicIP(ip) {
			return nil, errors.New("MCP endpoint requires a deployment network allowlist")
		}
	}
	copyReq := req.Clone(req.Context())
	for name, value := range t.headers {
		copyReq.Header.Set(name, value)
	}
	if t.bearer != "" {
		copyReq.Header.Set("Authorization", "Bearer "+t.bearer)
	}
	transport := t.base.Clone()
	transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		var last error
		for _, address := range addresses {
			conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", net.JoinHostPort(address.IP.String(), port))
			if err == nil {
				return conn, nil
			}
			last = err
		}
		return nil, last
	}
	defer transport.CloseIdleConnections()
	res, err := transport.RoundTrip(copyReq)
	if err != nil {
		return nil, err
	}
	res.Body = &limitedBody{ReadCloser: res.Body, left: t.limit}
	return res, nil
}

type limitedBody struct {
	io.ReadCloser
	left int64
}

func (b *limitedBody) Read(p []byte) (int, error) {
	if b.left <= 0 {
		var probe [1]byte
		n, err := b.ReadCloser.Read(probe[:])
		if n > 0 {
			return 0, errors.New("MCP response exceeds size limit")
		}
		return 0, err
	}
	if int64(len(p)) > b.left+1 {
		p = p[:b.left+1]
	}
	n, err := b.ReadCloser.Read(p)
	b.left -= int64(n)
	if b.left < 0 {
		return 0, errors.New("MCP response exceeds size limit")
	}
	return n, err
}

func allowedAddresses(target string) (map[netip.Addr]bool, error) {
	data, err := os.ReadFile(allowlistPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var config struct {
		Targets []struct {
			URL       string   `json:"url"`
			Addresses []string `json:"addresses"`
		} `json:"targets"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return nil, errors.New("invalid MCP allowlist")
	}
	if config.Targets == nil {
		return nil, errors.New("invalid MCP allowlist")
	}
	for _, entry := range config.Targets {
		if entry.URL != target {
			continue
		}
		if len(entry.Addresses) == 0 {
			return nil, errors.New("empty MCP allowlist entry")
		}
		result := map[netip.Addr]bool{}
		for _, raw := range entry.Addresses {
			ip, err := netip.ParseAddr(raw)
			if err != nil {
				return nil, errors.New("invalid MCP allowlist address")
			}
			result[ip.Unmap()] = true
		}
		return result, nil
	}
	return nil, nil
}

func publicIP(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return false
	}
	for _, prefix := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "192.0.0.0/24",
		"192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
		"224.0.0.0/4", "240.0.0.0/4", "2001:db8::/32",
	} {
		block := netip.MustParsePrefix(prefix)
		if block.Contains(ip) {
			return false
		}
	}
	return true
}
