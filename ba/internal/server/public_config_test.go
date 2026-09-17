package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
)

type fakePublicConfigAssets struct {
	config      bladeauth.PublicConfig
	configErr   error
	serviceName string
	body        []byte
	meta        bladeauth.AssetMeta
	openErr     error
	openedID    string
	bodyRead    bool
}

func (f *fakePublicConfigAssets) PublicConfig(_ context.Context, service string) (bladeauth.PublicConfig, error) {
	f.serviceName = service
	return f.config, f.configErr
}

func (f *fakePublicConfigAssets) Open(_ context.Context, id string) (io.ReadCloser, bladeauth.AssetMeta, error) {
	f.openedID = id
	if f.openErr != nil {
		return nil, bladeauth.AssetMeta{}, f.openErr
	}
	return &trackedPublicConfigBody{Reader: bytes.NewReader(f.body), read: &f.bodyRead}, f.meta, nil
}

type trackedPublicConfigBody struct {
	*bytes.Reader
	read *bool
}

func (b *trackedPublicConfigBody) Read(value []byte) (int, error) {
	*b.read = true
	return b.Reader.Read(value)
}

func (*trackedPublicConfigBody) Close() error { return nil }

func publicConfigResponse(t *testing.T, assets publicConfigAssetClient) *httptest.ResponseRecorder {
	t.Helper()
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, publicConfigPath, nil)
	NewPublicConfigHandler(assets).ConfigHandler().ServeHTTP(response, request)
	return response
}

func publicConfigAssetRequest(handler http.Handler, key, query string) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/config/public/assets/"+key+query, nil)
	request.SetPathValue("key", key)
	handler.ServeHTTP(response, request)
	return response
}

func TestPublicConfigPreservesDynamicValuesAndAssets(t *testing.T) {
	assets := &fakePublicConfigAssets{config: bladeauth.PublicConfig{
		Version: 7,
		Values: map[string]any{
			"name":   "客户助手",
			"future": map[string]any{"enabled": true},
		},
		Assets: map[string]bladeauth.PublicAssetRef{
			"logo_url":         {ID: "logo-1"},
			"login_background": {URL: "/images/customer.webp"},
			"unsafe":           {URL: "https://oauth.example/asset"},
		},
	}}
	response := publicConfigResponse(t, assets)
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("status=%d headers=%v", response.Code, response.Header())
	}
	if assets.serviceName != "agent" {
		t.Fatalf("service=%q", assets.serviceName)
	}
	want := `{"version":7,"values":{"future":{"enabled":true},"name":"客户助手"},"assets":{"login_background":{"url":"/images/customer.webp"},"logo_url":{"url":"/api/config/public/assets/logo_url?v=logo-1"},"unsafe":{}}}` + "\n"
	if response.Body.String() != want {
		t.Fatalf("config=%s want=%s", response.Body.String(), want)
	}
}

func TestPublicConfigWithoutClientReturnsEmptyManifest(t *testing.T) {
	response := publicConfigResponse(t, nil)
	if response.Code != http.StatusOK || response.Body.String() != `{"version":1,"values":{},"assets":{}}`+"\n" {
		t.Fatalf("status=%d config=%s", response.Code, response.Body.String())
	}
}

func TestPublicConfigColdFailureIsRetryable(t *testing.T) {
	handler := NewPublicConfigHandler(&fakePublicConfigAssets{configErr: errors.New("offline")})
	response := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if response.Code != http.StatusServiceUnavailable || response.Header().Get("Retry-After") != "1" {
		t.Fatalf("status=%d headers=%v body=%s", response.Code, response.Header(), response.Body.String())
	}
	handler.configMu.Lock()
	retryAfter := time.Until(handler.nextConfigRefresh)
	handler.configMu.Unlock()
	if retryAfter <= 0 || retryAfter > 2*publicConfigFailureRetry {
		t.Fatalf("cold failure retry=%s", retryAfter)
	}
}

