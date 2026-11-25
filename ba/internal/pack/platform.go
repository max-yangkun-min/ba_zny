package pack

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
)

const PlatformUser = "__platform__"
const UnitName = "unit"

// SavePlatform publishes an immutable version and switches the installation
// under a deployment-wide database lock.
func (s *Store) SavePlatform(ctx context.Context, kind string, raw []byte, files map[string]string) error {
	return s.write(ctx, PlatformUser, func(q queryer) error {
		if err := s.savePlatform(ctx, q, kind, raw, files); err != nil {
			return err
		}
		return s.checkInstalledDeliverySize(ctx, q)
	})
}

func (s *Store) savePlatform(ctx context.Context, q queryer, kind string, raw []byte, files map[string]string) error {
	source := kind
	var m Manifest
	var err error
	var preservePause bool
	if kind == "miniapp" {
		m, err = s.parseMiniapp(PackageInput{raw, files})
		m.Ignored = m.Warnings
	} else if kind == "style" {
		m, err = s.parseUploadedStyle(PackageInput{raw, files})
	} else {
		m, err = Parse(raw, files, TrustPlatform)
		if err == nil && (kind != "unit" || m.Kind != "unit") {
			err = fmt.Errorf("请选择单位底版")
		}
		if err == nil {
			err = s.validateDefaultStyle(ctx, q, m.DefaultStyle)
		}
		if err == nil && len(m.Miniapps) > 0 {
			var installed []Package
			installed, err = s.list(ctx, q, PlatformUser, false)
			if err == nil {
				apps := s.miniappCatalog(installed)
				err = s.validateMiniappReferences(m.Miniapps, func(name string) bool {
					_, exists := apps[name]
					return exists
				})
			}
		}
		if err == nil {
			p, readErr := s.unitInstall(ctx, q)
			err = readErr
			preservePause = p.Manifest.Name != "" && !p.Enabled
			navEntries := len(s.Original.Regions["nav"]) + unitNavEntryCount(m)
			if err == nil && navEntries > MaxUnitNavEntries &&
				navEntries > len(s.Original.Regions["nav"])+unitNavEntryCount(p.Manifest) {
				err = fmt.Errorf("单位定制最多可配置 %d 个导航入口", MaxUnitNavEntries)
			}
		}
	}
	if err != nil {
		return err
	}
	if kind != "unit" {
		if err := s.checkPlatformNameAvailable(ctx, q, kind, m.Name); err != nil {
			return err
		}
	}
	next, err := s.nextPlatformVersion(ctx, q, m.Name)
	if err != nil {
		return err
	}
	mb, fb, err := encodePlatformPackage(m, files)
	if err != nil {
		return err
	}
	m.Version = next
	if err := s.save(ctx, q, PlatformUser, source, m, mb, fb, packageDigest(mb, fb), platformTime()); err != nil {
		return err
	}
	if kind == "unit" {
		if preservePause {
			if _, err = s.setPlatformEnabled(ctx, q, UnitName, "unit", false); err != nil {
				return err
			}
		}
		_, err = q.ExecContext(ctx, `DELETE FROM pack_version WHERE name=`+s.bind(1)+` AND author_user_id=`+s.bind(2)+` AND version NOT IN (SELECT version FROM pack_version WHERE name=`+s.bind(3)+` AND author_user_id=`+s.bind(4)+` ORDER BY length(version) DESC,version DESC LIMIT 20)`, UnitName, PlatformUser, UnitName, PlatformUser)
	}
	return err
}

func (s *Store) checkPlatformNameAvailable(ctx context.Context, q queryer, kind, name string) error {
	var source string
	err := q.QueryRowContext(ctx, "SELECT source FROM pack_install WHERE user_id="+s.bind(1)+" AND name="+s.bind(2), PlatformUser, name).Scan(&source)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if source != "" && source != kind {
		return fmt.Errorf("包名已被其他类型使用: %s", name)
	}
	return nil
}

func (s *Store) checkBuiltinPackageName(name string) error {
	_, builtinStyle := s.Styles[name]
	_, builtinApp := s.Miniapps[name]
	if builtinStyle || builtinApp {
		return fmt.Errorf("名称已被内置皮肤或小程序使用: %s", name)
	}
	return nil
}

// The parser and publisher use the same encoding, so a package accepted
// for installation also fits when its stored contents are imported again.
func encodePlatformPackage(m Manifest, files map[string]string) (manifestJSON, filesJSON []byte, err error) {
	if m.Kind == "unit" || files == nil {
		files = map[string]string{}
	}
	manifestJSON, err = marshalPlatformJSON(m)
	if err != nil {
		return nil, nil, err
	}
	filesJSON, err = marshalPlatformJSON(files)
	if err != nil {
		return nil, nil, err
	}
	if len(manifestJSON)+len(filesJSON) > MaxPlatformPackageBytes {
		return nil, nil, fmt.Errorf("百变包超过 %d MiB", MaxPlatformPackageBytes>>20)
	}
	return manifestJSON, filesJSON, nil
}

func marshalPlatformJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(out.Bytes(), []byte{'\n'}), nil
}

// Account releases share the same (name, version) key. Skip occupied numbers
// while sequencing platform versions independently of the manifest's label.
func (s *Store) nextPlatformVersion(ctx context.Context, q queryer, name string) (string, error) {
	rows, err := q.QueryContext(ctx, "SELECT version,author_user_id FROM pack_version WHERE name="+s.bind(1), name)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var last uint64
	occupied := map[uint64]bool{}
	for rows.Next() {
		var version string
		var owner sql.NullString
		if err := rows.Scan(&version, &owner); err != nil {
			return "", err
		}
		if n, e := strconv.ParseUint(version, 10, 64); e == nil && strconv.FormatUint(n, 10) == version {
			occupied[n] = true
			if owner.String == PlatformUser && n > last {
				last = n
			}
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	for n := last + 1; n > last; n++ {
		if !occupied[n] {
			return strconv.FormatUint(n, 10), nil
		}
	}
	return "", fmt.Errorf("无法生成下一个版本号")
}

func (s *Store) platformInstall(ctx context.Context, q queryer, name, source string) (Package, json.RawMessage, error) {
	p, raw, err := readInstall(q.QueryRowContext(ctx, installQuery+
		"i.user_id="+s.bind(1)+" AND i.name="+s.bind(2)+" AND i.source="+s.bind(3), PlatformUser, name, source), true)
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return p, raw, err
}

func unitNavEntryCount(manifest Manifest) int {
	count := 0
	for _, component := range manifest.Components {
		if slices.Contains(component.Regions, "nav") {
			count++
		}
	}
	return count
}
