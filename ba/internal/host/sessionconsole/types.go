// Package sessionconsole owns the sandbox-only console read model. No collector
// depends on the number of viewers and no operation creates or wakes a sandbox.
package sessionconsole

import (
	"github.com/blade-hq/blade-agent/ba/internal/host/sandboxmetrics"
	"time"
)

// Fixed precision keeps SQLite text timestamp comparisons chronologically ordered.
const timeFormat = "2006-01-02T15:04:05.000000000Z"

type Counts struct {
	DecodeTokens  int64    `json:"decode_tokens"`
	DecodeMS      float64  `json:"decode_duration_ms"`
	DecodeSamples int64    `json:"decode_samples"`
	Estimated     int64    `json:"estimated_turns"`
	Turns         int64    `json:"completed_turns"`
	Files         int64    `json:"artifact_files"`
	Calls         int64    `json:"calls"`
	Errors        int64    `json:"errors"`
	Tokens        int64    `json:"output_tokens"`
	Known         int64    `json:"usage_samples"`
	Rate          *float64 `json:"tokens_per_second"`
}

// Accumulate raw counters once for both catalogued and missing sessions.
func (c *Counts) add(other Counts) {
	c.Turns += other.Turns
	c.Estimated += other.Estimated
	c.Files += other.Files
	c.Calls += other.Calls
	c.Tokens += other.Tokens
	c.Known += other.Known
	c.Errors += other.Errors
	c.DecodeTokens += other.DecodeTokens
	c.DecodeMS += other.DecodeMS
	c.DecodeSamples += other.DecodeSamples
	c.Rate = nil
}

// Weight all contributing requests by their observed decode duration.
func (c *Counts) setDecodeRate() {
	c.Rate = nil
	if c.DecodeMS > 0 && c.DecodeSamples > 0 {
		rate := float64(c.DecodeTokens) * 1000 / c.DecodeMS
		c.Rate = &rate
	}
}

type Session struct {
	observed    bool
	ID          string   `json:"id,omitempty"`
	Key         string   `json:"key"`
	Number      string   `json:"number"`
	UserID      string   `json:"user_id,omitempty"`
	Username    string   `json:"username,omitempty"`
	DisplayName string   `json:"display_name,omitempty"`
	Intent      string   `json:"intent,omitempty"`
	Reasoning   string   `json:"reasoning_level,omitempty"`
	Model       string   `json:"model,omitempty"`
	Solution    string   `json:"solution_id,omitempty"`
	Source      string   `json:"source"`
	State       string   `json:"run_state"`
	Status      string   `json:"status"`
	Created     string   `json:"created_at"`
	Updated     string   `json:"updated_at"`
	Elapsed     float64  `json:"elapsed_seconds"`
	Counts      Counts   `json:"metrics"`
	Resources   []string `json:"resource_ids"`
	Pending     bool     `json:"backfilling"`
	Gap         bool     `json:"incomplete"`
}
type Snapshot struct {
	Node        string                           `json:"node_id"`
	Started     time.Time                        `json:"collection_started_at"`
	Sampled     time.Time                        `json:"sampled_at"`
	BusinessAt  time.Time                        `json:"business_watermark"`
	Status      string                           `json:"status"`
	Items       []Session                        `json:"items"`
	Resources   map[string]sandboxmetrics.Sample `json:"resources"`
	Backfilling int                              `json:"backfilling_sessions"`
	Total       int                              `json:"total"`
	Live        int                              `json:"live"`
	Online      int                              `json:"online_sandboxes"`
	Totals      Counts                           `json:"totals"`
	Page        int                              `json:"page"`
	PageSize    int                              `json:"page_size"`
}
type Options struct {
	User, Query, State  string
	AllUsers            bool
	Page, Size          int
	Offset              *int
	Presentation, Today bool
}

func parseTime(s string) time.Time { t, _ := time.Parse(time.RFC3339Nano, s); return t }
func Day(t time.Time) string {
	return t.In(time.FixedZone("Asia/Shanghai", 8*3600)).Format("2006-01-02")
}
func RunState(status, lease string, expiry string, now time.Time) string {
	// A child-fork resume can run while the persisted state still says waiting.
	if lease == "running" && parseTime(expiry).After(now) {
		return "live"
	}
	if status == "created" || status == "running" {
		return "stale"
	}
	if status == "waiting_for_input" {
		return "waiting"
	}
	return status
}
