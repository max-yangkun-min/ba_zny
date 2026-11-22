package serverapi

import (
	"container/list"
	"encoding/json"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

const prefixCacheSize = 256

type prefixIdentity struct{ user, session string }

type preparedPrefix struct {
	identity        prefixIdentity
	etag            string
	config          sessions.ConfigurationStamp
	mcp             sessions.MCPPrefixFiles
	prompt          string
	tools           []json.RawMessage
	names           map[string]string
	intentOnly      map[string]bool
	disabled        []string
	modelTools      []any
	modelToolTokens int
}

// Values are complete runner prefixes. Consumers only read their tools and maps.
type prefixCache struct {
	mu     sync.Mutex
	recent list.List
	items  map[prefixIdentity]*list.Element
}

func (c *prefixCache) get(key prefixIdentity) *preparedPrefix {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entry := c.items[key]; entry != nil {
		c.recent.MoveToFront(entry)
		return entry.Value.(*preparedPrefix)
	}
	return nil
}

func (c *prefixCache) put(prefix *preparedPrefix) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = make(map[prefixIdentity]*list.Element)
	}
	if entry := c.items[prefix.identity]; entry != nil {
		entry.Value = prefix
		c.recent.MoveToFront(entry)
		return
	}
	if c.recent.Len() == prefixCacheSize {
		last := c.recent.Back()
		delete(c.items, last.Value.(*preparedPrefix).identity)
		c.recent.Remove(last)
	}
	c.items[prefix.identity] = c.recent.PushFront(prefix)
}

func (p *preparedPrefix) apply(spec *RunSpec) {
	spec.SystemPrompt, spec.Tools, spec.ToolNames = p.prompt, p.tools, p.names
	spec.ToolIntentOnly, spec.DisableTools = p.intentOnly, p.disabled
	spec.ModelTools, spec.ModelToolTokens = p.modelTools, p.modelToolTokens
}
