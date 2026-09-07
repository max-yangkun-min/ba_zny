package workspace

import "testing"

func TestSplitFilenameMatchesPathlibSuffixes(t *testing.T) {
	tests := []struct {
		name   string
		stem   string
		suffix string
	}{
		{name: ".config.json", stem: ".config", suffix: ".json"},
		{name: ".config.tar.gz", stem: ".config", suffix: ".tar.gz"},
		{name: ".env", stem: ".env", suffix: ""},
		{name: "foo..bar", stem: "foo", suffix: "..bar"},
		{name: "a..b.c", stem: "a", suffix: "..b.c"},
		{name: "foo.tar.gz", stem: "foo", suffix: ".tar.gz"},
		{name: "report.", stem: "report.", suffix: ""},
		{name: "foo...", stem: "foo...", suffix: ""},
		{name: "foo", stem: "foo", suffix: ""},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			stem, suffix := SplitFilename(test.name)
			if stem != test.stem || suffix != test.suffix {
				t.Fatalf("SplitFilename(%q) = (%q, %q), want (%q, %q)", test.name, stem, suffix, test.stem, test.suffix)
			}
		})
	}
}
