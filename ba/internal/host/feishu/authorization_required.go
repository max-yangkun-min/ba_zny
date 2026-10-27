package feishu

type capabilityAuthorizationRequired struct {
	connection, app, operation, capability string
}

func (e *capabilityAuthorizationRequired) Error() string {
	return "当前操作需要补充飞书授权；请在聊天授权卡片中完成后继续，不要重复已完成的业务操作"
}

func (e *capabilityAuthorizationRequired) ConnectorAuthorization() map[string]any {
	return map[string]any{"connector": Name, "connection_id": e.connection, "app_id": e.app, "operation": e.operation, "capabilities": []string{e.capability}}
}
