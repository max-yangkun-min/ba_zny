package sessionmcp

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

// Authorization belongs to the service and configuration contract, independently
// of the executable snapshot. Code/tool catalog changes still get a new Digest.
func connectorAuthorizationDigest(root string, pkg *Package) (string, error) {
	contract, err := pluginconfig.LoadConnectorContract(root)
	if err != nil {
		return "", err
	}
	var remote struct {
		URL string `json:"url"`
	}
	if pkg.RemoteEndpoint != "" {
		data, err := os.ReadFile(filepath.Join(root, "remote.json"))
		if err == nil {
			if err := json.Unmarshal(data, &remote); err != nil {
				return "", err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
	}
	raw, err := json.Marshal([]any{pkg.RemoteEndpoint, remote.URL, pkg.Connector.Authorization, contract})
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(raw)
	return "auth:" + hex.EncodeToString(digest[:]), nil
}

// Existing connections store the executable digest. Compare their private
// authorization snapshot so upgrading does not itself require another login.
// New connections bind directly to AuthorizationDigest and need no old snapshot.
func (c *LocalConnectors) ConnectionMatches(user, name, boundDigest string, pkg *Package) bool {
	if pkg == nil || pkg.AuthorizationDigest == "" || boundDigest == "" {
		return false
	}
	if boundDigest == pkg.AuthorizationDigest {
		return true
	}
	if c == nil || !ValidConnectorName(name) || len(boundDigest) != 64 {
		return false
	}
	if _, err := hex.DecodeString(boundDigest); err != nil {
		return false
	}
	owner := sha256.Sum256([]byte(user))
	root := filepath.Join(c.CacheRoot, hex.EncodeToString(owner[:]), name, boundDigest)
	_, slug, _ := strings.Cut(strings.TrimPrefix(name, localConnectorPrefix), ".")
	previous, err := LoadConnectorPackage(root, slug)
	return err == nil && previous.AuthorizationDigest == pkg.AuthorizationDigest
}
