package memory

import (
	"regexp"
	"strings"
	"sync"

	"github.com/go-ego/gse"
)

var conditionalNegative = regexp.MustCompile(`^((?:当|如果|若|遇到).{2,80}?)(?:时|，|,).{0,12}?(?:不要|避免|别|不能|不应|不要再)`)
var asciiWord = regexp.MustCompile(`[A-Za-z0-9_]+`)
var stop = termCounts(strings.Fields("， 。 ？ ? 的 了 和 与 或 在 给 我 你 他 她 它 要 先 再 写 说 做 用 按 时 是 应该 怎么 什么 如何 帮 一下 请 简短 回答 直接 即可 建议 偏好 顺序 组织 结构 格式 记录 使用 发现 一条 比较 好 当问 skill"))

// Load the built-in simplified and traditional dictionaries once. No external
// data, network access, or per-request dictionary initialization is required.
var segmenter = sync.OnceValues(func() (gse.Segmenter, error) {
	return gse.NewEmbed("zh", "alpha")
})

// Warmup initializes the shared offline dictionary before the first recall.
func Warmup() error {
	_, err := segmenter()
	return err
}

func tokenize(text string) ([]string, error) {
	if strings.TrimSpace(text) == "" {
		return nil, nil
	}
	cutter, err := segmenter()
	if err != nil {
		return nil, err
	}
	tokens := cutter.Cut(text, true)
	result := tokens[:0]
	seen := make(map[string]bool, len(tokens))
	for _, token := range tokens {
		token = strings.ToLower(strings.TrimSpace(token))
		if token != "" && stop[token] == 0 {
			result = append(result, token)
			seen[token] = true
		}
	}
	for _, token := range asciiWord.FindAllString(text, -1) {
		token = strings.ToLower(token)
		if !seen[token] && stop[token] == 0 {
			result = append(result, token)
			seen[token] = true
		}
	}
	return result, nil
}

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= 128 {
			return false
		}
	}
	return true
}
