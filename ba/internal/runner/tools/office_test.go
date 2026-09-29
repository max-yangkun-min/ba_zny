package tools

import (
	"strings"
	"testing"
)

func TestOfficeGuidanceAndBoundedPreview(t *testing.T) {
	legacy := officeGuidance("/tmp/old.xls", ".xls", "", "", true)
	for _, want := range []string{"LibreOffice", "--convert-to xlsx", "officecli view", "duckdb", "LIMIT 20"} {
		if !strings.Contains(legacy.Output, want) {
			t.Fatalf("legacy guidance is missing %q", want)
		}
	}
	if legacy.Metadata["complete"] != false {
		t.Fatalf("legacy Office document must require conversion: %+v", legacy.Metadata)
	}
	preview := officeGuidance("slides.pptx", ".pptx", "outline", strings.Repeat("中", 22000), true)
	if !strings.Contains(preview.Output, "预览已截断") || !strings.Contains(preview.Output, "'/slide[1]'") {
		t.Fatal("truncated preview must show range guidance")
	}
	if len(preview.Output) > documentOutputMaxBytes {
		t.Fatalf("guidance exceeds output budget: %d", len(preview.Output))
	}
	bounded := boundDocumentOutput(strings.Repeat("中", 30000))
	if len(bounded) > documentOutputMaxBytes || !strings.Contains(bounded, "超过 64 KiB") {
		t.Fatal("document output must be bounded on a UTF-8 boundary")
	}
}
