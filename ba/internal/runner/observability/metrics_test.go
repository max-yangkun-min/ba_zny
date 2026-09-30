package observability

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRunnerOwnsChatAndStreamMetricFamilies(t *testing.T) {
	counter := func(name string) float64 {
		t.Helper()
		families, err := Registry.Gather()
		if err != nil {
			t.Fatal(err)
		}
		for _, family := range families {
			if family.GetName() == name {
				var total float64
				for _, metric := range family.Metric {
					total += metric.GetCounter().GetValue()
				}
				return total
			}
		}
		return 0
	}
	started, ended, chars, events := counter("blade_agent_chat_started_total"), counter("blade_agent_chat_completed_total"), counter("blade_agent_llm_delta_chars_total"), counter("blade_agent_llm_delta_events_total")
	RunStart(false, false)
	LLMDelta(5)
	Stage("build_prompt", time.Millisecond)
	FirstDelta(time.Millisecond)
	RunEnd("completed", time.Millisecond)
	if counter("blade_agent_chat_started_total") != started+1 || counter("blade_agent_chat_completed_total") != ended+1 || counter("blade_agent_llm_delta_chars_total") != chars+5 || counter("blade_agent_llm_delta_events_total") != events+1 {
		t.Fatal("a single run/delta must increment each runner metric once")
	}
	response := httptest.NewRecorder()
	Handler().ServeHTTP(response, httptest.NewRequest("GET", "/metrics", nil))
	body := response.Body.String()
	for _, name := range []string{"blade_agent_chat_started_total", `blade_agent_chat_completed_total{status="completed"}`, "blade_agent_llm_delta_chars_total", `blade_agent_stage_duration_seconds_count{stage="build_prompt"}`, "blade_agent_stream_first_delta_seconds_count"} {
		if !strings.Contains(body, name) {
			t.Fatalf("missing runner family %s", name)
		}
	}
	if strings.Contains(body, "blade_agent_native_") || strings.Contains(body, "blade_agent_server_") {
		t.Fatal("runner must not duplicate Python native/server metric families")
	}
}

func TestResumeRestoresActiveGaugesWithoutCountingAnotherStart(t *testing.T) {
	values := func() map[string]float64 {
		t.Helper()
		families, err := Registry.Gather()
		if err != nil {
			t.Fatal(err)
		}
		result := map[string]float64{}
		for _, family := range families {
			for _, metric := range family.Metric {
				result[family.GetName()] += metric.GetGauge().GetValue() + metric.GetCounter().GetValue()
			}
		}
		return result
	}
	for _, headless := range []bool{false, true} {
		before := values()
		RunStart(headless, true)
		during := values()
		RunEnd("completed", time.Millisecond)
		after := values()
		if during["blade_agent_chat_started_total"] != before["blade_agent_chat_started_total"] {
			t.Fatal("resume counted as a new logical run")
		}
		for _, name := range []string{"blade_agent_chat_active", "blade_agent_runner_sessions"} {
			if during[name] != before[name]+1 || after[name] != before[name] {
				t.Fatalf("resume gauge %s: before=%v active=%v after=%v", name, before[name], during[name], after[name])
			}
		}
	}
}
