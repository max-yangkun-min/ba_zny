package llm

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
)

var ErrImageInputUnsupported = errors.New("当前模型不支持图片输入，已改为按文本模型处理。请切换支持图片的模型，或移除图片后重试。")

type imageCapabilityKey struct{ endpoint, model, epoch string }

// Match Python's process-local endpoint/model override. The frozen epoch comes
// from its existing reset points; credentials never enter the durable policy.
// A small FIFO bounds process memory, including obsolete reset epochs.
var textOnlyModels = struct {
	sync.RWMutex
	keys  map[imageCapabilityKey]struct{}
	order []imageCapabilityKey
}{keys: make(map[imageCapabilityKey]struct{})}

func imageKey(endpoint, model, epoch string) imageCapabilityKey {
	return imageCapabilityKey{strings.TrimRight(endpoint, "/"), strings.TrimSpace(model), epoch}
}

func ModelSupportsImageInput(endpoint, model, epoch string) bool {
	textOnlyModels.RLock()
	_, rejected := textOnlyModels.keys[imageKey(endpoint, model, epoch)]
	textOnlyModels.RUnlock()
	return !rejected
}

func markModelTextOnly(endpoint, model, epoch string) {
	key := imageKey(endpoint, model, epoch)
	if key.model == "" {
		return
	}
	textOnlyModels.Lock()
	defer textOnlyModels.Unlock()
	if _, exists := textOnlyModels.keys[key]; exists {
		return
	}
	const maxOverrides = 256
	if len(textOnlyModels.order) == maxOverrides {
		delete(textOnlyModels.keys, textOnlyModels.order[0])
		textOnlyModels.order = textOnlyModels.order[1:]
	}
	textOnlyModels.keys[key] = struct{}{}
	textOnlyModels.order = append(textOnlyModels.order, key)
}

func imageInputUnsupportedResponse(status int, message string) bool {
	if status != http.StatusBadRequest && status != http.StatusNotFound {
		return false
	}
	var body struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(message), &body)
	if strings.TrimSpace(body.Error.Message) != "" {
		message = body.Error.Message
	}
	lowered := strings.ToLower(message)
	return strings.Contains(lowered, "no endpoints found that support image input") ||
		strings.Contains(lowered, "does not support image input") ||
		strings.Contains(lowered, "image input") && strings.Contains(lowered, "not support")
}
