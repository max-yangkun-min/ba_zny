package daemonrpc

import (
	"bufio"
	"crypto/md5"
	"encoding/hex"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// ReadTextPage formats an already UTF-8 decoded stream identically for local
// workspace reads and execution-daemon reads.
func ReadTextPage(source io.Reader, offset, limit int) (TextPage, error) {
	const maxLineChars, maxPageChars = 2000, 20000
	var result TextPage
	// Use the same UTF-8 replacement decoder as the runner Edit path.
	reader := bufio.NewReaderSize(source, 32*1024)
	digest := md5.New()
	hashed := bufio.NewWriterSize(digest, 32*1024)
	var line [maxLineChars]rune
	lineChars, keptChars := 0, 0
	var output strings.Builder
	previousCR := false
	selected := func() bool { return result.TotalLines >= offset && result.TotalLines-offset < limit }
	finishLine := func() {
		result.TotalLines++
		if result.TotalLines-1 < offset || result.TotalLines-1-offset >= limit {
			lineChars = 0
			return
		}
		prefixChars := max(6, len(strconv.Itoa(result.TotalLines))) + 1
		count := prefixChars + min(lineChars, maxLineChars)
		if lineChars > maxLineChars {
			count += len("... (truncated)")
		}
		separator := ""
		if result.ContentChars > 0 {
			separator = "\n"
			count++
		}
		result.ContentChars += count
		if keptChars < maxPageChars {
			text := separator + fmt.Sprintf("%6d\t%s", result.TotalLines, string(line[:min(lineChars, maxLineChars)]))
			if lineChars > maxLineChars {
				text += "... (truncated)"
			}
			for _, r := range text {
				if keptChars == maxPageChars {
					break
				}
				output.WriteRune(r)
				keptChars++
			}
		}
		lineChars = 0
	}
	for {
		r, _, err := reader.ReadRune()
		if err == io.EOF {
			break
		}
		if err != nil {
			return TextPage{}, err
		}
		_, _ = hashed.WriteRune(r)
		if r == '\n' && previousCR {
			previousCR = false
			continue
		}
		previousCR = r == '\r'
		switch r {
		case '\n', '\r', '\v', '\f', '\x1c', '\x1d', '\x1e', '\u0085', '\u2028', '\u2029':
			finishLine()
		default:
			if selected() && lineChars < maxLineChars {
				line[lineChars] = r
			}
			lineChars++
		}
	}
	if lineChars > 0 {
		finishLine()
	}
	_ = hashed.Flush() // hash.Hash.Write cannot fail.
	result.Content = output.String()
	if result.ContentChars > maxPageChars {
		result.Content = string([]rune(result.Content)[:1200])
	}
	result.Checksum = hex.EncodeToString(digest.Sum(nil))
	return result, nil
}
