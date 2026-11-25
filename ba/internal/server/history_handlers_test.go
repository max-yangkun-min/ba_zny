package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/authtest"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	_ "modernc.org/sqlite"
)

type staticHistoryLoader struct {
	snapshot HistorySnapshot
	err      error
}

func (l staticHistoryLoader) Load(context.Context, string) (HistorySnapshot, error) {
	return l.snapshot, l.err
}

type staticSessionIndex struct {
	session *sessions.Session
	err     error
}

func (i staticSessionIndex) Get(context.Context, string) (*sessions.Session, error) {
	return i.session, i.err
}

type recordingProjector struct {
	mu          sync.Mutex
	entries     [][]map[string]any
	annotations [][]map[string]any
	turns       []projections.TurnProjection
}

func (p *recordingProjector) ProjectHistory(_ context.Context, entries, annotations []map[string]any, _ string, _ bool) ([]projections.TurnProjection, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.entries = append(p.entries, cloneEntryMaps(entries))
	p.annotations = append(p.annotations, cloneEntryMaps(annotations))
	return append([]projections.TurnProjection(nil), p.turns...), nil
}

type recordingMode struct {
	entries []sessions.Entry
	mode    string
}

func (m *recordingMode) ResolveMode(_ context.Context, entries []sessions.Entry, _ string) (string, error) {
	m.entries = sessions.CloneEntries(entries)
	return m.mode, nil
}

type historyTestBuilder struct {
	mu     sync.Mutex
	called int
}

func (b *historyTestBuilder) ProjectHistory(projections.HistoryInput) ([]projections.TurnProjection, error) {
	b.mu.Lock()
	b.called++
	b.mu.Unlock()
	return []projections.TurnProjection{{ID: "builder-turn", TurnID: "builder-turn"}}, nil
}

func historyEntry(id, parent, kind, loop, message string) sessions.Entry {
	entry := sessions.Entry{
		ID:       id,
		ParentID: parent,
		Kind:     kind,
		LoopName: loop,
	}
	if message != "" {
		entry.Message = json.RawMessage(message)
	}
	return entry
}

func historyDataEntry(id, parent, kind, loop, data string) sessions.Entry {
	entry := historyEntry(id, parent, kind, loop, "")
	entry.Extra = map[string]json.RawMessage{"data": json.RawMessage(data)}
	return entry
}

func requestForHistory(path string) *http.Request {
	return httptest.NewRequest(http.MethodGet, path, nil)
}

func decodeResponse(t *testing.T, recorder *httptest.ResponseRecorder) any {
	t.Helper()
	var value any
	if err := json.Unmarshal(recorder.Body.Bytes(), &value); err != nil {
		t.Fatalf("invalid JSON response %q: %v", recorder.Body.String(), err)
	}
	return value
}

func TestMessagesReturnsActiveBranchAndAnnotationsWithoutSubagents(t *testing.T) {
	annotation := historyDataEntry("annotation", "", "turn_timing", "root", `{"turn_id":"assistant","first_token_delivery_ms":4}`)
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("root", "", "message", "root", `{"role":"user","content":"root"}`),
			historyEntry("active", "root", "message", "root", `{"role":"assistant","content":"active"}`),
			historyEntry("sibling", "root", "message", "root", `{"role":"assistant","content":"sibling"}`),
		},
		Annotations:  []sessions.Entry{annotation},
		Subagents:    map[string][]sessions.Entry{"child": {historyEntry("child", "root", "message", "agent:child", `{"role":"assistant","content":"child"}`)}},
		ActiveBranch: "active",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/s1/messages"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	value, ok := decodeResponse(t, recorder).([]any)
	if !ok || len(value) != 3 {
		t.Fatalf("messages=%#v", value)
	}
	ids := make([]string, 0, len(value))
	for _, raw := range value {
		ids = append(ids, raw.(map[string]any)["id"].(string))
	}
	if want := []string{"root", "active", "annotation"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("ids=%v want=%v", ids, want)
	}
}

func TestTurnsProjectsBeforePaginationAndResolvesModeFromPrimaryBranch(t *testing.T) {
	projector := &recordingProjector{turns: []projections.TurnProjection{
		{ID: "one", TurnID: "one"},
		{ID: "two", TurnID: "two"},
		{ID: "three", TurnID: "three"},
	}}
	mode := &recordingMode{mode: "planning"}
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("one", "", "message", "root", `{"role":"user","content":"one"}`),
			historyEntry("two", "one", "message", "root", `{"role":"assistant","content":"two"}`),
		},
		Subagents: map[string][]sessions.Entry{
			"child": {historyEntry("child", "one", "message", "agent:child", `{"role":"assistant","content":"child"}`)},
		},
		ActiveBranch: "two",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, projector)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithModeResolver(mode)
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=1"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if len(projector.entries) != 1 || len(projector.entries[0]) != 2 {
		t.Fatalf("projector saw %d entries, want active-branch history: %#v", len(projector.entries[0]), projector.entries)
	}
	if len(mode.entries) != 2 {
		t.Fatalf("mode resolver saw unexpected entries: %#v", mode.entries)
	}
	if got := decodeResponse(t, recorder).(map[string]any)["current_mode"]; got != "planning" {
		t.Fatalf("mode=%v", got)
	}
}

func TestTurnsUsesStableCursorAndModeAcrossPages(t *testing.T) {
	entries := make([]sessions.Entry, 0, 5)
	for index := 0; index < 5; index++ {
		id := fmt.Sprintf("turn-%d", index)
		parent := ""
		if index > 0 {
			parent = fmt.Sprintf("turn-%d", index-1)
		}
		entries = append(entries, historyEntry(id, parent, "message", "root", fmt.Sprintf(`{"role":"user","content":"%s"}`, id)))
	}
	projector := &recordingProjector{turns: []projections.TurnProjection{
		{ID: "turn-0", TurnID: "turn-0"},
		{ID: "turn-1", TurnID: "turn-1"},
		{ID: "turn-2", TurnID: "turn-2"},
		{ID: "turn-3", TurnID: "turn-3"},
		{ID: "turn-4", TurnID: "turn-4"},
	}}
	mode := &recordingMode{mode: "planning"}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: entries, ActiveBranch: "turn-4",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithModeResolver(mode)

	newest := httptest.NewRecorder()
	handler.Turns(newest, requestForHistory("/api/sessions/s1/turns?limit=2"))
	if newest.Code != http.StatusOK {
		t.Fatalf("newest status=%d body=%s", newest.Code, newest.Body.String())
	}
	newestPage := decodeResponse(t, newest).(map[string]any)
	newestTurns := newestPage["turns"].([]any)
	if len(newestTurns) != 2 || newestTurns[0].(map[string]any)["turn_id"] != "turn-3" || newestTurns[1].(map[string]any)["turn_id"] != "turn-4" {
		t.Fatalf("newest turns=%#v", newestTurns)
	}
	if newestPage["next_before"] != "turn-3" || newestPage["current_mode"] != "planning" {
		t.Fatalf("newest page=%#v", newestPage)
	}

	older := httptest.NewRecorder()
	handler.Turns(older, requestForHistory("/api/sessions/s1/turns?limit=2&before=turn-3"))
	if older.Code != http.StatusOK {
		t.Fatalf("older status=%d body=%s", older.Code, older.Body.String())
	}
	olderPage := decodeResponse(t, older).(map[string]any)
	olderTurns := olderPage["turns"].([]any)
	if len(olderTurns) != 2 || olderTurns[0].(map[string]any)["turn_id"] != "turn-1" || olderTurns[1].(map[string]any)["turn_id"] != "turn-2" {
		t.Fatalf("older turns=%#v", olderTurns)
	}
	if olderPage["next_before"] != "turn-1" || olderPage["current_mode"] != "planning" {
		t.Fatalf("older page=%#v", olderPage)
	}
	if len(projector.entries) != 2 || len(projector.entries[0]) != 5 || len(projector.entries[1]) != 5 {
		t.Fatalf("projector did not receive full history: %#v", projector.entries)
	}
	if len(mode.entries) != 5 {
		t.Fatalf("mode resolver entries=%#v", mode.entries)
	}
}

