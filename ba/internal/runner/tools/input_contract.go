package tools

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"unicode"
)

// Both foreground and background commands consume the same input policy.
// Planning permits one fixed executable and reconstructed literal arguments;
// this is intentionally not a general shell interpreter.
func (d *Dispatcher) bashInput(ctx context.Context, args map[string]any) (string, string, map[string]string, error) {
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
	if d.spec.Mode == "planning" {
		if overrides, ok := args["env"].(map[string]any); ok && len(overrides) != 0 {
			return "", "", nil, fmt.Errorf("规划模式下 blade kb search 不接受自定义环境变量")
		}
		argv, err := planningWords(command)
		invalid := err != nil || len(argv) < 4
		if !invalid {
			invalid = argv[0] != "blade" || argv[1] != "kb" || argv[2] != "search"
		}
		for _, arg := range argv {
			switch arg {
			case ";", "&", "&&", "|", "||", "<", ">", "(", ")":
				invalid = true
			}
		}
		if len(argv) > 3 {
			for _, arg := range argv[3:] {
				if arg == "--api-url" || arg == "--api-token" || strings.HasPrefix(arg, "--api-url=") || strings.HasPrefix(arg, "--api-token=") {
					invalid = true
				}
			}
		}
		if invalid {
			return "", "", nil, fmt.Errorf("规划模式下 Bash 只能运行只读的 blade kb search")
		}
		argv[0] = "/usr/local/bin/blade"
		for i := range argv {
			argv[i] = shellQuote(argv[i])
		}
		command = strings.Join(argv, " ")
		for key := range env {
			switch key {
			case "BLADE_API_URL", "BLADE_API_TOKEN", "BLADE_SESSION_ID", "NO_PROXY", "no_proxy":
			default:
				delete(env, key)
			}
		}
	}
	cwd := textArg(args, "cwd")
	if cwd == "" {
		cwd = d.cwd()
	} else {
		cwd = d.resolvePath(cwd)
	}
	if d.qwenPathRepairEnabled() {
		command, err = d.repairQuotedPaths(ctx, command, cwd)
		if err != nil {
			return "", "", nil, err
		}
	}
	// Older persisted specs predate this field; keep the old enabled default.
	if (d.spec.EnforceNoSpacePaths == nil || *d.spec.EnforceNoSpacePaths) && mkdirPathWithSpace(command) {
		return "", "", nil, fmt.Errorf("该平台禁止文件目录包含空格。")
	}
	return command, cwd, env, nil
}

func mkdirPathWithSpace(command string) bool {
	words, err := shellWords(command, false, false)
	if err != nil {
		return false // Match the old bounded guard; the shell reports syntax errors.
	}
	control := func(word string) bool {
		return word == ";" || word == "&&" || word == "||" || word == "|"
	}
	expectCommand := true
	for i, word := range words {
		if control(word) {
			expectCommand = true
			continue
		}
		if !expectCommand {
			continue
		}
		expectCommand = false
		if word != "mkdir" && !strings.HasSuffix(word, "/mkdir") {
			continue
		}
		skipNext := false
		for _, argument := range words[i+1:] {
			if control(argument) {
				break
			}
			if skipNext {
				skipNext = false
				continue
			}
			if argument == "-m" {
				skipNext = true
				continue
			}
			if strings.HasPrefix(argument, "-") {
				continue
			}
			if strings.ContainsFunc(argument, func(r rune) bool { return unicode.IsSpace(r) || r >= 0x1c && r <= 0x1f }) {
				return true
			}
		}
	}
	return false
}

func unquotedBackground(command string) bool {
	var quote byte
	escaped := false
	for i := 0; i < len(command); i++ {
		c := command[i]
		if escaped {
			escaped = false
			continue
		}
		if c == '\\' && quote != '\'' {
			escaped = true
			continue
		}
		if c == '\'' || c == '"' {
			if quote == 0 {
				quote = c
			} else if quote == c {
				quote = 0
			}
			continue
		}
		if c != '&' || quote != 0 {
			continue
		}
		if i+1 < len(command) && (command[i+1] == '&' || command[i+1] == '>') {
			i++
			continue
		}
		if i > 0 && strings.ContainsRune("|><", rune(command[i-1])) {
			continue
		}
		return true
	}
	return false
}

// Match the old shlex punctuation/quote boundary, then shellQuote every word.
// Even punctuation not rejected by the legacy allowlist becomes inert text.
func planningWords(command string) ([]string, error) {
	return shellWords(command, true, true)
}

