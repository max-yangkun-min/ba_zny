package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/packrecords"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
)

const packSimulatedRecordsPath = "/api/packs/{name}/simulated-records/{collection}"

const packRecordsPath = "/api/packs/{name}/records/{collection}"
const packRecordPath = "/api/packs/{name}/records/{collection}/{record}"

type packRecordHandler struct {
	store  packrecords.Store
	auth   *auth.Client
	notify func(context.Context, string, string, any) error
}

func (h *packRecordHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	auth.RequireAuthenticated(h.auth, http.HandlerFunc(h.serve)).ServeHTTP(w, r)
}
func (h *packRecordHandler) serve(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	name, collection := r.PathValue("name"), r.PathValue("collection")
	var output any
	var err error
	changed := false
	switch r.Method {
	case http.MethodGet:
		limit, offset := 100, 0
		if value := r.URL.Query().Get("limit"); value != "" {
			limit, err = strconv.Atoi(value)
		}
		if err == nil {
			if value := r.URL.Query().Get("offset"); value != "" {
				offset, err = strconv.Atoi(value)
			}
		}
		if err == nil {
			var items []packrecords.Record
			items, err = h.store.Query(r.Context(), user, name, collection, json.RawMessage(r.URL.Query().Get("filter")), limit, offset)
			output = map[string]any{"items": items}
		}
	case http.MethodPost:
		var in struct {
			ID   string          `json:"id"`
			Data json.RawMessage `json:"data"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2*packrecords.MaxRecordBytes))
		decoder.DisallowUnknownFields()
		if err = decoder.Decode(&in); err == nil {
			output, changed, err = h.store.Upsert(r.Context(), user, name, collection, in.ID, in.Data)
		}
	case http.MethodDelete:
		if r.URL.Path == "/api/packs/"+name+"/simulated-records/"+collection {
			var count int
			count, err = h.store.ClearSimulated(r.Context(), user, name, collection)
			changed = count > 0
			output = map[string]int{"deleted": count}
		} else {
			changed, err = h.store.Delete(r.Context(), user, name, collection, r.PathValue("record"))
			output = map[string]bool{"deleted": changed}
		}
	}
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, packstate.ErrUnavailable) || errors.Is(err, packrecords.ErrCollection) {
			status = http.StatusNotFound
		}
		writeSearchProblem(w, status, err.Error())
		return
	}
	if changed && h.notify != nil {
		_ = h.notify(r.Context(), "pack:records_changed", "user:"+user, map[string]string{"pack": name, "collection": collection})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeSearchJSON(w, http.StatusOK, output)
}
