package packrecords

import (
	"context"
	"fmt"

	"github.com/blade-hq/blade-agent/ba/internal/host/lazytools"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
)

// Sources derives tool definitions from enabled manifests. The source itself
// fixes the pack and collection, so a discovered tool cannot redirect to another
// package by smuggling a name through its arguments.
func Sources(packages []pack.Package, schemas bool) []lazytools.Source {
	out := []lazytools.Source{}
	for _, p := range packages {
		if !p.Enabled {
			continue
		}
		for _, c := range p.Manifest.Collections {
			if !Segment(c.Name) {
				continue
			}
			id := "pack:" + p.Manifest.Name + "/" + c.Name
			fields := map[string]any{}
			for name, kind := range c.Fields {
				v := map[string]any{"type": kind}
				if kind == "date" || kind == "datetime" {
					v["type"] = "string"
					v["format"] = "date"
					if kind == "datetime" {
						v["format"] = "date-time"
					}
				}
				fields[name] = v
			}
			data := map[string]any{"type": "object", "properties": fields, "additionalProperties": false}
			schema := func(props map[string]any, required ...string) map[string]any {
				if required == nil {
					required = []string{}
				}
				return map[string]any{"type": "object", "properties": props, "required": required, "additionalProperties": false}
			}
			title := c.Title
			if title == "" {
				title = c.Name
			}
			tools := []lazytools.Tool{
				{Tool: lazytools.ID(id, "pack_records_query"), Description: fmt.Sprintf("Read %s in pack %s; optional exact-field filter and pagination", title, p.Manifest.Title), InputSchema: schema(map[string]any{"filter": data, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": 200}, "offset": map[string]any{"type": "integer", "minimum": 0}})},
				{Tool: lazytools.ID(id, "pack_records_upsert"), Description: fmt.Sprintf("Save a complete record in %s in pack %s; omit id to create a record", title, p.Manifest.Title), InputSchema: schema(map[string]any{"id": map[string]any{"type": "string"}, "data": data}, "data")},
				{Tool: lazytools.ID(id, "pack_records_delete"), Description: fmt.Sprintf("Delete a record from %s in pack %s", title, p.Manifest.Title), InputSchema: schema(map[string]any{"id": map[string]any{"type": "string", "minLength": 1}}, "id")},
			}
			source := lazytools.Source{ID: id, Description: p.Manifest.Title + "：" + title, Status: "可用", Tools: tools, ToolsVersion: lazytools.DefinitionVersion(tools)}
			if !schemas {
				source.Tools = nil
			}
			out = append(out, source)
		}
	}
	return out
}

func (s Store) Sources(ctx context.Context, user string, schemas bool) ([]lazytools.Source, error) {
	ps := s.Packs
	if ps == nil {
		ps = &pack.Store{DB: s.DB, Postgres: s.Postgres}
	}
	packages, err := ps.ActivePackages(ctx, user)
	if err != nil {
		return nil, err
	}
	return Sources(packages, schemas), nil
}
