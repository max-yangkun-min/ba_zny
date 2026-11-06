package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type packResponse struct {
	header http.Header
	body   bytes.Buffer
	status int
}

func (w *packResponse) Header() http.Header { return w.header }
func (w *packResponse) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}
func (w *packResponse) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.body.Write(b)
}

// Retained resources are still prepared by Python. Composition and storage stay
// in Go; no extra query or synchronous IO is added to Python's event loop.
func packPrepareHandler(next http.Handler, store *pack.Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/runner/prepare" && r.URL.Path != "/internal/runner/child-spec" {
			next.ServeHTTP(w, r)
			return
		}
		raw, e := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		if e != nil {
			writeSearchProblem(w, 400, "运行准备参数错误")
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		var in struct {
			UserID  string `json:"user_id"`
			Section string `json:"section"`
		}
		if json.Unmarshal(raw, &in) != nil {
			writeSearchProblem(w, 400, "运行准备参数错误")
			return
		}
		// This layer composes JSON before returning it to the runner. Do not
		// forward its gzip preference to the retained Python response.
		r.Header.Set("Accept-Encoding", "identity")
		response := &packResponse{header: make(http.Header)}
		next.ServeHTTP(response, r)
		if response.status == 200 && (in.Section == "" || in.Section == "all" || in.Section == "hooks" || in.Section == "context") {
			var value map[string]json.RawMessage
			if e = json.Unmarshal(response.body.Bytes(), &value); e == nil {
				var spec struct {
					StartReason string `json:"start_reason"`
				}
				_ = json.Unmarshal(value["spec"], &spec)
				if spec.StartReason != "manual-compaction" {
					var p pack.Profile
					p, e = store.Profile(r.Context(), in.UserID)
					if e == nil {
						e = composePackPreparation(value, p)
					}
				}
				if e == nil {
					response.body.Reset()
					e = json.NewEncoder(&response.body).Encode(value)
				}
			}
			if e != nil {
				writeSearchProblem(w, 503, "百变清单暂时不可用")
				return
			}
		}
		for k, vs := range response.header {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
		w.Header().Del("Content-Length")
		if response.status != 0 {
			w.WriteHeader(response.status)
		}
		_, _ = w.Write(response.body.Bytes())
	})
}

// Root and child transports use different envelope fields for the same standard
// Context contribution. Keep package composition here rather than in each
// execution path, and leave frozen continuations as returned from history.
func composePackPreparation(value map[string]json.RawMessage, profile pack.Profile) error {
	if raw, ok := value["configs"]; ok {
		var configs []json.RawMessage
		if err := json.Unmarshal(raw, &configs); err != nil {
			return err
		}
		for _, hook := range profile.Agent.Hooks {
			b, _ := json.Marshal(hook)
			configs = append(configs, b)
		}
		value["configs"], _ = json.Marshal(configs)
	}
	var frozen bool
	if raw, ok := value["contexts_frozen"]; ok {
		if err := json.Unmarshal(raw, &frozen); err != nil {
			return err
		}
	}
	if frozen {
		return nil
	}
	for _, field := range []string{"atoms", "context_atoms"} {
		raw, ok := value[field]
		if !ok {
			continue
		}
		var atoms []serverapi.Atom
		if err := json.Unmarshal(raw, &atoms); err != nil {
			return err
		}
		atoms = append(slices.DeleteFunc(atoms, func(a serverapi.Atom) bool { return a.Name == "pack_persona" }), packPersonaAtom(profile.Agent.Persona))
		value[field], _ = json.Marshal(atoms)
	}
	return nil
}

func packPersonaAtom(personas []pack.Persona) serverapi.Atom {
	atom := serverapi.Atom{Name: "pack_persona", Order: 650, Status: "absent", UpdateFormat: "diff", InjectionPolicy: "refresh"}
	if len(personas) == 0 {
		return atom
	}
	var text strings.Builder
	for _, persona := range personas {
		text.WriteString("## " + persona.Pack + "\n" + persona.Text + "\n\n")
	}
	content := text.String()
	sum := sha256.Sum256([]byte(content))
	version := hex.EncodeToString(sum[:])
	atom.Status = "present"
	atom.Value = &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "runtime-context", "key": "pack_persona", "form": "diff", "version": version}, Display: map[string]any{"title": "百变包说明"}}
	return atom
}
