package socketiogateway

import (
	"context"
	"encoding/json"
	"github.com/gorilla/websocket"
	"github.com/zishang520/socket.io/servers/socket/v3"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func legacyRecord(events ...map[string]any) map[string]any {
	return map[string]any{"type": "log:record", "log_seq": 7, "payload": map[string]any{"kind": "run_end", "events": events}}
}

func TestRunnerRawOutputRestoresLegacyPublicEvents(t *testing.T) {
	turn := map[string]any{"turn_id": "t", "sequence": 1, "role": "assistant", "status": "completed", "text": "answer", "tool_calls": []any{map[string]any{"id": "tool", "name": "Bash", "status": "done"}}}
	end := map[string]any{"status": "completed", "chat_run_id": "run", "result": map[string]any{"ok": true}}
	input := []map[string]any{
		{"type": "log:delta", "step_log_seq": 2, "delta_seq": 1, "payload": map[string]any{"events": []any{map[string]any{"type": "llm:content:delta", "payload": map[string]any{"content": "answer"}}}}},
		legacyRecord(map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}}, map[string]any{"type": "log:notification", "payload": map[string]any{"event": map[string]any{"type": "workspace:changed", "payload": map[string]any{"paths": []string{"out.txt"}}}}}, map[string]any{"type": "chat:end", "payload": end}),
	}
	packets := runnerPackets("s", input, false, runnerOutput{})
	if len(packets) != 4 {
		t.Fatalf("packets=%#v", packets)
	}
	for i, name := range []string{"turn:events", "turn:end", "turn:events", "chat:end"} {
		if packets[i].event != name {
			t.Fatal(packets)
		}
	}
	if packets[1].data["text"] != "answer" || !reflect.DeepEqual(packets[1].data["tool_calls"], turn["tool_calls"]) || !reflect.DeepEqual(packets[3].data["result"], end["result"]) {
		t.Fatal("lost snapshot/result", packets)
	}
	if _, mutated := turn["session_id"]; mutated {
		t.Fatal("mutated shared source")
	}
	for _, packet := range packets {
		if packet.data["session_id"] != "s" {
			t.Fatal(packet)
		}
		if packet.event == "turn:events" {
			for _, event := range packet.data["events"].([]map[string]any) {
				if strings.HasPrefix(event["type"].(string), "log:") || event["type"] == "turn:snapshot" {
					t.Fatal("unknown legacy envelope", event)
				}
			}
		}
	}
	modern := runnerPackets("s", input, false, runnerOutput{format: "log"})
	if len(modern) != 1 || !reflect.DeepEqual(modern[0].data["events"], input) {
		t.Fatal("log changed", modern)
	}
}

func TestRunnerRawInitialHeadlessDoesNotFinishOnHistoricalRun(t *testing.T) {
	end := legacyRecord(map[string]any{"type": "chat:end", "payload": map[string]any{"status": "completed", "chat_run_id": "old", "result": "old-result"}})
	if packets := runnerPackets("s", []map[string]any{end}, true, runnerOutput{}); len(packets) != 0 {
		t.Fatal("initial headless saw old result", packets)
	}
	for _, pair := range [][2]bool{{true, true}, {false, false}} {
		packets := runnerPackets("s", []map[string]any{end}, pair[0], runnerOutput{resume: pair[1]})
		if len(packets) != 1 || packets[0].event != "chat:end" || packets[0].data["chat_run_id"] != "old" {
			t.Fatal("live/reconnect end missing", packets)
		}
	}
	packets := runnerPackets("s", []map[string]any{{"type": "log:retract", "payload": map[string]any{}}}, false, runnerOutput{})
	if len(packets) != 1 || packets[0].event != "session:rewind" {
		t.Fatal("legacy rewrite reload missing", packets)
	}
}

