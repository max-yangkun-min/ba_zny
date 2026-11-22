package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type unformattedRunError struct{ cause error }

func (e *unformattedRunError) Error() string { panic("error text must not be logged") }
func (e *unformattedRunError) Unwrap() error { return e.cause }

func TestLogRunFailurePreservesSafeHTTPDetails(t *testing.T) {
	const secret = "secret-body-token-marker"
	for _, route := range []string{
		"/internal/runner/prepare",
		"/internal/runner/prepare",
		"/internal/runner/prepare",
		"/internal/runner/prepare",
		"/internal/daemon/call",
		"/internal/runner/prepare",
		"/internal/runner/prepare",
	} {
		t.Run(route, func(t *testing.T) {
			err := &PreclaimError{Err: &unformattedRunError{cause: &serverapi.StatusError{
				Path: route, Code: 503, Body: secret + " https://user:password@private.example/path?token=private",
			}}}
			record, line := captureRunFailure(t, err)
			if record["http_status"] != float64(503) || record["internal_route"] != route || record["error_category"] != "http_status" {
				t.Fatalf("missing safe HTTP fields: %v", record)
			}
			for _, forbidden := range []string{secret, "https://", "password", "private.example", "token="} {
				if strings.Contains(line, forbidden) {
					t.Fatalf("log contains forbidden marker %q", forbidden)
				}
			}
		})
	}
}

func TestLogRunFailureOmitsUnknownRoutesAndErrorText(t *testing.T) {
	for _, route := range []string{
		"/internal/runner/unknown-secret",
		"/internal/runner/prepare?token=secret",
		"https://user:secret@private.example/internal/runner/prepare",
		"/internal/runner/prepare?token=secret",
		"https://user:secret@private.example/internal/runner/prepare",
	} {
		t.Run(route, func(t *testing.T) {
			err := &PermanentError{Err: errors.Join(&unformattedRunError{}, &serverapi.StatusError{
				Path: route, Code: 401, Body: "secret-response-body",
			})}
			record, line := captureRunFailure(t, err)
			if record["http_status"] != float64(401) {
				t.Fatalf("missing HTTP status: %v", record)
			}
			if _, exists := record["internal_route"]; exists || strings.Contains(line, "secret") || strings.Contains(line, "https://") {
				t.Fatal("unknown route or error contents were logged")
			}
		})
	}
}

func TestLogRunFailureNonHTTPErrorKeepsExistingFields(t *testing.T) {
	record, _ := captureRunFailure(t, &PreclaimError{Err: &unformattedRunError{}})
	for _, key := range []string{"http_status", "internal_route", "error_category"} {
		if _, exists := record[key]; exists {
			t.Fatalf("non-HTTP error has unexpected %s", key)
		}
	}
}

func TestLogRunFailureTypedCategories(t *testing.T) {
	for category, cause := range map[string]error{
		"deadline":        context.DeadlineExceeded,
		"canceled":        context.Canceled,
		"user_limit":      runner.ErrUserLimit,
		"lease_held":      runner.ErrLeaseHeld,
		"history_busy":    sessions.ErrHistoryBusy,
		"draining":        errDraining,
		"history_changed": sessions.ErrHistoryChanged,
		"network":         &url.Error{URL: "https://private.example", Err: errors.New("secret")},
	} {
		t.Run(category, func(t *testing.T) {
			record, _ := captureRunFailure(t, &PreclaimError{Err: &unformattedRunError{cause: cause}})
			if record["error_category"] != category {
				t.Fatalf("error category = %v, want %s", record["error_category"], category)
			}
			level, message := "ERROR", "run failed"
			if category == "history_busy" || category == "lease_held" || category == "history_changed" {
				level, message = "WARN", "run waiting"
			}
			if record["level"] != level || record["msg"] != message {
				t.Fatalf("unexpected log level or message: %v", record)
			}
			if _, exists := record["http_status"]; exists {
				t.Fatal("sentinel error has unexpected HTTP status")
			}
			if _, exists := record["internal_route"]; exists {
				t.Fatal("sentinel error has unexpected route")
			}
		})
	}
}

func TestLogRunFailureInvalidHTTPStatusAndTypedNil(t *testing.T) {
	for _, code := range []int{-1, 0, 99, 600} {
		record, _ := captureRunFailure(t, &PreclaimError{Err: &serverapi.StatusError{Code: code}})
		if _, exists := record["http_status"]; exists {
			t.Fatalf("invalid HTTP status %d was logged", code)
		}
	}
	var status *serverapi.StatusError
	record, _ := captureRunFailure(t, &PreclaimError{Err: status})
	for _, key := range []string{"http_status", "internal_route", "error_category"} {
		if _, exists := record[key]; exists {
			t.Fatalf("typed nil has unexpected %s", key)
		}
	}
}

func captureRunFailure(t *testing.T, err error) (map[string]any, string) {
	t.Helper()
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	logRunFailure(logger, "session-test", "run-test", err)
	var record map[string]any
	if decodeErr := json.Unmarshal(output.Bytes(), &record); decodeErr != nil {
		t.Fatalf("invalid structured log: %v", decodeErr)
	}
	for key, want := range map[string]string{
		"session_id": "session-test", "run_id": "run-test", "error_type": fmt.Sprintf("%T", err),
	} {
		if record[key] != want {
			t.Fatalf("field %s = %v, want %s", key, record[key], want)
		}
	}
	return record, output.String()
}