func TestPublicConfigSharesOneBoundedRefresh(t *testing.T) {
	assets := &blockingPublicConfigMetadataAssets{started: make(chan struct{}), release: make(chan struct{})}
	handler := NewPublicConfigHandler(assets)
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		handler.ConfigHandler().ServeHTTP(
			httptest.NewRecorder(),
			httptest.NewRequest(http.MethodGet, publicConfigPath, nil),
		)
	}()
	<-assets.started

	response := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if response.Code != http.StatusServiceUnavailable || response.Header().Get("Retry-After") != "1" {
		t.Fatalf("status=%d headers=%v body=%s", response.Code, response.Header(), response.Body.String())
	}
	if calls := assets.calls.Load(); calls != 1 {
		t.Fatalf("upstream calls=%d want=1", calls)
	}
	close(assets.release)
	<-firstDone
}

func TestPublicConfigRefreshSurvivesLeaderDisconnect(t *testing.T) {
	assets := &detachedPublicConfigAssets{started: make(chan struct{}), release: make(chan struct{})}
	handler := NewPublicConfigHandler(assets)
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	request := httptest.NewRequest(http.MethodGet, publicConfigPath, nil).WithContext(requestCtx)
	firstDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response := httptest.NewRecorder()
		handler.ConfigHandler().ServeHTTP(response, request)
		firstDone <- response
	}()
	<-assets.started
	cancelRequest()
	close(assets.release)

	first := <-firstDone
	if first.Code != http.StatusOK {
		t.Fatalf("leader status=%d body=%s", first.Code, first.Body.String())
	}
	second := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(second, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if second.Code != http.StatusOK || !strings.Contains(second.Body.String(), `"name":"客户助手"`) {
		t.Fatalf("cached status=%d body=%s", second.Code, second.Body.String())
	}
}

type detachedPublicConfigAssets struct {
	started chan struct{}
	release chan struct{}
}

func (a *detachedPublicConfigAssets) PublicConfig(context.Context, string) (bladeauth.PublicConfig, error) {
	close(a.started)
	<-a.release
	return bladeauth.PublicConfig{
		Version: 1,
		Values:  map[string]any{"name": "客户助手"},
		Assets:  map[string]bladeauth.PublicAssetRef{},
	}, nil
}

func (*detachedPublicConfigAssets) Open(context.Context, string) (io.ReadCloser, bladeauth.AssetMeta, error) {
	return nil, bladeauth.AssetMeta{}, errors.New("not used")
}