func TestTurnsLocateWindowRunsFromTargetToNewest(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0", "turn-1", "turn-2", "turn-3", "turn-4")}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "turn-4"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=1&from_entry_id=turn-2"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	page := decodeResponse(t, recorder).(map[string]any)
	if got := turnIDs(t, page); !reflect.DeepEqual(got, []string{"turn-2", "turn-3", "turn-4"}) {
		t.Fatalf("locate window=%v want turn-2..turn-4", got)
	}
	if next := page["next_before"]; next != "turn-2" {
		t.Fatalf("next_before=%v want the anchor itself", next)
	}
}

// 定位后继续向上翻页必须与 Python 一致：拿 next_before 作为 before 再取一页，
// 拿到的是锚点之前那段，而不是空窗口。
func TestTurnsLocateThenPagesBackwards(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0", "turn-1", "turn-2", "turn-3", "turn-4")}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "turn-4"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	locate := httptest.NewRecorder()
	handler.Turns(locate, requestForHistory("/api/sessions/s1/turns?from_entry_id=turn-3"))
	if locate.Code != http.StatusOK {
		t.Fatalf("locate status=%d body=%s", locate.Code, locate.Body.String())
	}
	next, _ := decodeResponse(t, locate).(map[string]any)["next_before"].(string)
	if next != "turn-3" {
		t.Fatalf("locate next_before=%q", next)
	}

	older := httptest.NewRecorder()
	handler.Turns(older, requestForHistory("/api/sessions/s1/turns?limit=2&before="+next))
	if older.Code != http.StatusOK {
		t.Fatalf("older status=%d body=%s", older.Code, older.Body.String())
	}
	if got := turnIDs(t, decodeResponse(t, older).(map[string]any)); !reflect.DeepEqual(got, []string{"turn-1", "turn-2"}) {
		t.Fatalf("older page=%v want turn-1..turn-2", got)
	}
}

func TestTurnsRejectsBeforeCombinedWithLocate(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0", "turn-1")}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "turn-1"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?before=turn-1&from_entry_id=turn-0"))
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	detail := decodeResponse(t, recorder).(map[string]any)["detail"].(map[string]any)
	if detail["code"] != "invalid_history_query" {
		t.Fatalf("detail=%#v", detail)
	}
}

// 锚点属于被 rewind 掉的分支时是 409：目录已经过期，客户端该重拉目录。
// 判据来自 AllEntries（含全部分支），所以不需要额外读盘。
func TestTurnsLocateOnDiscardedBranchReturnsConflict(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0", "turn-1")}
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("turn-0", "", "message", "root", `{"role":"user","content":"zero"}`),
			historyEntry("turn-1", "turn-0", "message", "root", `{"role":"assistant","content":"one"}`),
			historyEntry("turn-9", "turn-0", "message", "root", `{"role":"user","content":"gone"}`),
		},
		ActiveBranch: "turn-1",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?from_entry_id=turn-9"))
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	detail := decodeResponse(t, recorder).(map[string]any)["detail"].(map[string]any)
	if detail["code"] != "entry_not_in_branch" {
		t.Fatalf("detail=%#v", detail)
	}
}

// 锚点根本不存在时是 404：这个 id 本身无效，不是目录过期。
func TestTurnsLocateOnUnknownEntryReturnsNotFound(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0")}
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("turn-0", "", "message", "root", `{"role":"user","content":"zero"}`),
		},
		ActiveBranch: "turn-0",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?from_entry_id=never-existed"))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	detail := decodeResponse(t, recorder).(map[string]any)["detail"].(map[string]any)
	if detail["code"] != "entry_not_found" {
		t.Fatalf("detail=%#v", detail)
	}
}

// 空值的 from_entry_id 仍是定位请求（与 Python 同义），返回 404 而不是默认页。
func TestTurnsLocateWithEmptyValueIsStillALocate(t *testing.T) {
	projector := &recordingProjector{turns: locateTurns("turn-0")}
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("turn-0", "", "message", "root", `{"role":"user","content":"zero"}`),
		},
		ActiveBranch: "turn-0",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?from_entry_id="))
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func locateTurns(ids ...string) []projections.TurnProjection {
	turns := make([]projections.TurnProjection, 0, len(ids))
	for _, id := range ids {
		turns = append(turns, projections.TurnProjection{ID: id, TurnID: id})
	}
	return turns
}

func turnIDs(t *testing.T, page map[string]any) []string {
	t.Helper()
	raw, ok := page["turns"].([]any)
	if !ok {
		t.Fatalf("turns missing from response: %#v", page)
	}
	ids := make([]string, 0, len(raw))
	for _, item := range raw {
		turn, isMap := item.(map[string]any)
		if !isMap {
			t.Fatalf("turn is not an object: %#v", item)
		}
		id, _ := turn["turn_id"].(string)
		ids = append(ids, id)
	}
	return ids
}

func TestTurnsRejectsMissingCursor(t *testing.T) {
	projector := &recordingProjector{turns: []projections.TurnProjection{{ID: "one", TurnID: "one"}}}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "one"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?before=rewound-away"))
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	detail := decodeResponse(t, recorder).(map[string]any)["detail"].(map[string]any)
	if detail["code"] != "cursor_invalid" {
		t.Fatalf("detail=%#v", detail)
	}
}

func TestTurnsUsesRealBuilderAndPreservesClientRequestID(t *testing.T) {
	entry := historyEntry("turn-1", "", "message", "root", `{"role":"user","content":"hello"}`)
	entry.Extra = map[string]json.RawMessage{"client_request_id": json.RawMessage(`"request-1"`)}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: []sessions.Entry{entry}, ActiveBranch: "turn-1",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=2"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	page := decodeResponse(t, recorder).(map[string]any)
	turns := page["turns"].([]any)
	if len(turns) != 1 || turns[0].(map[string]any)["client_request_id"] != "request-1" {
		t.Fatalf("turns=%#v", turns)
	}
}

