package server

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
)

// The API surface is owned by two servers during the migration, so the document
// needs both route tables. Go's lives in this package; Python's is exported at
// build time (scripts/export_python_routes.py) and embedded here rather than
// fetched at startup, which keeps a gateway replica from depending on a Python
// replica being up just to answer `/openapi.json`.
//
//go:embed python_routes.json
var pythonRoutesJSON []byte

const openAPIVersion = "3.1.0"

const openAPITitle = "Blade Agent Server"

type pythonRouteExport struct {
	Routes map[string][]string `json:"routes"`
	// Schemas is FastAPI's `components.schemas`: the request/response models it
	// derived from Python handlers. They are the only typed contract this repo
	// has, so dropping them would make /docs unable to build a request body.
	Schemas map[string]json.RawMessage `json:"schemas"`
	// Operations are FastAPI's own operation objects (parameters, requestBody,
	// responses). Exporting the models without them leaves orphan `$ref`s and
	// strips request bodies from every Python endpoint, so the merged document
	// reuses them verbatim for the paths Go has not taken over.
	Operations map[string]map[string]json.RawMessage `json:"operations"`
}

var (
	pythonExportOnce sync.Once
	pythonExport     pythonRouteExport
	pythonExportErr  error
)

func loadPythonExport() (pythonRouteExport, error) {
	pythonExportOnce.Do(func() {
		if err := json.Unmarshal(pythonRoutesJSON, &pythonExport); err != nil {
			pythonExportErr = fmt.Errorf("parse embedded python route export: %w", err)
		}
	})
	return pythonExport, pythonExportErr
}

// apiDocumentOptions carries the runtime switches that decide what this
// deployment actually answers. They are read per request, not frozen at build
// time: `BLADE_PUBLIC_SHARING` decides at startup whether the sharing routes
// are registered, so a build-time snapshot could not describe the deployment.
type apiDocumentOptions struct {
	publicSharing bool
}

// openAPIRoutes lists the Go routes that belong in the document: not the ones
// the nginx template owns outright (SPA shell, embedded transport), not the
// internal ones (`/metrics`), and not the sharing routes while sharing is off.
func openAPIRoutes(publicSharing bool) []route {
	merged := mergedNginxRoutes()
	kept := make([]route, 0, len(merged))
	for _, candidate := range merged {
		if candidate.templateOwned || candidate.internal || candidate.path == publicEndpointsPath {
			continue
		}
		if candidate.publicSharing && !publicSharing {
			continue
		}
		kept = append(kept, candidate)
	}
	return kept
}

// openAPIPath converts `{param}` and `{param...}` route patterns into the
// OpenAPI spelling. A final catch-all becomes a single `param` segment: the
// document describes the shape callers can rely on, not the matching rules of
// this server. A literal suffix such as `{name}:activation` is part of the URL
// and is preserved.
func openAPIPath(pattern string) (string, []string) {
	parts := splitPath(pattern)
	params := make([]string, 0, len(parts))
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		name, suffix, ok := routeParameter(part)
		if !ok {
			out = append(out, part)
			continue
		}
		name = strings.TrimSuffix(name, "...")
		params = append(params, name)
		out = append(out, "{"+name+"}"+suffix)
	}
	return "/" + strings.Join(out, "/"), params
}

var cachedAPIDocument = [2]func() ([]byte, error){
	sync.OnceValues(func() ([]byte, error) { return buildAPIDocument(apiDocumentOptions{}) }),
	sync.OnceValues(func() ([]byte, error) { return buildAPIDocument(apiDocumentOptions{publicSharing: true}) }),
}

func APIDocument(options apiDocumentOptions) ([]byte, error) {
	if options.publicSharing {
		return cachedAPIDocument[1]()
	}
	return cachedAPIDocument[0]()
}

