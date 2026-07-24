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
