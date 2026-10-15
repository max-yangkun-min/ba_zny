package daemon

import (
	"reflect"
	"testing"
)

func TestStripRootFlags(t *testing.T) {
	cases := []struct {
		name string
		in   []string
		want []string
	}{
		{"no flags", []string{"blade", "capture", "list"}, []string{"blade", "capture", "list"}},
		{"json before subcommand", []string{"blade", "--json", "capture", "start", "--name", "Feishu"}, []string{"blade", "capture", "start", "--name", "Feishu"}},
		{"json after subcommand", []string{"blade", "capture", "start", "--json", "--name", "Feishu"}, []string{"blade", "capture", "start", "--name", "Feishu"}},
		{"jq with value", []string{"blade", "--jq", ".foo", "capture", "list"}, []string{"blade", "capture", "list"}},
		{"jq equals form", []string{"blade", "--jq=.foo", "capture", "list"}, []string{"blade", "capture", "list"}},
		{"api flags", []string{"blade", "--api-url", "http://x", "--api-token", "t", "capture", "status"}, []string{"blade", "capture", "status"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := stripRootFlags(c.in)
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("stripRootFlags(%v) = %v, want %v", c.in, got, c.want)
			}
		})
	}
}

func TestIsCaptureCommandHonorsRootFlags(t *testing.T) {
	s := &Server{}
	cases := []struct {
		command string
		want    bool
	}{
		{"blade capture list", true},
		{"blade --json capture start --name Feishu", true},
		{"blade capture start --json --name Feishu", true},
		{"blade --jq '.[0]' capture status", true},
		{"blade memory list", false},
		{"blade --json memory list", false},
		{"blade", false},
	}
	for _, c := range cases {
		if got := s.isCaptureCommand(c.command); got != c.want {
			t.Errorf("isCaptureCommand(%q) = %v, want %v", c.command, got, c.want)
		}
	}
}

func TestCaptureClientInvocationIsNotIntercepted(t *testing.T) {
	s := &Server{}
	for _, command := range []string{
		"blade capture --help",
		"blade capture start --help",
		"blade capture --computer mac list",
		"blade capture screenshot --computer=mac --id 1 --output /tmp/window.png",
	} {
		if s.isCaptureCommand(command) {
			t.Errorf("client invocation intercepted: %s", command)
		}
	}
}

func TestCaptureTasksBelongToRequestingSession(t *testing.T) {
	s := &Server{captureTasks: map[string]*captureTask{
		"cap_other": {StreamID: "cap_other", SessionID: "other", cancel: func() { t.Fatal("cancelled other session") }},
	}}
	rows, err := s.captureStatus("mine")
	if err != nil || len(rows) != 0 {
		t.Fatalf("status = %v, %v", rows, err)
	}
	if _, err := s.captureStop([]string{"cap_other"}, "mine"); err == nil {
		t.Fatal("stopped other session capture")
	}
	if s.captureTasks["cap_other"] == nil {
		t.Fatal("deleted other session capture")
	}
}
