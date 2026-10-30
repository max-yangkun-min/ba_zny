package feishu

import "github.com/blade-hq/blade-agent/ba/internal/host/managedconnectors"

type Broker = managedconnectors.Broker
type State = managedconnectors.State
type View = managedconnectors.View
type Action = managedconnectors.Action
type RemoteError = managedconnectors.RemoteError

const ArtifactLimit = managedconnectors.ArtifactLimit

var ErrRequired = managedconnectors.ErrRequired
var NewSuperWorkClient = managedconnectors.NewSuperWorkClient
