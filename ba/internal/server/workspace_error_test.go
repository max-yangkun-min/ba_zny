package server

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type workspaceTestError struct{ error }

func (err workspaceTestError) Unwrap() error { return err.error }

func TestWriteWorkspaceError(t *testing.T) {
	const sensitive = "secret-in-upstream-detail"
	for _, tt := range []struct {
		name    string
		err     error
		archive bool
		want    int
		code    codes.Code
	}{
		{"deadline", status.Error(codes.DeadlineExceeded, sensitive), false, http.StatusGatewayTimeout, codes.DeadlineExceeded},
		{"archive deadline", archiveRPCError(status.Error(codes.DeadlineExceeded, sensitive)), true, http.StatusGatewayTimeout, codes.DeadlineExceeded},
		{"unavailable", status.Error(codes.Unavailable, sensitive), false, http.StatusServiceUnavailable, codes.Unavailable},
		{"resource exhaustion", status.Error(codes.ResourceExhausted, sensitive), false, http.StatusServiceUnavailable, codes.ResourceExhausted},
		{"unknown", errors.New(sensitive), false, http.StatusInternalServerError, codes.Unknown},
		{"archive resource exhaustion", archiveRPCError(status.Error(codes.ResourceExhausted, sensitive)), true, http.StatusServiceUnavailable, codes.ResourceExhausted},
		{"archive too large", archiveRPCError(status.Error(codes.ResourceExhausted, "directory is too large to download")), true, http.StatusRequestEntityTooLarge, codes.Unknown},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var output bytes.Buffer
			saved := log.Writer()
			log.SetOutput(&output)
			t.Cleanup(func() { log.SetOutput(saved) })

			recorder := httptest.NewRecorder()
			writeWorkspaceError(recorder, workspaceTestError{tt.err}, tt.archive)
			if recorder.Code != tt.want || strings.Contains(recorder.Body.String(), sensitive) {
				t.Fatalf("response = %d %s, want status %d and safe detail", recorder.Code, recorder.Body, tt.want)
			}
			if got := output.String(); tt.want >= 500 {
				for _, field := range []string{"workspace_file_error", fmt.Sprintf("status=%d", tt.want), "rpc_code=" + tt.code.String()} {
					if !strings.Contains(got, field) {
						t.Errorf("log = %q, missing %q", got, field)
					}
				}
				if strings.Contains(got, sensitive) {
					t.Error("log exposed the raw upstream error")
				}
			} else if strings.Contains(got, "workspace_file_error") {
				t.Errorf("unexpected diagnostic for %d: %s", tt.want, got)
			}
		})
	}
}