type blockingPublicConfigMetadataAssets struct {
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (a *blockingPublicConfigMetadataAssets) PublicConfig(ctx context.Context, _ string) (bladeauth.PublicConfig, error) {
	if a.calls.Add(1) == 1 {
		close(a.started)
	}
	select {
	case <-a.release:
		return bladeauth.PublicConfig{}, errors.New("offline")
	case <-ctx.Done():
		return bladeauth.PublicConfig{}, ctx.Err()
	}
}

func (*blockingPublicConfigMetadataAssets) Open(context.Context, string) (io.ReadCloser, bladeauth.AssetMeta, error) {
	return nil, bladeauth.AssetMeta{}, errors.New("not used")
}

func TestPublicConfigKeepsLastSuccessWhenRefreshFails(t *testing.T) {
	assets := &fakePublicConfigAssets{config: bladeauth.PublicConfig{
		Version: 2, Values: map[string]any{"name": "客户助手"}, Assets: map[string]bladeauth.PublicAssetRef{},
	}}
	handler := NewPublicConfigHandler(assets)
	first := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(first, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if !strings.Contains(first.Body.String(), `"name":"客户助手"`) {
		t.Fatalf("config=%s", first.Body.String())
	}

	handler.configMu.Lock()
	handler.nextConfigRefresh = time.Time{}
	handler.configMu.Unlock()
	assets.configErr = errors.New("offline")
	second := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(second, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if second.Code != http.StatusOK || !strings.Contains(second.Body.String(), `"name":"客户助手"`) {
		t.Fatalf("status=%d config=%s", second.Code, second.Body.String())
	}
}

func TestPublicConfigRejectsExpiredLastSuccess(t *testing.T) {
	assets := &fakePublicConfigAssets{configErr: errors.New("offline")}
	handler := NewPublicConfigHandler(assets)
	handler.cachedConfig = bladeauth.PublicConfig{
		Version: 2, Values: map[string]any{"name": "过期名称"}, Assets: map[string]bladeauth.PublicAssetRef{},
	}
	handler.cachedConfigAt = time.Now().Add(-publicConfigLastGoodMaxAge - time.Second)

	response := httptest.NewRecorder()
	handler.ConfigHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, publicConfigPath, nil))
	if response.Code != http.StatusServiceUnavailable || strings.Contains(response.Body.String(), "过期名称") {
		t.Fatalf("status=%d config=%s", response.Code, response.Body.String())
	}
}

func TestPublicConfigAssetProxiesGenericContentAndRevalidatesETag(t *testing.T) {
	assets := &fakePublicConfigAssets{
		config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{
			"guide": {ID: "guide-1"},
		}},
		body: []byte("plain"),
		meta: bladeauth.AssetMeta{ContentType: "text/plain; charset=utf-8", Size: 5, SHA256: "abc123"},
	}
	handler := NewPublicConfigHandler(assets).AssetHandler()
	response := publicConfigAssetRequest(handler, "guide", "?v=guide-1")
	if response.Code != http.StatusOK || response.Body.String() != "plain" || assets.openedID != "guide-1" {
		t.Fatalf("status=%d body=%q id=%q", response.Code, response.Body.String(), assets.openedID)
	}
	if response.Header().Get("Content-Type") != "text/plain" || response.Header().Get("ETag") != `"abc123"` {
		t.Fatalf("headers=%v", response.Header())
	}
	if response.Header().Get("Cache-Control") != publicConfigAssetCacheControl || response.Header().Get("X-Content-Type-Options") != "nosniff" || response.Header().Get("Content-Security-Policy") == "" {
		t.Fatalf("security/cache headers=%v", response.Header())
	}

	cached := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/config/public/assets/guide?v=guide-1", nil)
	request.SetPathValue("key", "guide")
	request.Header.Set("If-None-Match", `"abc123"`)
	assets.bodyRead = false
	handler.ServeHTTP(cached, request)
	if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 || assets.bodyRead {
		t.Fatalf("status=%d body=%q body_read=%v", cached.Code, cached.Body.String(), assets.bodyRead)
	}
}

func TestPublicConfigAssetRejectsUnknownKeyAndStaleVersion(t *testing.T) {
	assets := &fakePublicConfigAssets{config: bladeauth.PublicConfig{
		Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"logo_url": {ID: "logo-current"}},
	}}
	handler := NewPublicConfigHandler(assets).AssetHandler()
	unknown := publicConfigAssetRequest(handler, "unknown", "")
	if unknown.Code != http.StatusNotFound || assets.openedID != "" {
		t.Fatalf("unknown status=%d opened_id=%q", unknown.Code, assets.openedID)
	}
	stale := publicConfigAssetRequest(handler, "logo_url", "?v=logo-old")
	if stale.Code != http.StatusNotFound || assets.openedID != "" || stale.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("stale status=%d opened_id=%q headers=%v", stale.Code, assets.openedID, stale.Header())
	}
}

