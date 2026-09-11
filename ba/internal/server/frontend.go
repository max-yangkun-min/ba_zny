package server

import (
	"crypto/md5"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
)

// SPAFallbackPath is the route pattern for unresolved deep links. Client routes
// such as /chat/{session_id} have no file on disk, so the gateway answers them
// with the built index.html and lets the application route itself.
//
// The entry is registered in the ordinary route table rather than wired as a
// catch-all in the router. That keeps the route table the single source of
// truth and stops an unregistered Go path from answering HTML where a JSON 404
// is expected.
const SPAFallbackPath = "/{spa_path...}"

// indexPath is relative to the configured frontend directory. Only this file is
// served from Go; every real asset keeps its current owner.
const indexPath = "index.html"

// The app shell must never be cached. A cached document pins the previous build
// after an upgrade, and the hashed asset URLs inside it are then stale.
const frontendHTMLCacheControl = "no-store"

// FrontendHandler serves the application shell for unresolved deep links. Real
// assets, the root document, and the nginx try_files fast path keep their
// current owners, because those are already answered without entering a request
// loop.
type FrontendHandler struct {
	distDir string
	// available is resolved once at assembly. A build appearing or disappearing
	// later requires a restart, matching how the process treats its other
	// on-disk inputs.
	available bool
}

// NewFrontendHandler resolves the frontend directory at assembly time. When no
// build is present the handler reports itself unavailable, and the caller keeps
// the fallback on its previous owner instead of turning every page in the
// deployment into a 404.
func NewFrontendHandler(distDir string) *FrontendHandler {
	handler := &FrontendHandler{distDir: distDir}
	handler.available = handler.indexFile() != ""
	return handler
}

// Available reports whether a built index.html was found at assembly time.
func (h *FrontendHandler) Available() bool { return h.available }

func (h *FrontendHandler) indexFile() string {
	if h.distDir == "" {
		return ""
	}
	path := filepath.Join(h.distDir, indexPath)
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return ""
	}
	return path
}

// ServeHTTP writes the app shell with the same cache and validation semantics
// the Python implementation used, so a client revalidating after an upgrade
// still receives a fresh document.
func (h *FrontendHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := h.indexFile()
	if path == "" {
		writeFrontendUnavailable(w)
		return
	}
	file, err := os.Open(path)
	if err != nil {
		writeFrontendUnavailable(w)
		return
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		writeFrontendUnavailable(w)
		return
	}

	w.Header().Set("Cache-Control", frontendHTMLCacheControl)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// http.ServeContent answers If-Modified-Since from Last-Modified but has no
	// ETag, while the Python FileResponse this replaces emitted one. A client
	// that revalidates with If-None-Match would never be told 304 and would
	// re-download the shell on every navigation, so set the same etag Starlette
	// derived from the stat tuple.
	w.Header().Set("ETag", fileETag(info))
	// ServeContent owns Last-Modified, range handling and the conditional 304.
	// Because the headers above are already on the ResponseWriter, a 304 keeps
	// Cache-Control: no-store exactly like the Python response did.
	http.ServeContent(w, r, indexPath, info.ModTime(), file)
}

// fileETag reproduces Starlette's etag format: the md5 of the name, mtime and
// size, quoted, as 32 lowercase hex characters. Matching the format matters
// because a client may hold an ETag from either implementation across a deploy.
func fileETag(info os.FileInfo) string {
	digest := md5.Sum([]byte(fmt.Sprintf("%s-%d-%d", indexPath, info.ModTime().UnixNano(), info.Size())))
	return `"` + fmt.Sprintf("%x", digest) + `"`
}

func writeFrontendUnavailable(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusNotFound)
	_, _ = w.Write([]byte(`{"detail":"Frontend not available"}`))
}
