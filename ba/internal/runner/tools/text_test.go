package tools

import (
	"crypto/md5"
	"fmt"
	"strings"
	"testing"
)

func TestPlainReadMatchesPythonPagingAndChecksum(t *testing.T) {
	content := "one\ntwo\nthree\n"
	page, err := fakeTextPage([]byte(content), 1, 1, nil)
	if err != nil {
		t.Fatal(err)
	}
	result := formatTextPage("note.txt", page, 2, 1)
	want := "     2\ttwo\n\n（文件共 3 行，已显示第 2-2 行。使用 offset 和 limit 参数读取其余部分。）" +
		fmt.Sprintf("\n\n[checksum: %x]", md5.Sum([]byte(content)))
	if result.Output != want || result.Metadata["total_lines"] != 3 {
		t.Fatalf("plain Read mismatch: %+v", result)
	}
	page, err = fakeTextPage([]byte(strings.Repeat(strings.Repeat("a", 300)+"\n", 100)), 0, 2000, nil)
	if err != nil {
		t.Fatal(err)
	}
	large := formatTextPage("data.json", page, 1, 2000)
	if large.Metadata["large_file"] != true || !strings.Contains(large.Output, "jq '<表达式>'") {
		t.Fatalf("large text should point at bounded CLI queries: %+v", large)
	}
}