func TestRunnerRawAndLogFormatsAcrossRealSocket(t *testing.T) {
	g := &Gateway{ctx: context.Background(), peers: map[string]*peer{}, io: newSocketServer()}
	connected := make(chan *peer, 1)
	g.io.On("connection", func(args ...any) {
		s := args[0].(*socket.Socket)
		p := &peer{socket: s, user: "owner", runnerOutput: map[string]runnerOutput{"modern": {format: "log"}}}
		g.mu.Lock()
		g.peers[string(s.Id())] = p
		g.mu.Unlock()
		connected <- p
	})
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	defer g.io.Close(nil)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	p := <-connected
	access := func(context.Context, string, string) (string, error) { return "owner", nil }
	input := []map[string]any{legacyRecord(map[string]any{"type": "chat:end", "payload": map[string]any{"chat_run_id": "r", "status": "completed", "result": "done"}})}
	for _, id := range []string{"legacy", "modern"} {
		if err := g.sendRunner(context.Background(), string(p.socket.Id()), id, input, false, nil, access); err != nil {
			t.Fatal(err)
		}
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		var values []any
		if err = json.Unmarshal(raw[strings.Index(string(raw), "["):], &values); err != nil {
			t.Fatal(err)
		}
		if id == "legacy" && (values[0] != "chat:end" || values[1].(map[string]any)["result"] != "done") {
			t.Fatal(values)
		}
		if id == "modern" && values[0] != "turn:events" {
			t.Fatal(values)
		}
	}
}

func TestRunnerRawDeliveryACKPrecedesStandaloneTerminal(t *testing.T) {
	g := &Gateway{ctx: context.Background(), peers: map[string]*peer{}, io: newSocketServer()}
	connected := make(chan *peer, 1)
	g.io.On("connection", func(args ...any) {
		s := args[0].(*socket.Socket)
		p := &peer{socket: s, user: "owner", runnerOutput: map[string]runnerOutput{"log": {format: "log"}}}
		g.mu.Lock()
		g.peers[string(s.Id())] = p
		g.mu.Unlock()
		connected <- p
	})
	server := httptest.NewServer(g.Handler())
	defer server.Close()
	defer g.io.Close(nil)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err = conn.WriteMessage(websocket.TextMessage, []byte(`40{}`)); err != nil {
		t.Fatal(err)
	}
	if _, _, err = conn.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	p := <-connected
	delta := map[string]any{"type": "llm:content:delta", "payload": map[string]any{"content": "short"}}
	largeDelta := map[string]any{"type": "llm:content:delta", "payload": map[string]any{"content": strings.Repeat("x", 300<<10)}}
	end := map[string]any{"type": "chat:end", "payload": map[string]any{"status": "completed", "chat_run_id": "r", "result": "done"}}
	for _, test := range []struct {
		id       string
		input    []map[string]any
		events   []string
		ackIndex int
	}{
		{"raw", []map[string]any{legacyRecord(largeDelta), legacyRecord(largeDelta, end)}, []string{"turn:events", "turn:events", "chat:end"}, 1},
		{"log", []map[string]any{legacyRecord(largeDelta), legacyRecord(largeDelta, delta, end)}, []string{"turn:events", "turn:events"}, 1},
		{"terminal", []map[string]any{legacyRecord(end)}, []string{"chat:end"}, -1},
	} {
		delivered := make(chan bool, 1)
		if err := g.sendRunner(context.Background(), string(p.socket.Id()), test.id, test.input, false, func(ok bool) { delivered <- ok }, func(context.Context, string, string) (string, error) { return "owner", nil }); err != nil {
			t.Fatal(err)
		}
		ackID := ""
		for index, want := range test.events {
			_, raw, err := conn.ReadMessage()
			if err != nil {
				t.Fatal(err)
			}
			bracket := strings.Index(string(raw), "[")
			if bracket < 2 || !strings.HasPrefix(string(raw), "42") {
				t.Fatal(string(raw))
			}
			var values []any
			if err = json.Unmarshal(raw[bracket:], &values); err != nil {
				t.Fatal(err)
			}
			if values[0] != want {
				t.Fatal(values)
			}
			currentACK := string(raw[2:bracket])
			if index == test.ackIndex {
				if currentACK == "" {
					t.Fatal("missing events ACK", string(raw))
				}
				ackID = currentACK
			} else if currentACK != "" {
				t.Fatal("legacy standalone event requested unsupported ACK", string(raw))
			}
		}
		if test.ackIndex < 0 {
			if _, pending := p.deliveryPending.Load(test.id); pending {
				t.Fatal("terminal without supported ACK kept a pending callback")
			}
			select {
			case <-delivered:
				t.Fatal("delivery fabricated without ACK")
			default:
			}
			continue
		}
		if err = conn.WriteMessage(websocket.TextMessage, []byte(`43`+ackID+`[]`)); err != nil {
			t.Fatal(err)
		}
		select {
		case ok := <-delivered:
			if !ok {
				t.Fatal("delivery not confirmed")
			}
		case <-time.After(time.Second):
			t.Fatal("events ACK did not complete observation")
		}
	}
}

