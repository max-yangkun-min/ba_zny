package server

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

const unitPath = "/api/admin/unit"
const adminStylesPath = "/api/admin/styles"
const adminMiniappsPath = "/api/admin/miniapps"
const adminMiniappPath = adminMiniappsPath + "/{name}"
const adminStylePath = adminStylesPath + "/{name}"

var unitRoutes = []route{
	{path: adminMiniappsPath, methods: []string{http.MethodPost}},
	{path: adminMiniappPath, methods: []string{http.MethodDelete}},
	{path: adminStylesPath, methods: []string{http.MethodPost}},
	{path: adminStylePath, methods: []string{http.MethodDelete}},
	{path: unitPath, methods: []string{http.MethodGet, http.MethodPatch}},
	{path: unitPath + "/export", methods: []string{http.MethodGet}},
	{path: unitPath + "/import", methods: []string{http.MethodPost}},
	{path: unitPath + "/resume", methods: []string{http.MethodPost}},
	{path: unitPath + "/pause", methods: []string{http.MethodPost}},
}

func bindUnitRoutes(table []route, h *unitHandler) {
	for i := range table {
		for _, r := range unitRoutes {
			if table[i].path == r.path {
				table[i].handler = h
				break
			}
		}
	}
}

type unitHandler struct {
	store            *pack.Store
	auth             *auth.Client
	admin            *sessionConsoleHandler
	broadcast        func(context.Context, string, any) error
	brandSettingsURL string
}

func (h *unitHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(h.auth, http.HandlerFunc(h.serve)).ServeHTTP(w, r)
}

func (h *unitHandler) serve(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	w.Header().Set("Cache-Control", "no-store")
	allowed, err := h.canManageUnit(ctx, r)
	if err != nil || !allowed {
		if err != nil {
			log.Printf("unit management authorization failed: %v", err)
		}
		writeSearchProblem(w, http.StatusForbidden, "需要管理员权限")
		return
	}

	if r.Method == http.MethodGet {
		var out any
		if r.URL.Path == unitPath+"/export" {
			out, err = h.store.ExportUnit(ctx)
			if err == nil {
				writeUserJSON(w, http.StatusOK, out)
				return
			}
		} else {
			user, _ := auth.UserIDFromContext(ctx)
			state, readErr := h.store.UnitOverview(ctx, user)
			out, err = struct {
				pack.UnitOverview
				BrandSettingsURL string `json:"brand_settings_url,omitempty"`
			}{state, h.brandSettingsURL}, readErr
		}
		if err != nil {
			writeUnitError(w, err)
		} else {
			writeSearchJSON(w, http.StatusOK, out)
		}
		return
	}

	changed := true
	switch {
	case r.URL.Path == unitPath && r.Method == http.MethodPatch:
		var raw json.RawMessage
		var fields map[string]json.RawMessage
		if err = decodeUnitInput(w, r, &raw); err == nil {
			err = pack.ValidateManifestKeys(raw)
		}
		if err == nil {
			err = json.Unmarshal(raw, &fields)
		}
		if err == nil {
			err = h.store.PatchUnit(ctx, strings.Trim(r.Header.Get("If-Match"), `"`), fields)
		}
	case (r.URL.Path == adminStylesPath || r.URL.Path == adminMiniappsPath) && r.Method == http.MethodPost:
		var raw json.RawMessage
		var in pack.PackageInput
		if err = decodeUnitInput(w, r, &raw); err == nil {
			in, err = pack.DecodePackageInput(raw)
		}
		if err == nil {
			if r.URL.Query().Get("dry_run") == "1" {
				var preview any
				if r.URL.Path == adminMiniappsPath {
					preview, err = h.store.PreviewMiniapp(r.Context(), in)
				} else {
					preview, err = h.store.PreviewStyle(ctx, in)
				}
				if err == nil {
					writeSearchJSON(w, http.StatusOK, preview)
					return
				}
			} else {
				kind := "style"
				if r.URL.Path == adminMiniappsPath {
					kind = "miniapp"
				}
				err = h.store.SavePlatform(ctx, kind, in.Manifest, in.Files)
			}
		}
	case r.PathValue("name") != "" && r.Method == http.MethodDelete:
		if strings.HasPrefix(r.URL.Path, adminMiniappsPath+"/") {
			err = h.store.RemoveMiniapp(ctx, r.PathValue("name"))
		} else {
			err = h.store.RemoveStyle(ctx, r.PathValue("name"))
		}
	case r.URL.Path == unitPath+"/import":
		var raw json.RawMessage
		var in pack.UnitDelivery
		if err = decodeUnitInput(w, r, &raw); err == nil {
			in, err = pack.DecodeUnitDelivery(raw)
		}
		if err == nil {
			dryRun := r.URL.Query().Get("dry_run") == "1"
			var preview pack.UnitImportPreview
			preview, err = h.store.ImportUnit(ctx, in, dryRun)
			if err == nil && dryRun {
				writeSearchJSON(w, http.StatusOK, preview)
				return
			}
		}
	case r.URL.Path == unitPath+"/resume" || r.URL.Path == unitPath+"/pause":
		changed, err = h.store.SetUnitPaused(ctx, r.URL.Path == unitPath+"/pause")
	default:
		writeSearchProblem(w, http.StatusNotFound, "单位包操作不存在")
		return
	}

	if err != nil {
		writeUnitError(w, err)
		return
	}
	if changed && h.broadcast != nil {
		notifyCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancel()
		event := map[string]string{"scope": "unit"}
		if id := r.Header.Get("X-Blade-Unit-Change-Origin"); len(id) == 32 {
			if _, err := hex.DecodeString(id); err == nil {
				event["unit_change_origin"] = id
			}
		}
		if err := h.broadcast(notifyCtx, "profile:changed", event); err != nil {
			log.Printf("unit profile notification failed: %v", err)
		}
	}
	writeSearchJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func decodeUnitInput(w http.ResponseWriter, r *http.Request, out any) error {
	// Allow JSON escaping and several skin packages in a delivery file. Parse
	// enforces the per-package size limit.
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, pack.MaxUnitImportBytes))
	if err := dec.Decode(out); err != nil {
		return fmt.Errorf("单位定制文件无法读取: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return fmt.Errorf("单位定制文件只能包含一份 JSON 数据")
	}
	return nil
}

func writeUnitError(w http.ResponseWriter, err error) {
	status := http.StatusBadRequest
	switch {
	case errors.Is(err, pack.ErrNotFound):
		status = http.StatusNotFound
	case errors.Is(err, pack.ErrUnitChanged), errors.Is(err, pack.ErrConflict):
		status = http.StatusConflict
	}
	writeSearchProblem(w, status, err.Error())
}

func brandSettingsURL(publicEndpoint string) string {
	u, err := url.Parse(publicEndpoint)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	u.RawQuery, u.Fragment = "", ""
	return u.JoinPath("config", "settings").String()
}
