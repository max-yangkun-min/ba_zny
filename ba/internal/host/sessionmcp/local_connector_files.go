package sessionmcp

import (
	"context"
	"errors"
	"os"
	"strings"
)

// PersonalDirectory confines CRUD to the authenticated user's connector tree,
// including when an existing path contains symlinks.
func (c *LocalConnectors) PersonalDirectory(ctx context.Context, user string) (*os.Root, error) {
	if c.UserHome == nil {
		return nil, errors.New("个人目录不可用")
	}
	home, err := c.UserHome(ctx, user)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(home, 0700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := root.MkdirAll(".blade/connectors", 0700); err != nil {
		return nil, err
	}
	return root.OpenRoot(".blade/connectors")
}

func PersonalConnectorSlug(name string) (string, bool) {
	slug, ok := strings.CutPrefix(name, "connector.personal.")
	return slug, ok && validPackageName(slug)
}