func buildAPIDocument(options apiDocumentOptions) ([]byte, error) {
	python, err := loadPythonExport()
	if err != nil {
		return nil, err
	}

	paths := make(map[string]map[string]any)
	add := func(rawPath string, methods []string, source string) {
		path, params := openAPIPath(rawPath)
		operations, ok := paths[path]
		if !ok {
			operations = make(map[string]any, len(methods))
			paths[path] = operations
		}
		for _, method := range methods {
			if method == http.MethodHead {
				// OpenAPI has no HEAD object; GET already implies it.
				continue
			}
			key := strings.ToLower(method)
			if _, exists := operations[key]; exists {
				// Go owns this path method; the Python export is the fallback for
				// whatever Go has not taken over yet.
				continue
			}
			operations[key] = openAPIOperation(rawPath, method, params, source)
		}
	}

	for _, candidate := range openAPIRoutes(options.publicSharing) {
		add(candidate.path, candidate.methods, "go")
	}
	// The export registers sharing routes so their typed declarations exist; the
	// runtime switch still decides whether they are published. Match against the
	// route table's own publicSharing entries rather than a substring: sharing
	// also owns `/api/share/{token}`, and `/api/sessions/{id}/share-file` is a
	// different feature that stays available.
	sharingPath := isPublicSharingPath
	pythonPaths := make([]string, 0, len(python.Routes))
	for path := range python.Routes {
		if !options.publicSharing && sharingPath(path) {
			continue
		}
		pythonPaths = append(pythonPaths, path)
	}
	sort.Strings(pythonPaths)
	for _, path := range pythonPaths {
		add(path, python.Routes[path], "python")
	}
	// FastAPI's operation objects carry the query parameters, request bodies and
	// typed responses its models are referenced from. Without them every Python
	// endpoint degrades to a path with an untyped 200.
	for path, operations := range python.Operations {
		if !options.publicSharing && sharingPath(path) {
			continue
		}
		normalized, _ := openAPIPath(path)
		entries, ok := paths[normalized]
		if !ok {
			continue
		}
		for method, raw := range operations {
			source := "python"
			if existing, ok := entries[method].(map[string]any); ok {
				// The operation still wins when Go owns the method: `go_schema.py`
				// declares Go's query parameters and response models precisely so
				// the document keeps them. Only the ownership tag differs.
				if existing["x-served-by"] == "go" {
					source = "go"
				}
			}
			var operation map[string]any
			if err := json.Unmarshal(raw, &operation); err != nil {
				return nil, fmt.Errorf("decode python operation %s %s: %w", method, path, err)
			}
			operation["x-served-by"] = source
			entries[method] = operation
		}
	}

	tags := make([]string, 0)
	seen := map[string]bool{}
	for _, operations := range paths {
		for _, operation := range operations {
			entry, ok := operation.(map[string]any)
			if !ok {
				continue
			}
			// Go operations carry []string; Python operations come back from JSON
			// unmarshalling as []any, so accept both.
			for _, tag := range operationTags(entry) {
				if !seen[tag] {
					seen[tag] = true
					tags = append(tags, tag)
				}
			}
		}
	}
	sort.Strings(tags)
	tagObjects := make([]map[string]string, 0, len(tags))
	for _, tag := range tags {
		tagObjects = append(tagObjects, map[string]string{"name": tag})
	}

	document := map[string]any{
		"openapi": openAPIVersion,
		"info": map[string]string{
			"title":   openAPITitle,
			"version": "1",
			"description": "这份文档由网关在请求时生成，描述本次部署实际可达的接口：Go 应答的路径取自它的路由表，" +
				"Python 仍应答的路径取自构建期嵌入的路由导出。公开分享等启动期开关会改变这里的内容，" +
				"所以它不是构建期快照。请求与响应模型来自 FastAPI；Go 路由尚未绑定类型，只有路径与方法。",
		},
		"tags":  tagObjects,
		"paths": paths,
	}
	if len(python.Schemas) > 0 {
		document["components"] = map[string]any{"schemas": python.Schemas}
	}
	return json.MarshalIndent(document, "", "  ")
}

// openAPIOperation renders one path/method pair. `tags` comes from the first
// path segment so the Swagger UI groups the API the way callers think about it.
func openAPIOperation(rawPath, method string, params []string, source string) map[string]any {
	operation := map[string]any{
		"operationId": operationID(rawPath, method),
		"summary":     method + " " + rawPath,
		"tags":        []string{openAPITag(rawPath)},
		"x-served-by": source,
		"responses": map[string]any{
			"200":     map[string]string{"description": "OK"},
			"default": map[string]string{"description": "错误响应；具体状态码由该处理函数决定"},
		},
	}
	switch rawPath {
	case browserWSPath:
		operation["description"] = "WebSocket。连接后 10 秒内发送含 type=auth、token、client_id 的 JSON 消息。认证成功后服务端返回 auth_ok。"
	case daemonWSPath:
		operation["description"] = "Daemon WebSocket。使用设备 key 查询参数或 Authorization Bearer API key 鉴权。machine_id 查询参数用于注册设备。"
		operation["parameters"] = []map[string]any{
			{"name": "key", "in": "query", "required": false, "schema": map[string]string{"type": "string"}},
			{"name": "machine_id", "in": "query", "required": true, "schema": map[string]string{"type": "string"}},
		}
	case daemonTerminalPath:
		operation["description"] = "设备终端 WebSocket。认证后接收快照和终端事件，并可发送输入和窗口大小。"
	}
	if rawPath == browserWSPath || rawPath == daemonWSPath || rawPath == daemonTerminalPath {
		operation["responses"] = map[string]any{
			"101": map[string]string{"description": "Switching Protocols"},
			"400": map[string]string{"description": "WebSocket upgrade required"},
			"403": map[string]string{"description": "WebSocket access denied"},
		}
	}
	if len(params) > 0 {
		parameters := make([]map[string]any, 0, len(params))
		for _, name := range params {
			parameters = append(parameters, map[string]any{
				"name":     name,
				"in":       "path",
				"required": true,
				"schema":   map[string]string{"type": "string"},
			})
		}
		operation["parameters"] = parameters
	}
	return operation
}

func operationTags(entry map[string]any) []string {
	switch tags := entry["tags"].(type) {
	case []string:
		return tags
	case []any:
		out := make([]string, 0, len(tags))
		for _, tag := range tags {
			if name, ok := tag.(string); ok {
				out = append(out, name)
			}
		}
		return out
	default:
		return nil
	}
}

func openAPITag(path string) string {
	segments := splitPath(path)
	if len(segments) < 2 || segments[0] != "api" {
		return "api"
	}
	return segments[1]
}

// operationID keeps names stable across regeneration so client generators do
// not produce a fresh diff on every build.
func operationID(rawPath, method string) string {
	name := strings.Trim(rawPath, "/")
	replacer := strings.NewReplacer("/", "_", "{", "", "}", "", "...", "", "-", "_", ".", "_", ":", "_")
	name = replacer.Replace(name)
	if name == "" {
		name = "root"
	}
	return strings.ToLower(method) + "_" + name
}

func newAPIDocumentHandler(publicSharing bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := APIDocument(apiDocumentOptions{publicSharing: publicSharing})
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"detail":"API 文档生成失败"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		// The document changes with deployment switches, so it must not be
		// cached across a restart.
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(body)
	})
}