func TestTurnsBuilderKeepsRootlessAssociatedChildFromSubagentLog(t *testing.T) {
	root := historyEntry("root", "", "message", "root", `{"role":"assistant","tool_calls":[{"id":"fork-1","function":{"name":"Agent","arguments":"{}"}}]}`)
	child := historyEntry("child", "", "message", "agent:child", `{"role":"assistant","content":"child result"}`)
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries:      []sessions.Entry{root},
		Subagents:    map[string][]sessions.Entry{"child": {child}},
		ActiveBranch: "root",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	turns := decodeResponse(t, recorder).(map[string]any)["turns"].([]any)
	foundChild := false
	for _, raw := range turns {
		if raw.(map[string]any)["loop_id"] == "agent:child" {
			foundChild = true
			break
		}
	}
	if !foundChild {
		t.Fatalf("rootless associated child was dropped: %#v", turns)
	}
}

func TestTurnsBuilderDropsRootlessChildFromRewoundBranch(t *testing.T) {
	root := historyEntry("root", "", "message", "root", `{"role":"user","content":"start"}`)
	oldFork := historyEntry("old-fork", "root", "message", "root", `{"role":"assistant","tool_calls":[{"id":"fork-old","function":{"name":"Agent","arguments":"{}"}}]}`)
	rewind := historyEntry("rewind", "", "rewind_marker", "root", "")
	rewind.TargetID = "root"
	newFork := historyEntry("new-fork", "root", "message", "root", `{"role":"assistant","tool_calls":[{"id":"fork-new","function":{"name":"Agent","arguments":"{}"}}]}`)
	oldChild := historyEntry("old-child", "", "message", "agent:old", `{"role":"assistant","_parent_fork_tool_call_id":"fork-old","content":"old result"}`)
	newChild := historyEntry("new-child", "", "message", "agent:new", `{"role":"assistant","_parent_fork_tool_call_id":"fork-new","content":"new result"}`)
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: []sessions.Entry{root, oldFork, rewind, newFork},
		Subagents: map[string][]sessions.Entry{
			"old": {oldChild},
			"new": {newChild},
		},
		ActiveBranch: "new-fork",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	turns := decodeResponse(t, recorder).(map[string]any)["turns"].([]any)
	foundNew, foundOld := false, false
	for _, raw := range turns {
		loopID, _ := raw.(map[string]any)["loop_id"].(string)
		foundNew = foundNew || loopID == "agent:new"
		foundOld = foundOld || loopID == "agent:old"
	}
	if !foundNew || foundOld {
		t.Fatalf("rewound child filtering new=%v old=%v turns=%#v", foundNew, foundOld, turns)
	}
}

