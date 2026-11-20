package tools

import (
	"context"
	"fmt"
	"regexp"
	"strings"
)

func (d *Dispatcher) bashInput(args map[string]any) (string, string, map[string]string, error) {
	command := textArg(args, "command")
	if command == "" {
		return "", "", nil, fmt.Errorf("command 参数必填")
	}
	if textArg(args, "description") == "" {
		return "", "", nil, fmt.Errorf("description 参数必填：这次调用漏填了 description 字段，补上一句话说明这条命令要做什么（command 和其它参数不用变），重新调用")
	}
	if unquotedBackground(command) {
		return "", "", nil, fmt.Errorf("请移除 shell 后台操作符 &；后台任务请使用 BgBash，以便追踪状态和日志")
	}
	env, err := d.commandEnv(args)
	if err != nil {
		return "", "", nil, err
	}
	cwd := textArg(args, "cwd")
	if cwd == "" {
		cwd = d.cwd()
	} else {
		cwd = d.resolvePathWithEnv(cwd, env)
	}
	return command, cwd, env, nil
}

type heredoc struct {
	delimiter string
	stripTabs bool
}

var heredocWord = regexp.MustCompile(`^(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^ \t\r\n;&|<>()'"]+))`)

func unquotedBackground(command string) bool {
	var quote byte
	var documents []heredoc
	for offset := 0; offset < len(command); offset++ {
		current := command[offset]
		if current == '\\' && quote != '\'' {
			offset++
			continue
		}
		if quote != 0 {
			if current == quote {
				quote = 0
			}
			continue
		}
		switch current {
		case '\'', '"', '`':
			quote = current
		case '#':
			if offset == 0 || strings.ContainsRune(" \t\n;|&()", rune(command[offset-1])) {
				end := strings.IndexByte(command[offset:], '\n')
				if end == -1 {
					return false
				}
				offset += end - 1
			}
		case '<':
			if strings.HasPrefix(command[offset:], "<<<") {
				offset += 2
			} else if strings.HasPrefix(command[offset:], "<<") {
				match := heredocWord.FindStringSubmatch(command[offset+2:])
				if match != nil {
					documents = append(documents, heredoc{
						delimiter: match[2] + match[3] + match[4],
						stripTabs: match[1] == "-",
					})
					offset += len(match[0]) + 1
				}
			}
		case '\n':
			for _, document := range documents {
				for {
					line, _, hasNext := strings.Cut(command[offset+1:], "\n")
					if !hasNext {
						return false
					}
					offset += len(line) + 1
					line = strings.TrimSuffix(line, "\r")
					if document.stripTabs {
						line = strings.TrimLeft(line, "\t")
					}
					if line == document.delimiter {
						break
					}
				}
			}
			documents = nil
		case '&':
			if offset+1 < len(command) && (command[offset+1] == '&' || command[offset+1] == '>') {
				offset++
				continue
			}
			if offset == 0 || !strings.ContainsRune("|><", rune(command[offset-1])) {
				return true
			}
		}
	}
	return false
}

var cjkSpaceLatin = regexp.MustCompile(`([\x{4e00}-\x{9fff}\x{3400}-\x{4dbf}\x{3000}-\x{303f}\x{ff00}-\x{ffef}]) +([a-zA-Z0-9])`)
var latinSpaceCJK = regexp.MustCompile(`([a-zA-Z0-9]) +([\x{4e00}-\x{9fff}\x{3400}-\x{4dbf}\x{3000}-\x{303f}\x{ff00}-\x{ffef}])`)

func (d *Dispatcher) qwenPathRepairEnabled() bool {
	model := d.spec.Provider.Model
	if model == "" {
		model = d.spec.Model
	}
	return strings.Contains(strings.ToLower(model), "qwen3.5")
}

func (d *Dispatcher) repairFileArgs(ctx context.Context, local string, args map[string]any) (map[string]any, error) {
	if !d.qwenPathRepairEnabled() {
		return args, nil
	}
	key := "path"
	switch local {
	case "Read", "Edit":
		if textArg(args, "file_path") != "" {
			key = "file_path"
		}
	case "Ls", "Grep":
	default:
		return args, nil
	}
	value := textArg(args, key)
	fixed := latinSpaceCJK.ReplaceAllString(cjkSpaceLatin.ReplaceAllString(value, "${1}${2}"), "${1}${2}")
	if fixed == value {
		return args, nil
	}
	original, err := d.execution.Stat(ctx, d.resolvePath(value))
	if err != nil {
		return nil, err
	}
	if original.Exists {
		return args, nil
	}
	repaired, err := d.execution.Stat(ctx, d.resolvePath(fixed))
	if err != nil {
		return nil, err
	}
	if !repaired.Exists {
		return args, nil
	}
	copy := make(map[string]any, len(args))
	for name, argument := range args {
		copy[name] = argument
	}
	copy[key] = fixed
	return copy, nil
}
