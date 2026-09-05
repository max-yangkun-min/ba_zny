package sessions

import (
	"encoding/json"
	"time"
)

// Session is the read projection of the sessions table. JSON columns remain
// decoded values so callers can preserve Python's null/empty semantics.
type Session struct {
	ID, Intent, Status                                            string
	CreatedAt, UpdatedAt                                          time.Time
	PlanSummary, UserID, SolutionID, BizRoleID, TemplateID, Model *string
	SolutionIdentity                                              json.RawMessage
	Shared                                                        bool
	PrimarySkillID, BoundSkillID                                  *string
	ReplayState                                                   json.RawMessage
	IsPinned                                                      bool
	PinnedAt                                                      *time.Time
	IsExample, MemoryEnabled, IsHeadless                          bool
	IsPersistent                                                  *bool
	SessionEnv                                                    json.RawMessage
	CompactionRatio                                               *float64
	WorkspaceID, WorkspacePath                                    *string
	DisableTools                                                  []string
	BAVersion, SandboxVersion, ChatProjectID                      *string
}

type Share struct {
	Token, SessionID string
	CreatedBy        *string
	CreatedAt        time.Time
	ExpiresAt        *time.Time
	Revoked          bool
}

type Runtime struct {
	SessionID, RuntimeType                                string
	DaemonID, AgentRuntimeID, ProviderThreadID, BladeHome *string
	BoundAt                                               time.Time
}

type ExtraInfo struct {
	SessionID            string
	Extra                json.RawMessage
	CreatedAt, UpdatedAt time.Time
}

type IndexMigration struct {
	Name      string
	Version   int
	AppliedAt time.Time
}

type ListOptions struct {
	UserID, ChatProjectID, TemplatePrefix, SolutionID *string
	// SolutionIdentityJSON is an exact source-backed identity filter used by
	// the ``solution_registry_id`` API parameter.  It is deliberately kept
	// separate from SolutionID, which is the snapshot/manifest-id filter.
	SolutionIdentityJSON *string
	// ViewerUserID applies the server's read visibility rule: a viewer can
	// see sessions they own, sessions explicitly marked shared, and sessions
	// belonging to a project where they are a member.  It is intentionally
	// separate from UserID, which retains the owner-only query used by lower
	// level callers.
	ViewerUserID *string
	// SkipProjectVisibility is an internal retry switch for legacy databases
	// that predate Agent Board tables.  It is not part of the HTTP contract.
	SkipProjectVisibility bool
	Limit, Offset         int
	// Console ordering puts live rows first; callers provide the live IDs.
	LiveSessionIDs []string
	Console        bool
}

var ErrWorkspaceVersionTooNew = &workspaceVersionError{}

type workspaceVersionError struct{}

func (*workspaceVersionError) Error() string { return "workspace version is newer than this reader" }