func shellWords(command string, punctuation, comments bool) ([]string, error) {
	var words []string
	var word strings.Builder
	var quote rune
	active := false
	chars := []rune(command)
	flush := func() {
		if active {
			words = append(words, word.String())
			word.Reset()
			active = false
		}
	}
	for i := 0; i < len(chars); i++ {
		c := chars[i]
		if quote == '\'' {
			if c == quote {
				quote = 0
			} else {
				word.WriteRune(c)
			}
			continue
		}
		if c == '\\' {
			if i+1 == len(chars) {
				return nil, fmt.Errorf("unterminated escape")
			}
			i++
			next := chars[i]
			if quote == '"' && next != '"' && next != '\\' {
				word.WriteRune('\\')
			}
			word.WriteRune(next)
			active = true
			continue
		}
		if quote == '"' {
			if c == quote {
				quote = 0
			} else {
				word.WriteRune(c)
			}
			continue
		}
		if c == '\'' || c == '"' {
			quote = c
			active = true
			continue
		}
		if strings.ContainsRune(" \t\r\n", c) {
			flush()
			continue
		}
		if c == '#' && comments {
			for i+1 < len(chars) && chars[i+1] != '\n' {
				i++
			}
			continue
		}
		if punctuation && strings.ContainsRune(";&|<>()", c) {
			flush()
			var punctuation strings.Builder
			punctuation.WriteRune(c)
			for i+1 < len(chars) && strings.ContainsRune(";&|<>()", chars[i+1]) {
				i++
				punctuation.WriteRune(chars[i])
			}
			words = append(words, punctuation.String())
			continue
		}
		active = true
		word.WriteRune(c)
	}
	if quote != 0 {
		return nil, fmt.Errorf("unterminated quote")
	}
	flush()
	return words, nil
}

var cjkSpaceLatin = regexp.MustCompile(`([\x{4e00}-\x{9fff}\x{3400}-\x{4dbf}\x{3000}-\x{303f}\x{ff00}-\x{ffef}]) +([a-zA-Z0-9])`)
var latinSpaceCJK = regexp.MustCompile(`([a-zA-Z0-9]) +([\x{4e00}-\x{9fff}\x{3400}-\x{4dbf}\x{3000}-\x{303f}\x{ff00}-\x{ffef}])`)
var quotedPath = regexp.MustCompile(`"[^"]*[/][^"]*"|'[^']*[/][^']*'`)

func (d *Dispatcher) qwenPathRepairEnabled() bool {
	model := d.spec.Provider.Model
	if model == "" {
		model = d.spec.Model
	}
	return strings.Contains(strings.ToLower(model), "qwen3.5")
}

func (d *Dispatcher) repairPath(ctx context.Context, value, cwd string) (string, error) {
	fixed := latinSpaceCJK.ReplaceAllString(cjkSpaceLatin.ReplaceAllString(value, "${1}${2}"), "${1}${2}")
	if fixed == value {
		return value, nil
	}
	original := value
	windows := d.spec.PathNamespace == "native" && (strings.Contains(cwd, `\`) || len(cwd) >= 2 && cwd[1] == ':')
	absolute := strings.HasPrefix(value, "/") || windows && (strings.HasPrefix(value, `\`) || len(value) >= 2 && value[1] == ':')
	if !absolute && !strings.HasPrefix(value, "$HOME") {
		separator := "/"
		if windows {
			separator = `\`
		}
		original = strings.TrimRight(cwd, `/\`) + separator + value
	}
	info, err := d.execution.Stat(ctx, d.resolvePath(original))
	if err != nil {
		return "", err
	}
	if info.Exists {
		return value, nil
	}
	return fixed, nil
}

func (d *Dispatcher) repairQuotedPaths(ctx context.Context, command, cwd string) (string, error) {
	var out strings.Builder
	last := 0
	for _, span := range quotedPath.FindAllStringIndex(command, -1) {
		full := command[span[0]:span[1]]
		fixed, err := d.repairPath(ctx, full[1:len(full)-1], cwd)
		if err != nil {
			return "", err
		}
		out.WriteString(command[last:span[0]])
		out.WriteByte(full[0])
		out.WriteString(fixed)
		out.WriteByte(full[len(full)-1])
		last = span[1]
	}
	out.WriteString(command[last:])
	return out.String(), nil
}

func (d *Dispatcher) repairFileArgs(ctx context.Context, local string, args map[string]any) (map[string]any, error) {
	if !d.qwenPathRepairEnabled() {
		return args, nil
	}
	key := "path"
	switch local {
	case "Read", "Write", "Edit":
		if textArg(args, "file_path") != "" {
			key = "file_path"
		}
	case "Ls", "Grep":
	default:
		return args, nil
	}
	value := textArg(args, key)
	fixed, err := d.repairPath(ctx, value, d.cwd())
	if err != nil {
		return nil, err
	}
	if fixed == value {
		return args, nil
	}
	copy := make(map[string]any, len(args))
	for k, v := range args {
		copy[k] = v
	}
	copy[key] = fixed
	return copy, nil
}
