// Package observability exports runner metrics from an isolated registry.
// Go/process collectors are omitted because the 8020 gateway owns those names.
package observability

import (
	"net/http"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

var Registry = prometheus.NewRegistry()

var (
	chatActive     = prometheus.NewGauge(prometheus.GaugeOpts{Name: "blade_agent_chat_active", Help: "Active runner chat runs."})
	chatStarted    = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "blade_agent_chat_started_total", Help: "Started runner chat runs."}, []string{"source"})
	chatCompleted  = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "blade_agent_chat_completed_total", Help: "Completed runner chat runs."}, []string{"status"})
	chatDuration   = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_chat_duration_seconds", Help: "Runner chat duration in seconds.", Buckets: []float64{.5, 1, 2, 5, 10, 20, 60, 120, 300, 600}}, []string{"status"})
	stageDuration  = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_stage_duration_seconds", Help: "Runner stage duration in seconds.", Buckets: prometheus.DefBuckets}, []string{"stage"})
	llmDeltaChars  = prometheus.NewCounter(prometheus.CounterOpts{Name: "blade_agent_llm_delta_chars_total", Help: "Streamed LLM content characters."})
	llmDeltaEvents = prometheus.NewCounter(prometheus.CounterOpts{Name: "blade_agent_llm_delta_events_total", Help: "Streamed LLM delta events."})
	firstDelta     = prometheus.NewHistogram(prometheus.HistogramOpts{Name: "blade_agent_stream_first_delta_seconds", Help: "Time to first LLM delta in seconds.", Buckets: []float64{.1, .25, .5, 1, 2, 5, 10, 20, 60}})
	runSessions    = prometheus.NewGauge(prometheus.GaugeOpts{Name: "blade_agent_runner_sessions", Help: "Sessions held by runner."})
	runSteps       = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_runner_step_duration_seconds", Help: "Runner step duration.", Buckets: prometheus.DefBuckets}, []string{"status"})
	llmActive      = prometheus.NewGauge(prometheus.GaugeOpts{Name: "blade_agent_runner_llm_active", Help: "In-flight LLM requests."})
	llmErrors      = prometheus.NewCounter(prometheus.CounterOpts{Name: "blade_agent_runner_llm_errors_total", Help: "Failed LLM requests."})
	llmRetries     = prometheus.NewCounter(prometheus.CounterOpts{Name: "blade_agent_runner_llm_retries_total", Help: "Idle LLM retries."})
	toolDuration   = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_runner_tool_duration_seconds", Help: "Tool duration.", Buckets: prometheus.DefBuckets}, []string{"name", "status"})
	serverDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_runner_server_query_duration_seconds", Help: "Server query duration.", Buckets: prometheus.DefBuckets}, []string{"method", "status"})
	redisDuration  = prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "blade_agent_runner_redis_publish_duration_seconds", Help: "Redis publish duration.", Buckets: prometheus.DefBuckets}, []string{"status"})
	handoffs       = prometheus.NewCounter(prometheus.CounterOpts{Name: "blade_agent_runner_handoffs_total", Help: "Committed planned run handoffs."})
	draining       = prometheus.NewGauge(prometheus.GaugeOpts{Name: "blade_agent_runner_draining", Help: "Whether runner is draining."})
)

func init() {
	Registry.MustRegister(chatActive, chatStarted, chatCompleted, chatDuration, stageDuration, llmDeltaChars, llmDeltaEvents, firstDelta, runSessions, runSteps, llmActive, llmErrors, llmRetries, toolDuration, serverDuration, redisDuration, draining, handoffs)
}

func Handler() http.Handler {
	return promhttp.HandlerFor(Registry, promhttp.HandlerOpts{DisableCompression: true})
}
func RunStart(headless, resuming bool) {
	chatActive.Inc()
	runSessions.Inc()
	// A handoff restores ownership of the same durable run_start.
	if !resuming {
		source := "ui"
		if headless {
			source = "sdk"
		}
		chatStarted.WithLabelValues(source).Inc()
	}
}
func RunEnd(status string, duration time.Duration) {
	chatActive.Dec()
	runSessions.Dec()
	chatCompleted.WithLabelValues(status).Inc()
	chatDuration.WithLabelValues(status).Observe(duration.Seconds())
}
func Step(status string, duration time.Duration) {
	runSteps.WithLabelValues(status).Observe(duration.Seconds())
}
func Stage(name string, duration time.Duration) {
	stageDuration.WithLabelValues(name).Observe(duration.Seconds())
}
func LLMStart()                         { llmActive.Inc() }
func LLMEnd()                           { llmActive.Dec() }
func LLMError()                         { llmErrors.Inc() }
func LLMRetry()                         { llmRetries.Inc() }
func LLMDelta(chars int)                { llmDeltaChars.Add(float64(chars)); llmDeltaEvents.Inc() }
func FirstDelta(duration time.Duration) { firstDelta.Observe(duration.Seconds()) }
func Tool(name, status string, duration time.Duration) {
	toolDuration.WithLabelValues(name, status).Observe(duration.Seconds())
}
func ServerQuery(name, status string, duration time.Duration) {
	serverDuration.WithLabelValues(name, status).Observe(duration.Seconds())
}
func RedisPublish(status string, duration time.Duration) {
	redisDuration.WithLabelValues(status).Observe(duration.Seconds())
}
func SetDraining(value bool) {
	if value {
		draining.Set(1)
	} else {
		draining.Set(0)
	}
}

func Handoff() { handoffs.Inc() }
