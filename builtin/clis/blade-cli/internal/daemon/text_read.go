package daemon

import (
	"bufio"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"syscall"

	textunicode "golang.org/x/text/encoding/unicode"
)

// This operation returns the Read tool's bounded display page, never the
// source file. Binary reads and attachment reads retain read_file.
type textReadParams struct {
	readFileParams
	Offset int `json:"offset"`
	Limit  int `json:"limit"`
}

type textReadResult struct {
	Content      string `json:"content"`
	ContentChars int    `json:"content_chars"`
	TotalLines   int    `json:"total_lines"`
	Checksum     string `json:"checksum"`
}

func (s *Server) readTextRequest(params json.RawMessage) response {
	var p textReadParams
	if err := json.Unmarshal(params, &p); err != nil || p.Offset < 0 || p.Limit < 1 {
		return response{OK: false, Code: "bad_params", Error: "read_text requires a nonnegative offset and positive limit"}
	}
	path, err := s.resolveFilePath(p.Path, p.Root, true, p.AgentAccess)
	if err != nil {
		return errorResponse(err)
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return errorResponse(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return errorResponse(err)
	}
	if !info.Mode().IsRegular() {
		return errorResponse(fmt.Errorf("text reads require a regular file"))
	}
	result, err := readTextPage(file, p.Offset, p.Limit)
	if err != nil {
		return errorResponse(err)
	}
	return response{OK: true, Result: result}
}

func readTextPage(source io.Reader, offset, limit int) (textReadResult, error) {
	const maxLineChars, maxPageChars = 2000, 20000
	var result textReadResult
	// Use the same UTF-8 replacement decoder as the runner Edit path.
	reader := bufio.NewReaderSize(textunicode.UTF8.NewDecoder().Reader(source), 32*1024)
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
			return textReadResult{}, err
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
