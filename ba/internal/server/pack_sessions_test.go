package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
)

func TestPackSessionCreateAndInteractiveRunner(t *testing.T) {
	for _, mode := range []string{"sqlite", "postgres"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			d, writes := dispatchFixtureDB(t, mode == "postgres")
			svc := eventFixture(t, d)
			svc.workspace = writes.Workspace
			var provisionedID, provisionedTitle string
			attempts := 0
			svc.create = func(ctx context.Context, user, sid, title string) error {
				attempts++
				if attempts == 1 {
					provisionedID, provisionedTitle = sid, title
					return errors.New("unexpected disconnect")
				}
				if attempts == 2 && (sid != provisionedID || title != provisionedTitle) {
					t.Fatalf("lost tag reservation: %s %s", sid, title)
				}
				_, err := svc.store.DB.ExecContext(ctx, svc.store.Bind(`INSERT INTO sessions(id,user_id,intent,status) VALUES(?,?,?,'created') ON CONFLICT (id) DO NOTHING`), sid, user, title)
				if err != nil {
					return err
				}
				if err := os.MkdirAll(filepath.Join(writes.Workspace, sid, "workspace"), 0700); err != nil {
					return err
				}
				return os.MkdirAll(filepath.Join(writes.Workspace, sid, ".blade", "history"), 0700)
			}
			readySessions := map[string]int{}
			svc.store.SessionReady = func(ctx context.Context, user, sid, name string) {
				if _, err := svc.store.OwnedSession(ctx, user, name, sid); err != nil {
					t.Fatal("ownership event preceded ready route", err)
				}
				readySessions[sid]++
			}
			creator := auth.RequireAuthenticated(svc.auth, http.HandlerFunc(svc.createSession))
			status := auth.RequireAuthenticated(svc.auth, http.HandlerFunc(svc.sessionStatus))
			create := func(body string, want int) string {
				t.Helper()
				r := call(t, creator, http.MethodPost, "/api/packs/cases/sessions", body, map[string]string{"name": "cases"})
				if r.Code != want {
					t.Fatal(r.Code, r.Body)
				}
				if want != 200 {
					return ""
				}
				var reply struct {
					ID string `json:"session_id"`
				}
				if err := json.Unmarshal(r.Body.Bytes(), &reply); err != nil || reply.ID == "" {
					t.Fatal(err, r.Body)
				}
				return reply.ID
			}
			if create(`{"tag":"case:1234"}`, 200) != "s1" || attempts != 0 {
				t.Fatal("existing route not reused")
			}
			create(`{"tag":"case:ABC","title":"案件资料"}`, 500)
			sid := create(`{"tag":"case:ABC","title":"旧请求重试"}`, 200)
			if again := create(`{"tag":"case:ABC"}`, 200); again != sid || attempts != 2 {
				t.Fatal("tag not idempotent", again, sid, attempts)
			}
			if private := create(`{}`, 200); private == sid {
				t.Fatal("untagged creation reused another route")
			} else if _, err := svc.store.OwnedSession(ctx, "u", "cases", private); err != nil {
				t.Fatal("private route not authorized", err)
			}
			keyed := create(`{"request_id":"reload-一","title":"首次标题"}`, 200)
			if again := create(`{"request_id":"reload-一"}`, 200); again != keyed || attempts != 4 {
				t.Fatalf("untagged retry did not reuse its route: %s %s attempts=%d", keyed, again, attempts)
			}

			if len(readySessions) != 3 || readySessions[sid] != 1 || readySessions[keyed] != 1 {
				t.Fatal("wrong ownership broadcasts", readySessions)
			}
			byTag := call(t, svc, http.MethodGet, "/api/packs/cases/sessions/by-tag?tag=case%3AABC", "", map[string]string{"name": "cases"})
			if byTag.Code != 200 || !strings.Contains(byTag.Body.String(), sid) {
				t.Fatal(byTag.Code, byTag.Body)
			}

			d.business.access = func(_ context.Context, user, _ string) (string, error) {
				if user == "u" {
					return "owner", nil
				}
				return "", nil
			}
			d.business.control = func(ctx context.Context, sid string) (runnerControlState, error) {
				history, err := d.history(ctx, sid)
				return runnerControlState{Status: "created", Source: "runner", AdmissionLogSeq: sessions.AdmissionLogSeq(history)}, err
			}
			appendInput := d.business.handlers()["chat:append"]
			for _, request := range []string{"first-input", "first-input", "next-input"} {
				result, err := appendInput(ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{
					"session_id": sid, "client_request_id": request, "message": request,
					"options": map[string]any{"queue_when_running": true},
				}})
				if err != nil || result.(map[string]any)["status"] != "ok" {
					t.Fatal(result, err)
				}
			}
			model := &queueDispatchModel{}
			engine := loop.Engine{Redis: d.queue, Workspace: writes.Workspace, RunnerID: "pack-session", ServiceKey: d.key, UserLimit: 2, Model: model, Server: replayPublicServer{}, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
				return replayPublicTools{}, nil
			}}
			if err := d.queue.Init(ctx); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := d.dispatch(ctx, sid); err != nil {
					t.Fatal(err)
				}
				claims, err := d.queue.ClaimNew(ctx, "pack-session", 2)
				if err != nil || len(claims) != 1 {
					t.Fatal(err, claims)
				}
				if err := engine.Run(ctx, claims[0]); err != nil {
					t.Fatal(err)
				}
				if err := d.business.reconcile(ctx, sid); err != nil {
					t.Fatal(err)
				}
			}
			history, err := d.history(ctx, sid)
			if err != nil {
				t.Fatal(err)
			}
			var order []string
			for _, entry := range history.Entries {
				var id string
				if entry.Kind == "message" && json.Unmarshal(entry.Extra["client_request_id"], &id) == nil {
					order = append(order, id)
				}
			}
			if strings.Join(order, ",") != "first-input,next-input" || model.calls != 2 {
				t.Fatalf("runs=%d, inputs=%v", model.calls, order)
			}

			res := call(t, status, http.MethodGet, "/api/packs/cases/sessions/"+sid+"/status", "", map[string]string{"name": "cases", "session_id": sid})
			if res.Code != 200 || !strings.Contains(res.Body.String(), `"title":"案件资料"`) || !strings.Contains(res.Body.String(), `"tag":"case:ABC"`) || !strings.Contains(res.Body.String(), `"text":"completed"`) || !strings.Contains(res.Body.String(), `"state":"idle"`) {
				t.Fatal(res.Code, res.Body)
			}

			writer, err := writes.Open(ctx, sid)
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			longText := strings.Repeat("长", 4000)
			body, _ := json.Marshal(map[string]string{"role": "assistant", "content": longText})
			stored, err := writer.AppendExternalized(ctx, sessions.Entry{Kind: "message", ID: "long-reply", Message: body})
			if err != nil || !strings.Contains(string(stored.Message), "__FILE__:") {
				t.Fatalf("reply was not externalized: %v", err)
			}
			res = call(t, status, http.MethodGet, "/api/packs/cases/sessions/"+sid+"/status", "", map[string]string{"name": "cases", "session_id": sid})
			if res.Code != 200 || !strings.Contains(res.Body.String(), `"text":"`+strings.Repeat("长", 500)+`"`) {
				t.Fatalf("latest external reply was not summarized: %d %s", res.Code, res.Body)
			}

			start, err := sessions.RunStartEntry("pending", json.RawMessage(`{"mode":"executing"}`))
			if err != nil {
				t.Fatal(err)
			}
			if _, err = writer.Append(ctx, start); err != nil {
				t.Fatal(err)
			}
			res = call(t, status, http.MethodGet, "/api/packs/cases/sessions/"+sid+"/status", "", map[string]string{"name": "cases", "session_id": sid})
			if res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"running"`) {
				t.Fatal(res.Code, res.Body)
			}
			waiting, err := sessions.RunEndEntry("pending", sessions.RunOutcome{Status: "waiting_for_input"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err = writer.Append(ctx, waiting); err != nil {
				t.Fatal(err)
			}
			res = call(t, status, http.MethodGet, "/api/packs/cases/sessions/"+sid+"/status", "", map[string]string{"name": "cases", "session_id": sid})
			if res.Code != 200 || !strings.Contains(res.Body.String(), `"state":"waiting_input"`) {
				t.Fatal(res.Code, res.Body)
			}
		})
	}
}
