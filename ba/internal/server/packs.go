package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

const stylesPath = "/api/styles"
const styleSelectPath = "/api/styles/{name}/select"
const styleFilesPath = "/api/styles/{name}/files/{path...}"
const profilePath = "/api/profile"
const packsPath = "/api/packs"
const memberMiniappPath = "/api/me/miniapps/{name}/hidden"
const packFilesPath = "/api/packs/{name}/files/{path...}"

type packHandler struct {
	store  *pack.Store
	auth   *auth.Client
	notify func(context.Context, string, string, any) error
}

func (h *packHandler) changed(ctx context.Context, user string, p pack.Profile) {
	if h.notify != nil {
		if e := h.notify(ctx, "profile:changed", "user:"+user, map[string]string{"version": p.Version}); e != nil {
			log.Printf("profile notification failed: %v", e)
		}
	}
}
func (h *packHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(h.auth, http.HandlerFunc(h.serve)).ServeHTTP(w, r)
}
func (h *packHandler) serve(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	w.Header().Set("Cache-Control", "no-store")
	var p pack.Profile
	var e error
	switch {
	case r.URL.Path == stylesPath:
		var list pack.StyleList
		list, e = h.store.ListStyles(r.Context(), user)
		if e == nil {
			writeSearchJSON(w, 200, list)
			return
		}
	case r.URL.Path == stylesPath+"/reset":
		p, e = h.store.Reset(r.Context(), user)
	case strings.HasPrefix(r.URL.Path, stylesPath+"/") && r.PathValue("path") == "":
		p, e = h.store.SelectStyle(r.Context(), user, r.PathValue("name"))
	case r.URL.Path == profilePath:
		p, e = h.store.Profile(r.Context(), user)
	case r.URL.Path == packsPath && r.Method == http.MethodGet:
		var items []pack.Package
		items, e = h.store.List(r.Context(), user)
		if e == nil {
			writeSearchJSON(w, 200, map[string]any{"items": items})
			return
		}
	case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/api/me/miniapps/"):
		var in struct {
			Hidden *bool `json:"hidden"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
		dec.DisallowUnknownFields()
		if e = dec.Decode(&in); e == nil {
			if in.Hidden == nil || dec.Decode(new(any)) != io.EOF {
				e = fmt.Errorf("请指定小程序是否隐藏")
			} else {
				p, e = h.store.SetMiniappHidden(r.Context(), user, r.PathValue("name"), *in.Hidden)
			}
		}
	case r.URL.Path == packsPath+"/layout":
		var in struct {
			Ops []pack.Operation `json:"ops"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, pack.MaxPackageBytes))
		dec.DisallowUnknownFields()
		if e = dec.Decode(&in); e == nil && dec.Decode(new(any)) != io.EOF {
			e = fmt.Errorf("界面调整参数格式错误")
		}
		if e == nil {
			p, e = h.store.ApplyLayout(r.Context(), user, in.Ops)
		}
	case r.URL.Path == packsPath+"/reset":
		p, e = h.store.RestoreLayout(r.Context(), user)
	case r.PathValue("path") != "":
		var content string
		if strings.HasPrefix(r.URL.Path, stylesPath+"/") {
			content, e = h.store.StyleFile(r.Context(), r.PathValue("name"), r.PathValue("path"))
		} else {
			content, e = h.store.File(r.Context(), user, r.PathValue("name"), r.PathValue("path"))
		}
		if e == nil {
			filePath := r.PathValue("path")
			if strings.EqualFold(path.Ext(filePath), ".svg") {
				w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.Header().Set("Content-Type", "image/svg+xml")
				_, _ = w.Write([]byte(content))
				return
			}
		}
		if e == nil {
			w.Header().Set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; frame-ancestors 'self'")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			if contentType := mime.TypeByExtension(path.Ext(r.PathValue("path"))); contentType != "" {
				w.Header().Set("Content-Type", contentType)
			}
			_, _ = w.Write([]byte(content))
			return
		}
	default:
		writeSearchProblem(w, 404, "百变包操作不存在")
		return
	}
	if e != nil {
		status := 400
		if errors.Is(e, pack.ErrNotFound) {
			status = 404
		}
		if errors.Is(e, pack.ErrConflict) || errors.Is(e, pack.ErrStyleLocked) {
			status = 409
		}
		writeSearchProblem(w, status, e.Error())
		return
	}
	if r.Method != http.MethodGet {
		h.changed(r.Context(), user, p)
	}
	writeSearchJSON(w, 200, p)
}
