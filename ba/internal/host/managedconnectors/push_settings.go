package managedconnectors

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

var ErrPushSettingsUnavailable = errors.New("当前无法设置此连接的推送频率")

// These types are an allowlist of SW's public response, never connection state.
type PushSettings struct {
	Available            bool          `json:"available"`
	ConnectionID         string        `json:"connection_id"`
	Items                []PushSetting `json:"items"`
	AckReaction          *bool         `json:"ack_reaction,omitempty"`
	AckReactionAvailable *bool         `json:"ack_reaction_available,omitempty"`
}
type PushSetting struct {
	ID          string       `json:"id"`
	Description string       `json:"description"`
	Default     string       `json:"default"`
	Value       string       `json:"value"`
	Options     []PushOption `json:"options"`
	NextPushAt  *int64       `json:"next_push_at"`
}
type PushOption struct {
	Value           string `json:"value"`
	Label           string `json:"label"`
	IntervalSeconds int64  `json:"interval_seconds,omitempty"`
}

func (b *Broker) PushSettings(ctx context.Context, id pluginconfig.Identity, credential func() (string, error), method string, changes map[string]any, expectedConnectionID string) (*PushSettings, error) {
	if _, err := b.SuperWork.endpoint(); err != nil {
		return nil, ErrPushSettingsUnavailable
	}
	_, s, err := b.Read(ctx, id)
	if err != nil {
		return nil, err
	}
	if s.ConnectionID == "" {
		return nil, ErrPushSettingsUnavailable
	}
	if expectedConnectionID != "" && expectedConnectionID != s.ConnectionID {
		return nil, pluginconfig.ErrConflict
	}
	presented, err := credential()
	if err != nil {
		return nil, err
	}
	token, err := Credential(s.PAT, presented)
	if err != nil {
		return nil, err
	}
	_, result, err := b.SuperWork.Request(ctx, method, "/v1/connections/"+url.PathEscape(s.ConnectionID)+"/push-settings", token, changes)
	if err != nil {
		var remote *RemoteError
		if !errors.As(err, &remote) {
			return nil, &RemoteError{Status: 502, Message: "推送频率服务暂不可用，请稍后重试"}
		}
		return nil, err
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return nil, &RemoteError{Status: 502, Message: "推送频率读取失败，请稍后重试"}
	}
	var view PushSettings
	if json.Unmarshal(raw, &view) != nil || view.ConnectionID != s.ConnectionID || view.Items == nil {
		return nil, &RemoteError{Status: 502, Message: "推送频率读取失败，请稍后重试"}
	}
	view.Available = true
	return &view, nil
}
