package sessionmcp

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

type BuiltinPackage struct {
	Root, Digest string
}

// BuiltinPackages contains only packages named in the product image.
type BuiltinPackages map[string]BuiltinPackage

func LoadBuiltinPackages(dir string) (BuiltinPackages, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "packages.json"))
	if err != nil {
		return nil, err
	}
	var declared map[string]string
	if err := json.Unmarshal(raw, &declared); err != nil {
		return nil, err
	}
	packages := BuiltinPackages{}
	for name, digest := range declared {
		if !validPackageName(name) || digest == "" {
			return nil, fmt.Errorf("invalid bundled package %q", name)
		}
		root := filepath.Join(dir, name)
		if _, err := os.Stat(filepath.Join(root, "plugin.json")); err != nil {
			return nil, err
		}
		packages[name] = BuiltinPackage{Root: root, Digest: digest}
	}
	return packages, nil
}