func TestPlanUpdateKeepsLogGraphAndAdaptsRawSnapshot(t *testing.T) {
	turn := map[string]any{"turn_id": "plan-1", "blocks": []any{map[string]any{
		"type": "plan_update", "content": map[string]any{"plan_id": "p", "title": "Plan", "phase": "executing", "revision": 2,
			"nodes": []map[string]any{{"id": "a", "label": "Stage"}, {"id": "b", "label": "Step", "parent_id": "a", "status": "running"}}},
	}}}
	events := []map[string]any{legacyRecord(map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})}
	encode := func(format string) string {
		t.Helper()
		packets := runnerPackets("s", events, false, runnerOutput{format: format})
		var data strings.Builder
		for _, packet := range packets {
			raw, err := json.Marshal(packet.data)
			if err != nil {
				t.Fatal(err)
			}
			data.Write(raw)
		}
		return data.String()
	}
	raw := encode("raw")
	if !strings.Contains(raw, `"type":"plan_status"`) || strings.Contains(raw, "plan_update") ||
		!strings.Contains(raw, "objective: Plan") || !strings.Contains(raw, "Stage · Step") ||
		!strings.Contains(raw, `"1":"running"`) {
		t.Fatalf("raw did not receive a renderable legacy plan: %s", raw)
	}
	graph := encode("log")
	if !strings.Contains(graph, `"type":"plan_update"`) || strings.Contains(graph, "plan_status") {
		t.Fatalf("log did not retain the graph: %s", graph)
	}
}

func TestRawQuestionSnapshotClosesTheSameTurn(t *testing.T) {
	for _, status := range []string{"awaiting_answer", "done", "cancelled"} {
		turn := map[string]any{
			"turn_id": "original-question", "sequence": 1,
			"tool_calls": []any{map[string]any{"id": "q", "tool_name": "AskUserQuestion", "status": status}},
		}
		record := legacyRecord(map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})
		for _, replayed := range []bool{false, true} {
			packets := runnerPackets("s", []map[string]any{record}, replayed, runnerOutput{resume: replayed})
			if len(packets) != 1 || packets[0].event != "turn:end" ||
				packets[0].data["turn_id"] != turn["turn_id"] || !reflect.DeepEqual(packets[0].data["tool_calls"], turn["tool_calls"]) {
				t.Fatalf("raw question snapshot (replayed=%t, status=%q): %+v", replayed, status, packets)
			}
		}
	}
}

func TestRunnerRawSkipsReplayedRetractToAvoidRewindLoop(t *testing.T) {
	retract := map[string]any{"type": "log:retract", "payload": map[string]any{"active_plan": nil, "active_branch_tip": "tip-1"}}
	turn := map[string]any{"turn_id": "t1", "sequence": 1, "role": "assistant", "status": "completed", "text": "hello"}
	snapshot := legacyRecord(map[string]any{"type": "turn:snapshot", "payload": map[string]any{"turn": turn}})

	for _, output := range []runnerOutput{{}, {format: "raw"}, {format: "raw", resume: true}} {
		if packets := runnerPackets("s", []map[string]any{retract}, true, output); len(packets) != 0 {
			t.Fatalf("replayed raw retract (%+v) emitted unexpected packets: %+v", output, packets)
		}
		packets := runnerPackets("s", []map[string]any{retract, snapshot}, true, output)
		if len(packets) != 1 || packets[0].event != "turn:end" || packets[0].data["turn_id"] != "t1" {
			t.Fatalf("replayed raw retract+snapshot (%+v) unexpected packets: %+v", output, packets)
		}
	}

	// Live retract must still trigger a single rewind reload for legacy raw clients.
	live := runnerPackets("s", []map[string]any{retract}, false, runnerOutput{format: "raw"})
	if len(live) != 1 || live[0].event != "session:rewind" || live[0].data["replayed"] != false {
		t.Fatalf("live raw retract did not emit session:rewind: %+v", live)
	}

	// Modern log clients must continue receiving replayed log:retract unchanged.
	modern := runnerPackets("s", []map[string]any{retract}, true, runnerOutput{format: "log"})
	if len(modern) != 1 || modern[0].event != "turn:events" || modern[0].data["replayed"] != true ||
		!reflect.DeepEqual(modern[0].data["events"], []map[string]any{retract}) {
		t.Fatalf("modern log client lost replayed log:retract: %+v", modern)
	}
}
