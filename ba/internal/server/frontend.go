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

const indexPath = "index.html"

const frontendHTMLCacheControl = "no-store"

// FrontendHandler serves the application shell for unresolved deep links. Real
// assets and the root document keep their current owners, because nginx answers
// them from disk before this handler is ever reached.
type FrontendHandler struct {
	distDir   string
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
	w.Header().Set("ETag", fileETag(info))
	http.ServeContent(w, r, indexPath, info.ModTime(), file)
}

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
