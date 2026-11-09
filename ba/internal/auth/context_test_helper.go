package auth

import "context"

// WithUserIdentityForTest stores the identity the middleware would attach. It
// exists so route tests can exercise handlers without a full auth client.
func WithUserIdentityForTest(ctx context.Context, userID, sessionOwner string) context.Context {
	ctx = context.WithValue(ctx, userIDKey, userID)
	if sessionOwner != "" {
		ctx = context.WithValue(ctx, sessionOwnerKey, sessionOwner)
	}
	return ctx
}