func TestPublicConfigAssetStreamsKnownSizeWithoutBufferingWholeAsset(t *testing.T) {
	assets := &fakePublicConfigAssets{
		config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"archive": {ID: "archive-large"}}},
		body:   bytes.Repeat([]byte("x"), 2<<20),
		meta:   bladeauth.AssetMeta{ContentType: "application/zip", Size: 2 << 20},
	}
	response := &streamingPublicConfigResponse{header: make(http.Header)}
	request := httptest.NewRequest(http.MethodGet, "/api/config/public/assets/archive?v=archive-large", nil)
	request.SetPathValue("key", "archive")
	NewPublicConfigHandler(assets).AssetHandler().ServeHTTP(response, request)
	if response.status != http.StatusOK || response.writes < 2 || response.bytes != 2<<20 {
		t.Fatalf("status=%d writes=%d bytes=%d", response.status, response.writes, response.bytes)
	}
}

func TestPublicConfigAssetBoundsConcurrentStreams(t *testing.T) {
	entered := make(chan struct{}, publicConfigAssetStreams)
	release := make(chan struct{})
	assets := &blockingPublicConfigAssets{entered: entered, release: release}
	configHandler := NewPublicConfigHandler(assets)
	if _, err := configHandler.publicConfig(context.Background()); err != nil {
		t.Fatal(err)
	}
	handler := configHandler.AssetHandler()
	done := make(chan struct{}, publicConfigAssetStreams)

	for range publicConfigAssetStreams {
		go func() {
			publicConfigAssetRequest(handler, "logo_url", "")
			done <- struct{}{}
		}()
	}
	for range publicConfigAssetStreams {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			close(release)
			t.Fatal("public config asset stream did not start")
		}
	}

	overflow := publicConfigAssetRequest(handler, "logo_url", "")
	if overflow.Code != http.StatusTooManyRequests || overflow.Header().Get("Retry-After") != "1" {
		t.Fatalf("status=%d headers=%v body=%s", overflow.Code, overflow.Header(), overflow.Body.String())
	}
	close(release)
	for range publicConfigAssetStreams {
		<-done
	}
}

type blockingPublicConfigAssets struct {
	entered chan<- struct{}
	release <-chan struct{}
}

func (*blockingPublicConfigAssets) PublicConfig(context.Context, string) (bladeauth.PublicConfig, error) {
	return bladeauth.PublicConfig{
		Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"logo_url": {ID: "logo"}},
	}, nil
}

func (a *blockingPublicConfigAssets) Open(context.Context, string) (io.ReadCloser, bladeauth.AssetMeta, error) {
	return &blockingPublicConfigBody{entered: a.entered, release: a.release}, bladeauth.AssetMeta{
		ContentType: "image/png", Size: 1,
	}, nil
}

type blockingPublicConfigBody struct {
	entered chan<- struct{}
	release <-chan struct{}
	once    sync.Once
}

func (b *blockingPublicConfigBody) Read([]byte) (int, error) {
	b.once.Do(func() { b.entered <- struct{}{} })
	<-b.release
	return 0, io.EOF
}

func (*blockingPublicConfigBody) Close() error { return nil }

func TestPublicConfigAssetSetsWriteDeadline(t *testing.T) {
	assets := &fakePublicConfigAssets{
		config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"logo_url": {ID: "logo"}}},
		body:   []byte("x"), meta: bladeauth.AssetMeta{ContentType: "image/png", Size: 1},
	}
	response := &deadlinePublicConfigResponse{ResponseRecorder: httptest.NewRecorder()}
	request := httptest.NewRequest(http.MethodGet, "/api/config/public/assets/logo_url", nil)
	request.SetPathValue("key", "logo_url")
	NewPublicConfigHandler(assets).AssetHandler().ServeHTTP(response, request)
	if len(response.deadlines) != 2 || response.deadlines[0].IsZero() || !response.deadlines[1].IsZero() || time.Until(response.deadlines[0]) > publicConfigAssetWriteTimeout {
		t.Fatalf("write deadlines=%v", response.deadlines)
	}
}

