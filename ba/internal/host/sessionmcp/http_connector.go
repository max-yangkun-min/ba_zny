package sessionmcp

import (
	"context"
	"crypto/ed25519"
	"errors"
	"net/http"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// HTTPConnector preserves deployment URL/DNS pinning for external services.
// Hosted routing is supplied by the Host integration after checking applied
// digest/revision/generation; the loopback URL in a package is not a grant.
func HTTPConnector(ctx context.Context, identity Identity, admitted Admission) (*mcp.ClientSession, error) {
	if admitted.Transport != "streamable-http" && admitted.Transport != "sse" {
		return nil, errors.New("此插件运行环境暂时不可用")
	}
	transport, err := newPinnedTransport(source{URL: admitted.URL, BearerToken: admitted.BearerToken, Headers: admitted.Headers}, 4<<20)
	if err != nil {
		return nil, err
	}
	// This flag is set only by a server-owned deployment service binding.
	// User packages still need the ordinary public-IP/deployment allowlist policy.
	transport.deploymentEndpoint = admitted.DeploymentEndpoint
	if admitted.Transport == "sse" {
		transport.ssePaths = true
		client := InvocationClient(identity, admitted)
		return client.Connect(ctx, &persistentSSE{inner: &mcp.SSEClientTransport{Endpoint: admitted.URL, HTTPClient: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("MCP redirect blocked") }}}}, nil)
	}
	return connectInvocationHTTP(ctx, admitted.URL, transport, InvocationClient(identity, admitted))
}

const (
	MCPAppsExtensionID = "io.modelcontextprotocol/ui"
	MCPAppsMIMEType    = "text/html;profile=mcp-app"
)

func mcpClientCapabilities() *mcp.ClientCapabilities {
	caps := &mcp.ClientCapabilities{
		RootsV2: &mcp.RootCapabilities{ListChanged: true},
	}
	caps.AddExtension(MCPAppsExtensionID, map[string]any{
		"mimeTypes": []string{MCPAppsMIMEType},
	})
	return caps
}

// InvocationClient also covers initialize, pagination and cancellation RPCs;
// request metadata is never taken from business arguments.
func InvocationClient(identity Identity, admitted Admission) *mcp.Client {
	client := mcp.NewClient(&mcp.Implementation{Name: "blade-agent", Version: "1"}, &mcp.ClientOptions{
		Capabilities: mcpClientCapabilities(),
		ToolListChangedHandler: func(context.Context, *mcp.ToolListChangedRequest) {
			if admitted.toolsChanged != nil {
				admitted.toolsChanged()
			}
		},
	})
	client.AddSendingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, request mcp.Request) (mcp.Result, error) {
			if params := request.GetParams(); params != nil {
				meta := mcp.Meta{}
				for key, value := range params.GetMeta() {
					meta[key] = value
				}
				for key, value := range invocationMeta(identity, admitted) {
					// tools/call metadata is built by the dispatcher after this pooled
					// client was created. Its file grants belong to this call, not the
					// connection. Business arguments cannot supply transport metadata.
					if method == "tools/call" && (key == Namespace+"files" || key == Namespace+"connection_state" || key == Namespace+"connection_revision" || key == Namespace+"network_policy") {
						continue
					}
					if key == Namespace+"connection_state" || key == Namespace+"connection_revision" || key == Namespace+"network_policy" {
						// These are call-specific, never a pooled client's snapshot.
						continue
					}
					meta[key] = value
				}
				params.SetMeta(meta)
			}
			return next(ctx, method, request)
		}
	})
	return client
}

func connectInvocationHTTP(ctx context.Context, endpoint string, transport http.RoundTripper, client *mcp.Client) (*mcp.ClientSession, error) {
	return client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint:   endpoint,
		HTTPClient: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("MCP redirect blocked") }},
		MaxRetries: -1,
	}, nil)
}

type SignedTransport struct {
	Base      http.RoundTripper
	Key       ed25519.PrivateKey
	Identity  Identity
	Admission Admission
}

func (t *SignedTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	copyRequest := request.Clone(request.Context())
	if err := SignRequest(copyRequest, t.Key, t.Identity, t.Admission, time.Now()); err != nil {
		return nil, err
	}
	return t.Base.RoundTrip(copyRequest)
}

type persistentSSE struct{ inner *mcp.SSEClientTransport }

func (t *persistentSSE) Connect(ctx context.Context) (mcp.Connection, error) {
	lifetime, cancel := context.WithCancel(context.WithoutCancel(ctx))
	stop := context.AfterFunc(ctx, cancel)
	conn, err := t.inner.Connect(lifetime)
	stop()
	if err != nil {
		cancel()
		return nil, err
	}
	return &sseConnection{Connection: conn, cancel: cancel}, nil
}

type sseConnection struct {
	mcp.Connection
	cancel context.CancelFunc
}

func (c *sseConnection) Close() error { c.cancel(); return c.Connection.Close() }
