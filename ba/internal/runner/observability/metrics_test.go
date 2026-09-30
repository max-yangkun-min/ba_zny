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
	RunStart()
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