func TestPublicConfigAssetBoundsUpstreamOpenAndRead(t *testing.T) {
	for _, blockAt := range []string{"open", "read"} {
		t.Run(blockAt, func(t *testing.T) {
			assets := &deadlinePublicConfigAssets{blockAt: blockAt}
			handler := NewPublicConfigHandler(assets)
			handler.assetTimeout = 0
			response := publicConfigAssetRequest(handler.AssetHandler(), "logo_url", "")
			if blockAt == "open" && response.Code != http.StatusBadGateway {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			if err := <-assets.expired; !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("upstream context error=%v", err)
			}
			if len(handler.streamSlots) != 0 {
				t.Fatalf("stream slot was not released")
			}
		})
	}
}

type deadlinePublicConfigAssets struct {
	blockAt string
	expired chan error
}

func (a *deadlinePublicConfigAssets) PublicConfig(context.Context, string) (bladeauth.PublicConfig, error) {
	if a.expired == nil {
		a.expired = make(chan error, 1)
	}
	return bladeauth.PublicConfig{
		Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"logo_url": {ID: "logo"}},
	}, nil
}

func (a *deadlinePublicConfigAssets) Open(ctx context.Context, _ string) (io.ReadCloser, bladeauth.AssetMeta, error) {
	if a.blockAt == "open" {
		<-ctx.Done()
		a.expired <- ctx.Err()
		return nil, bladeauth.AssetMeta{}, ctx.Err()
	}
	return &deadlinePublicConfigBody{ctx: ctx, expired: a.expired}, bladeauth.AssetMeta{
		ContentType: "image/png", Size: 1,
	}, nil
}

type deadlinePublicConfigBody struct {
	ctx     context.Context
	expired chan<- error
}

func (b *deadlinePublicConfigBody) Read([]byte) (int, error) {
	<-b.ctx.Done()
	b.expired <- b.ctx.Err()
	return 0, b.ctx.Err()
}

func (*deadlinePublicConfigBody) Close() error { return nil }

type deadlinePublicConfigResponse struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (w *deadlinePublicConfigResponse) SetWriteDeadline(deadline time.Time) error {
	w.deadlines = append(w.deadlines, deadline)
	return nil
}

type streamingPublicConfigResponse struct {
	header http.Header
	status int
	writes int
	bytes  int
}

func (w *streamingPublicConfigResponse) Header() http.Header    { return w.header }
func (w *streamingPublicConfigResponse) WriteHeader(status int) { w.status = status }
func (w *streamingPublicConfigResponse) Write(value []byte) (int, error) {
	w.writes++
	w.bytes += len(value)
	return len(value), nil
}

func TestPublicConfigAssetRejectsInvalidAssets(t *testing.T) {
	tests := []struct {
		name   string
		assets *fakePublicConfigAssets
		status int
	}{
		{"local", &fakePublicConfigAssets{config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"asset": {URL: "/images/logo.png"}}}}, http.StatusNotFound},
		{"forbidden", &fakePublicConfigAssets{config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"asset": {ID: "asset"}}}, openErr: bladeauth.ErrAssetForbidden}, http.StatusServiceUnavailable},
		{"unknown-size", &fakePublicConfigAssets{config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"asset": {ID: "asset"}}}, body: []byte("value"), meta: bladeauth.AssetMeta{ContentType: "text/plain"}}, http.StatusBadGateway},
		{"large", &fakePublicConfigAssets{config: bladeauth.PublicConfig{Version: 1, Values: map[string]any{}, Assets: map[string]bladeauth.PublicAssetRef{"asset": {ID: "asset"}}}, meta: bladeauth.AssetMeta{ContentType: "application/pdf", Size: maxPublicConfigAsset + 1}}, http.StatusRequestEntityTooLarge},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response := publicConfigAssetRequest(NewPublicConfigHandler(test.assets).AssetHandler(), "asset", "")
			if response.Code != test.status {
				t.Fatalf("status=%d want=%d body=%s", response.Code, test.status, response.Body.String())
			}
		})
	}
}
