package serverapi

import (
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/prometheus/client_golang/prometheus"
)

var replacementOutcomes = prometheus.NewCounterVec(prometheus.CounterOpts{
	Name: "blade_agent_runner_context_fetch_total",
	Help: "Runner connector and subagent context fetch outcomes.",
}, []string{"source", "outcome"})

func init() { observability.Registry.MustRegister(replacementOutcomes) }

func observeReplacement(source, outcome string) {
	replacementOutcomes.WithLabelValues(source, outcome).Inc()
}

func replacementValue(kind, key, form, title, content string) *ContextValue {
	return &ContextValue{
		Content: content,
		Source: map[string]any{"kind": kind, "key": key, "form": form,
			"data": map[string]any{"replace_previous": true}},
		Display: map[string]any{"title": title},
	}
}