func TestTurnsBoundsLargeHistory(t *testing.T) {
	entries := make([]sessions.Entry, 0, 250)
	for index := 0; index < 250; index++ {
		id := fmt.Sprintf("turn-%d", index)
		parent := ""
		if index > 0 {
			parent = fmt.Sprintf("turn-%d", index-1)
		}
		entries = append(entries, historyEntry(id, parent, "message", "root", `{"role":"user","content":"x"}`))
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: entries, ActiveBranch: "turn-249",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=40"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	page := decodeResponse(t, recorder).(map[string]any)
	turns := page["turns"].([]any)
	if len(turns) != 40 || turns[0].(map[string]any)["turn_id"] != "turn-210" || page["next_before"] != "turn-210" {
		t.Fatalf("page=%#v", page)
	}
}

func TestTurnsRedactsContextForUnauthenticatedProjectionCaller(t *testing.T) {
	entry := historyEntry("context-1", "", "context", "root", `{"role":"user","content":"owner-only secret"}`)
	entry.Extra = map[string]json.RawMessage{
		"source": json.RawMessage(`{"kind":"role","key":"private-role"}`),
		"data":   json.RawMessage(`{"contribution_name":"role","order":10,"action":"published","revision":"sha256:secret","display":{"title":"Role"}}`),
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{
		Entries: []sessions.Entry{entry}, ActiveBranch: "context-1",
	}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if strings.Contains(recorder.Body.String(), "owner-only secret") {
		t.Fatalf("private context leaked: %s", recorder.Body.String())
	}
	turns := decodeResponse(t, recorder).(map[string]any)["turns"].([]any)
	if len(turns) != 1 || turns[0].(map[string]any)["context_content"] != nil {
		t.Fatalf("turns=%#v", turns)
	}
}

func TestTurnsExplicitEmptyCursorIsInvalid(t *testing.T) {
	projector := &recordingProjector{turns: []projections.TurnProjection{{ID: "one", TurnID: "one"}}}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "one"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?before="))
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	detail := decodeResponse(t, recorder).(map[string]any)["detail"].(map[string]any)
	if detail["code"] != "cursor_invalid" {
		t.Fatalf("detail=%#v", detail)
	}
}

func TestRepeatedQueryValuesUseLastValue(t *testing.T) {
	request := requestForHistory("/api/sessions/s1/turns?limit=1&limit=101&before=first&before=last")
	if value, ok := queryValue(request, "limit"); !ok || value != "101" {
		t.Fatalf("limit=%q present=%v, want last value 101", value, ok)
	}
	if value, ok := queryValue(request, "before"); !ok || value != "last" {
		t.Fatalf("before=%q present=%v, want last value last", value, ok)
	}
}

func TestTurnsRepeatedLimitIsValidatedUsingLastValue(t *testing.T) {
	projector := &recordingProjector{turns: []projections.TurnProjection{{ID: "one", TurnID: "one"}}}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "one"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=1&limit=101"))
	if recorder.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestTurnsRepeatedBeforeUsesLastCursor(t *testing.T) {
	projector := &recordingProjector{turns: []projections.TurnProjection{
		{ID: "one", TurnID: "one"},
		{ID: "two", TurnID: "two"},
		{ID: "three", TurnID: "three"},
	}}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{ActiveBranch: "three"}}, projector)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Turns(recorder, requestForHistory("/api/sessions/s1/turns?limit=1&before=one&before=two"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	page := decodeResponse(t, recorder).(map[string]any)
	turns := page["turns"].([]any)
	if len(turns) != 1 || turns[0].(map[string]any)["turn_id"] != "one" {
		t.Fatalf("turns=%#v, want cursor anchored at last value two", turns)
	}
}

func TestTurnCommandsPreserveRawOrderAndDuplicateActions(t *testing.T) {
	snapshot := HistorySnapshot{
		Entries: []sessions.Entry{
			historyEntry("root", "", "message", "root", `{"role":"assistant","content":"root"}`),
			historyDataEntry("first", "root", "tool_bridge", "root", `{"tool_call_id":"tc","bridge":{"action":"map.add","payload":{"n":1}}}`),
			historyDataEntry("second", "first", "tool_bridge", "root", `{"tool_call_id":"tc","bridge":{"action":"map.add","payload":{"n":2}}}`),
			historyDataEntry("skipped", "second", "tool_bridge", "root", `{"data":"wrong"}`),
		},
		ActiveBranch: "skipped",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.TurnCommands(recorder, requestForHistory("/api/sessions/s1/turn-commands"))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	commands := decodeResponse(t, recorder).([]any)
	if len(commands) != 2 || commands[0].(map[string]any)["delivery_id"] != "first" || commands[1].(map[string]any)["delivery_id"] != "second" {
		t.Fatalf("commands=%#v", commands)
	}
}

func TestHistorySnapshotInputDetachesAnnotationsAndClones(t *testing.T) {
	snapshot := HistorySnapshot{
		Entries:      []sessions.Entry{historyEntry("node", "", "message", "root", `{"role":"user","content":"x"}`)},
		Annotations:  []sessions.Entry{historyDataEntry("timing", "", "turn_timing", "root", `{"turn_id":"node"}`)},
		ActiveBranch: "node",
	}
	store, err := snapshotHistoryInput(snapshot, true)
	if err != nil {
		t.Fatal(err)
	}
	all := store.AllEntries
	if len(all) != 1 || all[0]["id"] != "node" {
		t.Fatalf("all entries=%#v", all)
	}
	annotations := store.Annotations
	if err != nil || len(annotations) != 1 || annotations[0]["id"] != "timing" {
		t.Fatalf("annotations=%#v err=%v", annotations, err)
	}
	all[0]["id"] = "mutated"
	again := store.Entries
	if again[0]["id"] != "node" {
		t.Fatalf("store was not detached: %#v err=%v", again, err)
	}
}

func TestBuilderProjectorCreatesFreshBuilderPerRequest(t *testing.T) {
	var builders []*historyTestBuilder
	projector, err := NewBuilderProjectorFactory(func() *historyTestBuilder {
		builder := &historyTestBuilder{}
		builders = append(builders, builder)
		return builder
	})
	if err != nil {
		t.Fatal(err)
	}
	entries := []map[string]any{{"id": "node", "kind": "message"}}
	if _, err := projector.ProjectHistory(context.Background(), entries, nil, "node", false); err != nil {
		t.Fatal(err)
	}
	if _, err := projector.ProjectHistory(context.Background(), entries, nil, "node", false); err != nil {
		t.Fatal(err)
	}
	if len(builders) != 2 || builders[0] == builders[1] {
		t.Fatalf("builders were reused: %#v", builders)
	}
}

func TestHistoryRouteFailsClosedWhenAuthDependenciesMissing(t *testing.T) {
	handler, err := NewHistoryHandler(staticHistoryLoader{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.MessagesHandler().ServeHTTP(recorder, requestForHistory("/api/sessions/s1/messages"))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Body.String(), "history authorization is unavailable") {
		t.Fatalf("body=%s", recorder.Body.String())
	}
}

func TestFileHistoryLoaderModernLegacyAndMissingSessions(t *testing.T) {
	workspace := t.TempDir()
	modern := filepath.Join(workspace, "modern")
	if err := os.MkdirAll(filepath.Join(modern, "workspace", ".keep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".blade", "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "history", "session.jsonl"), []byte(`{"kind":"message","id":"m","message":{"role":"user","content":"ok"}}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace)
	snapshot, err := loader.Load(context.Background(), "modern")
	if err != nil || len(snapshot.Entries) != 1 {
		t.Fatalf("snapshot=%+v err=%v", snapshot, err)
	}
	legacy := filepath.Join(workspace, "legacy")
	if err := os.MkdirAll(legacy, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := loader.Load(context.Background(), "legacy"); !errors.Is(err, sessions.ErrLegacySessionLayout) {
		t.Fatalf("legacy err=%v", err)
	}
	if _, err := loader.Load(context.Background(), "missing"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing err=%v", err)
	}
}

func TestFileHistoryLoaderRootReadIgnoresUnreadableSubagent(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, "modern")
	historyRoot := filepath.Join(root, ".blade", "history")
	if err := os.MkdirAll(filepath.Join(root, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(historyRoot, "subagents"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyRoot, "session.jsonl"), []byte(`{"kind":"message","id":"root"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(historyRoot, "subagents", "agent-broken.jsonl"), []byte{0xff}, 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace)
	snapshot, err := loader.LoadRoot(context.Background(), "modern")
	if err != nil || len(snapshot.Entries) != 1 || snapshot.Entries[0].ID != "root" {
		t.Fatalf("root snapshot=%+v err=%v", snapshot, err)
	}
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, endpoint := range []struct {
		name string
		call func(http.ResponseWriter, *http.Request)
	}{
		{name: "messages", call: handler.Messages},
		{name: "history", call: handler.History},
	} {
		t.Run(endpoint.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			endpoint.call(recorder, requestForHistory("/api/sessions/modern/"+endpoint.name))
			if recorder.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
			}
		})
	}
	if _, err := loader.Load(context.Background(), "modern"); err == nil {
		t.Fatal("full history load unexpectedly ignored malformed child")
	}
}

func TestFileHistoryLoaderMapsIndexedMissingSessionToGone(t *testing.T) {
	workspace := t.TempDir()
	owner := "owner"
	indexed := &sessions.Session{ID: "legacy", UserID: &owner}
	loader := NewFileHistoryLoader(workspace).WithSessionIndex(staticSessionIndex{session: indexed})
	if _, err := loader.LoadRoot(context.Background(), "legacy"); !errors.Is(err, sessions.ErrLegacySessionLayout) {
		t.Fatalf("indexed missing session err=%v", err)
	}
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/legacy/messages"))
	if recorder.Code != http.StatusGone {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := decodeResponse(t, recorder).(map[string]any)
	if body["session_id"] != "legacy" {
		t.Fatalf("body=%#v", body)
	}
	missing := NewFileHistoryLoader(workspace).WithSessionIndex(staticSessionIndex{})
	if _, err := missing.LoadRoot(context.Background(), "missing"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unindexed missing session err=%v", err)
	}
}

func TestMessagesRejectsNewerWorkspaceVersion(t *testing.T) {
	workspace := t.TempDir()
	modern := filepath.Join(workspace, "modern")
	if err := os.MkdirAll(filepath.Join(modern, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".blade", "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "version"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "history", "session.jsonl"), []byte(`{"kind":"message","id":"m"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/modern/messages"))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestMessagesRejectsNewerRuntimeWorkspaceVersion(t *testing.T) {
	workspace := t.TempDir()
	modern := filepath.Join(workspace, "modern")
	if err := os.MkdirAll(filepath.Join(modern, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".blade", "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "history", "session.jsonl"), []byte(`{"kind":"message","id":"m"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runtimeRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(runtimeRoot, ".blade", "runtime", "modern"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runtimeRoot, ".blade", "runtime", "modern", "version"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace).WithRuntimeRoot(runtimeRoot)
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/modern/messages"))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestMessagesUsesPerSessionVersionPathResolver(t *testing.T) {
	workspace := t.TempDir()
	modern := filepath.Join(workspace, "modern")
	if err := os.MkdirAll(filepath.Join(modern, "workspace", ".keep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".blade", "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "history", "session.jsonl"), []byte(`{"kind":"message","id":"m"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	version := filepath.Join(t.TempDir(), "version")
	if err := os.WriteFile(version, []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(workspace).WithVersionPathResolver(func(_ context.Context, id string) (string, error) {
		if id != "modern" {
			t.Fatalf("unexpected session %q", id)
		}
		return version, nil
	})
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/modern/messages"))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestMessagesRejectsNewerOwnerlessRuntimeVersion(t *testing.T) {
	workspace := t.TempDir()
	modern := filepath.Join(workspace, "ownerless")
	if err := os.MkdirAll(filepath.Join(modern, "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".blade", "history"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".blade", "history", "session.jsonl"), []byte(`{"kind":"message","id":"m"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modern, ".runtime"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modern, ".runtime", "version"), []byte("2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/ownerless/messages"))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestSnapshotFromEntriesDetachesAnnotations(t *testing.T) {
	entries := []sessions.Entry{{Kind: "message", ID: "m"}, {Kind: "turn_timing", ID: "timing"}, {Kind: "post_chat_followup", ID: "followup"}}
	snapshot := snapshotFromEntries(entries)
	if len(snapshot.Entries) != 1 || snapshot.Entries[0].ID != "m" {
		t.Fatalf("entries=%+v", snapshot.Entries)
	}
	if len(snapshot.Annotations) != 2 {
		t.Fatalf("annotations=%+v", snapshot.Annotations)
	}
}

func TestFileHistoryLoaderRejectsPathTraversal(t *testing.T) {
	loader := NewFileHistoryLoader(t.TempDir())
	for _, sessionID := range []string{"../escape", `..\\escape`, ""} {
		if _, err := loader.Load(context.Background(), sessionID); !errors.Is(err, ErrHistorySessionID) {
			t.Errorf("session=%q err=%v", sessionID, err)
		}
	}
	handler, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/sessions/foo%2Fbar/messages", "/api/sessions/foo%5Cbar/messages"} {
		recorder := httptest.NewRecorder()
		handler.Messages(recorder, requestForHistory(path))
		if recorder.Code != http.StatusBadRequest {
			t.Errorf("path=%s status=%d body=%s", path, recorder.Code, recorder.Body.String())
		}
	}
}

func TestLegacyHistoryMapsToGoneWithSessionID(t *testing.T) {
	workspace := t.TempDir()
	if err := os.Mkdir(filepath.Join(workspace, "legacy"), 0o755); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	handler.Messages(recorder, requestForHistory("/api/sessions/legacy/messages"))
	if recorder.Code != http.StatusGone {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	body := decodeResponse(t, recorder).(map[string]any)
	if body["session_id"] != "legacy" || body["detail"] != "session uses a legacy layout and cannot be opened" {
		t.Fatalf("body=%#v", body)
	}
}

func TestLegacyHistoryReadEndpointsReturnEmptySuccessExceptMessages(t *testing.T) {
	workspace := t.TempDir()
	if err := os.Mkdir(filepath.Join(workspace, "legacy"), 0o755); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name   string
		call   func(http.ResponseWriter, *http.Request)
		status int
	}{
		{name: "messages", call: handler.Messages, status: http.StatusGone},
		{name: "history", call: handler.History, status: http.StatusOK},
		{name: "turns", call: handler.Turns, status: http.StatusOK},
		{name: "turn-commands", call: handler.TurnCommands, status: http.StatusOK},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			path := "/api/sessions/legacy/" + test.name
			if test.name == "turn-commands" {
				path = "/api/sessions/legacy/turn-commands"
			}
			test.call(recorder, requestForHistory(path))
			if recorder.Code != test.status {
				t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
			}
			if test.name == "messages" {
				body := decodeResponse(t, recorder).(map[string]any)
				if body["session_id"] != "legacy" {
					t.Fatalf("body=%#v", body)
				}
				return
			}
			value := decodeResponse(t, recorder)
			switch test.name {
			case "history":
				body := value.(map[string]any)
				if len(body["nodes"].([]any)) != 0 || body["active_branch"] != nil || len(body["branches"].([]any)) != 0 {
					t.Fatalf("history=%#v", body)
				}
			case "turns":
				body := value.(map[string]any)
				if len(body["turns"].([]any)) != 0 || body["next_before"] != nil || body["current_mode"] != "executing" {
					t.Fatalf("turns=%#v", body)
				}
			case "turn-commands":
				if len(value.([]any)) != 0 {
					t.Fatalf("commands=%#v", value)
				}
			}
		})
	}
}

func TestReadableRouteCapturesOwnerForContextRedaction(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer owner" {
			_, _ = w.Write([]byte(`{"user_id":"owner"}`))
			return
		}
		_, _ = w.Write([]byte(`{"user_id":"viewer"}`))
	}))
	defer upstream.Close()
	client, err := authtest.NewClient(upstream.URL, upstream.Client())
	if err != nil {
		t.Fatal(err)
	}
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	if _, err := database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN); INSERT INTO sessions VALUES ('s1', 'owner', 1)`); err != nil {
		t.Fatal(err)
	}
	snapshot := HistorySnapshot{
		Entries:      []sessions.Entry{historyEntry("context", "", "context", "root", `{"role":"system","content":"secret"}`)},
		ActiveBranch: "context",
	}
	handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: snapshot}, nil)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithReadableSessionAuth(client, database)
	for _, tc := range []struct {
		user   string
		secret bool
	}{
		{user: "owner", secret: true},
		{user: "viewer", secret: false},
	} {
		recorder := httptest.NewRecorder()
		req := requestForHistory("/api/sessions/s1/messages")
		req.SetPathValue("session_id", "s1")
		req.Header.Set("Authorization", "Bearer "+tc.user)
		handler.MessagesHandler().ServeHTTP(recorder, req)
		if recorder.Code != http.StatusOK {
			t.Fatalf("user=%s status=%d body=%s", tc.user, recorder.Code, recorder.Body.String())
		}
		entry := decodeResponse(t, recorder).([]any)[0].(map[string]any)
		_, hasMessage := entry["message"]
		if hasMessage != tc.secret {
			t.Fatalf("user=%s entry=%#v", tc.user, entry)
		}
	}
	for _, user := range []string{"owner", "viewer"} {
		recorder := httptest.NewRecorder()
		req := requestForHistory("/api/sessions/s1/runs/done")
		req.SetPathValue("session_id", "s1")
		req.SetPathValue("run_id", "done")
		req.Header.Set("Authorization", "Bearer "+user)
		handler.RunResultHandler().ServeHTTP(recorder, req)
		want := http.StatusOK
		if user == "viewer" {
			want = http.StatusForbidden
		}
		if recorder.Code != want {
			t.Fatalf("user=%s status=%d body=%s", user, recorder.Code, recorder.Body)
		}
	}
}

func TestRunResultReadsDurableOutcomeOutsideMessageBranch(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	log := `{"kind":"message","id":"m1","message":{"role":"user","content":"work"}}
{"kind":"run_end","run_id":"old","status":"completed","output":"done","structured_result":{"result":"report","err_msg":""},"workspace_cwd":"/private"}
{"kind":"run_start","run_id":"new","model_recovery_from":"old","run_spec":{"secret":"hidden"},"recovery_request":{"secret":"hidden"}}
`
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), []byte(log), 0o600); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	messages := httptest.NewRecorder()
	handler.Messages(messages, requestForHistory("/api/sessions/s1/messages"))
	if messages.Code != http.StatusOK || strings.Contains(messages.Body.String(), "run_end") {
		t.Fatalf("messages status=%d body=%s", messages.Code, messages.Body)
	}
	recovery := httptest.NewRecorder()
	handler.Messages(recovery, requestForHistory("/api/sessions/s1/messages?input_run_id=new"))
	if recovery.Code != http.StatusOK || !strings.Contains(recovery.Body.String(), `"model_recovery_from":"old"`) || strings.Contains(recovery.Body.String(), "hidden") {
		t.Fatalf("recovery source missing or private spec exposed: %s", recovery.Body)
	}
	for _, run := range []string{"old", "new", "missing"} {
		recorder := httptest.NewRecorder()
		req := requestForHistory("/api/sessions/s1/runs/" + run)
		req.SetPathValue("session_id", "s1")
		req.SetPathValue("run_id", run)
		handler.RunResult(recorder, req)
		if recorder.Code != http.StatusOK {
			t.Fatalf("run=%s status=%d body=%s", run, recorder.Code, recorder.Body)
		}
		value := decodeResponse(t, recorder)
		if run != "old" {
			if value != nil {
				t.Fatalf("unfinished/missing run=%s result=%v", run, value)
			}
			continue
		}
		got := value.(map[string]any)
		if got["status"] != "completed" || got["run_id"] != "old" || got["output"] != "done" || got["structured_result"] == nil || len(got) != 5 {
			t.Fatalf("result=%v", got)
		}
	}
}

func TestTurnsRetainsPluginEvidenceAcrossPageBoundary(t *testing.T) {
	for _, status := range []projections.ToolCallStatus{projections.ToolDone, projections.ToolError} {
		t.Run(string(status), func(t *testing.T) {
			turns := []projections.TurnProjection{
				{ID: "older-user", TurnID: "older-user", Role: projections.RoleUser, Blocks: []projections.ContentBlock{{Type: projections.ContentText, Content: "old question"}}},
				{ID: "user", TurnID: "user", Role: projections.RoleUser, Blocks: []projections.ContentBlock{{Type: projections.ContentText, Content: "research policy"}}},
				{ID: "search", TurnID: "search", Role: projections.RoleAssistant, ToolCalls: []projections.ToolCallProjection{{ID: "call", Status: status, Evidence: []any{map[string]any{"n": 1, "text": "600 per night"}}}}},
				{ID: "background", TurnID: "background", Role: projections.RoleUser, Blocks: []projections.ContentBlock{{Type: projections.ContentText, Content: []any{map[string]any{"type": "text", "text": "<system-notification>done</system-notification>"}}}}},
			}
			for i := 0; i < 45; i++ {
				id := fmt.Sprintf("model-%d", i)
				turns = append(turns, projections.TurnProjection{ID: id, TurnID: id, Role: projections.RoleAssistant})
			}
			handler, err := NewHistoryHandler(staticHistoryLoader{snapshot: HistorySnapshot{}}, &recordingProjector{turns: turns})
			if err != nil {
				t.Fatal(err)
			}
			latest := httptest.NewRecorder()
			handler.Turns(latest, requestForHistory("/api/sessions/s1/turns?limit=40"))
			page := decodeResponse(t, latest).(map[string]any)
			items := page["turns"].([]any)
			if len(items) != len(turns)-1 || items[0].(map[string]any)["turn_id"] != "user" || page["next_before"] != "user" {
				t.Fatalf("evidence exchange was split: %#v", page)
			}
			older := httptest.NewRecorder()
			handler.Turns(older, requestForHistory("/api/sessions/s1/turns?limit=40&before=user"))
			oldPage := decodeResponse(t, older).(map[string]any)
			if len(oldPage["turns"].([]any)) != 1 || oldPage["next_before"] != nil {
				t.Fatalf("cursor duplicated or skipped older speech: %#v", oldPage)
			}
			turns = append(turns, projections.TurnProjection{ID: "next-user", TurnID: "next-user", Role: projections.RoleUser, Blocks: []projections.ContentBlock{{Type: projections.ContentText, Content: "new question"}}})
			if start := includeLeadingPluginEvidence(turns, len(turns)-1); start != len(turns)-1 {
				t.Fatalf("new exchange start=%d", start)
			}
		})
	}
}

func BenchmarkLeadingPluginEvidencePage(b *testing.B) {
	turns := []projections.TurnProjection{{Role: projections.RoleUser, Blocks: []projections.ContentBlock{{Type: projections.ContentText, Content: "question"}}}}
	turns = append(turns, projections.TurnProjection{Role: projections.RoleAssistant, ToolCalls: []projections.ToolCallProjection{{Status: projections.ToolDone, Evidence: []any{map[string]any{"n": 1}}}}})
	for i := 0; i < 100; i++ {
		turns = append(turns, projections.TurnProjection{Role: projections.RoleAssistant})
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		includeLeadingPluginEvidence(turns, len(turns)-40)
	}
}

func TestRunResultAndFilteredMessagesSkipUnrelatedExternalToolResults(t *testing.T) {
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0o755); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(workspace, "s1", ".blade", "history")
	toolResults := filepath.Join(root, "tool-results")
	if err := os.MkdirAll(toolResults, 0o755); err != nil {
		t.Fatal(err)
	}
	// Invalid UTF-8 in an older run's externalized tool result proves neither
	// RunResult nor filtered Messages opens unrelated tool-results files.
	if err := os.WriteFile(filepath.Join(toolResults, "old-bad.txt"), []byte{0xff, 0xfe}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(toolResults, "run-b-ok.txt"), []byte("materialized-b"), 0o600); err != nil {
		t.Fatal(err)
	}
	log := strings.Join([]string{
		`{"kind":"message","id":"m1","input_run_id":"run-a","message":{"role":"user","content":"first"}}`,
		`{"kind":"message","id":"m2","parent_id":"m1","input_run_id":"run-a","message":{"role":"tool","tool_call_id":"t-old","content":"__FILE__:old-bad.txt"}}`,
		`{"kind":"run_end","run_id":"run-b","status":"waiting_for_input"}`,
		`{"kind":"message","id":"abandoned","parent_id":"m2","input_run_id":"run-b","message":{"role":"assistant","content":"rewound"}}`,
		`{"kind":"rewind_marker","target_id":"m2"}`,
		`{"kind":"ask_user_answer","id":"ans1","parent_id":"m2","run_id":"run-b","data":{"tool_call_id":"ask-1"}}`,
		`{"kind":"message","id":"m3","parent_id":"ans1","input_run_id":"run-b","message":{"role":"assistant","tool_calls":[{"id":"t-b","function":{"name":"Bash","arguments":"{\"description\":\"check\"}"}},{"id":"ask-2","function":{"name":"AskUserQuestion","arguments":"{}"}}]}}`,
		`{"kind":"message","id":"m4","parent_id":"m3","input_run_id":"run-b","message":{"role":"tool","tool_call_id":"t-b","content":"__FILE__:run-b-ok.txt"}}`,
		`{"kind":"run_end","run_id":"run-b","status":"completed","output":"all done"}`,
		`{"kind":"run_start","run_id":"run-c","model_recovery_from":"run-b","run_spec":{"private":true},"recovery_request":{"secret":true}}`,
		"",
	}, "\n")
	// Append an unfinished partial UTF-8 suffix after the last newline to verify live-root tolerance.
	rawLog := append([]byte(log), 0xe4, 0xb8)
	if err := os.WriteFile(filepath.Join(root, "session.jsonl"), rawLog, 0o600); err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}

	runRec := httptest.NewRecorder()
	runReq := requestForHistory("/api/sessions/s1/runs/run-b")
	runReq.SetPathValue("session_id", "s1")
	runReq.SetPathValue("run_id", "run-b")
	handler.RunResult(runRec, runReq)
	if runRec.Code != http.StatusOK {
		t.Fatalf("RunResult status=%d body=%s", runRec.Code, runRec.Body)
	}
	runGot := decodeResponse(t, runRec).(map[string]any)
	if runGot["status"] != "completed" || runGot["output"] != "all done" {
		t.Fatalf("expected latest run_end, got %#v", runGot)
	}

	msgRec := httptest.NewRecorder()
	handler.Messages(msgRec, requestForHistory("/api/sessions/s1/messages?input_run_id=run-b"))
	if msgRec.Code != http.StatusOK {
		t.Fatalf("Messages(input_run_id) status=%d body=%s", msgRec.Code, msgRec.Body)
	}
	msgItems := decodeResponse(t, msgRec).([]any)
	if len(msgItems) != 3 {
		t.Fatalf("expected [ans1, m3, m4] on active branch, got %#v", msgItems)
	}
	if msgItems[0].(map[string]any)["id"] != "ans1" || msgItems[1].(map[string]any)["id"] != "m3" || msgItems[2].(map[string]any)["id"] != "m4" {
		t.Fatalf("unexpected filtered message ids: %#v", msgItems)
	}
	toolMsg := msgItems[2].(map[string]any)["message"].(map[string]any)
	if toolMsg["content"] != "materialized-b" {
		t.Fatalf("expected externalized tool result for run-b to materialize, got %#v", toolMsg)
	}

	toolRec := httptest.NewRecorder()
	handler.Messages(toolRec, requestForHistory("/api/sessions/s1/messages?tool_call_id=ask-2"))
	if toolRec.Code != http.StatusOK {
		t.Fatalf("Messages(tool_call_id) status=%d body=%s", toolRec.Code, toolRec.Body)
	}
	toolItems := decodeResponse(t, toolRec).([]any)
	if len(toolItems) != 2 || toolItems[0].(map[string]any)["id"] != "ans1" || toolItems[1].(map[string]any)["id"] != "m3" {
		t.Fatalf("expected resumed ask_user_answer + source tool_calls entry, got %#v", toolItems)
	}

	for _, query := range []string{"scope=inputs", "input_run_id=run-c"} {
		response := httptest.NewRecorder()
		handler.Messages(response, requestForHistory("/api/sessions/s1/messages?"+query))
		if response.Code != http.StatusOK || strings.Contains(response.Body.String(), "run_spec") ||
			strings.Contains(response.Body.String(), "recovery_request") ||
			!strings.Contains(response.Body.String(), `"model_recovery_from":"run-b"`) {
			t.Fatalf("%s: status=%d body=%s", query, response.Code, response.Body.String())
		}
	}
	for _, query := range []string{"scope=", "scope=all", "scope=inputs&input_run_id=run-b"} {
		response := httptest.NewRecorder()
		handler.Messages(response, requestForHistory("/api/sessions/s1/messages?"+query))
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "invalid_history_query") {
			t.Fatalf("%s: status=%d body=%s", query, response.Code, response.Body.String())
		}
	}

	badRec := httptest.NewRecorder()
	handler.Messages(badRec, requestForHistory("/api/sessions/s1/messages?input_run_id="))
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty input_run_id, got %d body=%s", badRec.Code, badRec.Body)
	}
}

func TestMessagesInputsMatchesSnapshotAcrossRewind(t *testing.T) {
	workspace := t.TempDir()
	dir := filepath.Join(workspace, "s1", ".blade", "history")
	for _, dir := range []string{dir, filepath.Join(workspace, "s1", "workspace")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	journal := strings.Join([]string{
		`{"kind":"message","id":"u","message":{"role":"user","content":"first"}}`,
		`{"kind":"ask_user_answer","id":"old-answer","parent_id":"u","data":{"answer":"abandoned"}}`,
		`{"kind":"rewind_marker","target_id":"u"}`,
		`{"kind":"ask_user_answer","id":"answer","parent_id":"u","data":{"answer":"active"}}`,
		`{"kind":"message","id":"next","parent_id":"answer","message":{"role":"user","content":"next"}}`,
		"",
	}, "\n")
	if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(journal), 0600); err != nil {
		t.Fatal(err)
	}
	file := NewFileHistoryLoader(workspace)
	snapshot, err := file.LoadRoot(t.Context(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	var expected string
	for _, loader := range []HistoryLoader{staticHistoryLoader{snapshot: snapshot}, file, &file} {
		handler, err := NewHistoryHandler(loader, nil)
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		handler.Messages(w, requestForHistory("/api/sessions/s1/messages?scope=inputs"))
		if w.Code != http.StatusOK {
			t.Fatalf("%T: HTTP %d: %s", loader, w.Code, w.Body)
		}
		entries := decodeResponse(t, w).([]any)
		var ids []any
		for _, entry := range entries {
			ids = append(ids, entry.(map[string]any)["id"])
		}
		if !reflect.DeepEqual(ids, []any{"u", "answer", "next"}) {
			t.Fatalf("%T: got %v", loader, ids)
		}
		if expected == "" {
			expected = w.Body.String()
		} else if w.Body.String() != expected {
			t.Fatalf("%T differs from snapshot: %s", loader, w.Body)
		}
	}
}

func TestDisplayHistoryMatchesFullLoader(t *testing.T) {
	root, path := replayFile(t, `{"kind":"session_header","id":"s1","log_seq":1}
{"kind":"run_start","log_seq":2,"run_spec":{"system_prompt":"frozen"}}
{"kind":"message","id":"u","log_seq":3,"message":{"role":"user","content":"hello"}}
{"kind":"message","id":"a","parent_id":"u","log_seq":4,"message":{"role":"assistant","content":[{"type":"text","text":"world"}],"tool_calls":[{"function":{"name":"Read"}}],"_usage":{"total_tokens":9007199254740995}}}
{"kind":"message","id":"tool","parent_id":"a","log_seq":5,"message":{"role":"tool","content":"__FILE__:body.txt"}}
{"kind":"ask_user_answer","id":"answer","parent_id":"tool","log_seq":6,"data":{"answer":"yes"}}
{"kind":"mark_deprecated","entry_ids":["a","tool"],"log_seq":7}
{"kind":"restore_deprecated","entry_ids":["tool"],"log_seq":8}
{"kind":"turn_timing","id":"detached","log_seq":9}
{"kind":"rewind_marker","target_id":"a","log_seq":10}
{"kind":"message","id":"other","parent_id":"a","activate_branch":false,"log_seq":11,"message":{"role":"assistant","content":"other","_usage":{"total_tokens":9007199254740996,"legacy":NaN}}}
{"kind":"step_end","log_seq":12}
`)
	dir := filepath.Join(filepath.Dir(path), "tool-results")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "body.txt"), []byte("result\r\nbody"), 0600); err != nil {
		t.Fatal(err)
	}
	loader := NewFileHistoryLoader(root)
	old, err := loader.LoadRoot(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	fast, err := loader.LoadDisplayHistory(context.Background(), "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(fast.Entries) != 8 {
		t.Fatalf("kept %d records, want 8", len(fast.Entries))
	}
	want, err := listHistory(old)
	if err != nil {
		t.Fatal(err)
	}
	got, err := listHistory(fast)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("display history changed: %v\ngot: %#v\nwant: %#v", err, got, want)
	}
}

func TestHistoryPageMatchesActiveNonDeprecatedNodes(t *testing.T) {
	root, path := replayFile(t, `{"kind":"session_header","id":"s1","log_seq":1}
{"kind":"message","id":"u","log_seq":2,"message":{"role":"user","content":"question"}}
{"kind":"message","id":"old","parent_id":"u","log_seq":3,"message":{"role":"assistant","content":"old","_usage":{"total_tokens":9007199254740995}}}
{"kind":"rewind_marker","target_id":"u","log_seq":4}
{"kind":"context","id":"context","parent_id":"u","log_seq":5,"message":{"role":"user","content":"injected"}}
{"kind":"message","id":"a","parent_id":"context","log_seq":6,"message":{"role":"assistant","content":[{"type":"text","text":"working"}],"tool_calls":[{"function":{"name":"Read"}}],"_usage":{"total_tokens":9007199254740998}}}
{"kind":"message","id":"tool","parent_id":"a","log_seq":7,"message":{"role":"tool","content":"__FILE__:tool.txt"}}
{"kind":"message","id":"hidden","parent_id":"tool","log_seq":8,"message":{"role":"assistant","content":"hidden"}}
{"kind":"mark_deprecated","entry_ids":["hidden","tool"],"log_seq":9}
{"kind":"restore_deprecated","entry_ids":["tool"],"log_seq":10}
`)
	dir := filepath.Join(filepath.Dir(path), "tool-results")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tool.txt"), []byte("tool result"), 0600); err != nil {
		t.Fatal(err)
	}
	database := sessionHandlerDB(t)
	if _, err := database.Exec(`INSERT INTO sessions (id,intent,status,created_at,updated_at,user_id) VALUES ('s1','','created','','','u1')`); err != nil {
		t.Fatal(err)
	}
	migration, err := os.ReadFile("../../../server/alembic/versions/e74c92b1a603_session_history_projection.py")
	if err != nil {
		t.Fatal(err)
	}
	for _, ddl := range strings.Split(string(migration), `"""`) {
		if strings.HasPrefix(strings.TrimSpace(ddl), "CREATE TABLE") {
			if _, err := database.Exec(ddl); err != nil {
				t.Fatal(err)
			}
		}
	}
	loader := NewFileHistoryLoader(root)
	loader.Projection = sessions.NewHistoryProjection(database)
	h, err := NewHistoryHandler(loader, nil)
	if err != nil {
		t.Fatal(err)
	}
	get := func(query string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		h.History(w, requestForHistory("/api/sessions/s1/history"+query))
		if w.Code != http.StatusOK {
			t.Fatalf("%s status=%d body=%s", query, w.Code, w.Body)
		}
		return decodeResponse(t, w).(map[string]any)
	}
	check := func() {
		t.Helper()
		full := get("")
		byID := make(map[string]map[string]any)
		for _, raw := range full["nodes"].([]any) {
			node := raw.(map[string]any)
			byID[node["id"].(string)] = node
		}
		active := map[string]bool{}
		for id, _ := full["active_branch"].(string); id != ""; {
			active[id] = true
			id, _ = byID[id]["parent_id"].(string)
		}
		want := []any{}
		for _, raw := range full["nodes"].([]any) {
			node := raw.(map[string]any)
			role := node["role"]
			if active[node["id"].(string)] && node["kind"] != "context" && node["is_deprecated"] == false &&
				(role == "user" || role == "assistant" || role == "tool") {
				want = append(want, node)
			}
		}
		for offset := 0; offset <= len(want)+1; offset++ {
			page := get(fmt.Sprintf("?offset=%d&limit=1", offset))
			if !reflect.DeepEqual(page["nodes"], want[min(offset, len(want)):min(offset+1, len(want))]) ||
				page["total"] != float64(len(want)) {
				t.Fatalf("page %d: %+v; full filtered: %+v", offset, page, want)
			}
		}
	}
	check()
	var refs int
	if err := database.QueryRow(`SELECT COUNT(*) FROM session_history_query_refs WHERE ref_kind='history_node'`).Scan(&refs); err != nil || refs != 3 {
		t.Fatalf("expected three durable page offsets, got %d: %v", refs, err)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(`{"kind":"message","id":"next","parent_id":"hidden","log_seq":11,"message":{"role":"assistant","content":"next","_usage":{"total_tokens":9007199254741005}}}
{"kind":"mark_deprecated","entry_ids":["a"],"log_seq":12}
`)
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		t.Fatal(err, closeErr)
	}
	check()
	// The journal fallback must give the same page if the projection is unavailable.
	h.loader = NewFileHistoryLoader(root)
	check()
}
