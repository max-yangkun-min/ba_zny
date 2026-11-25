package pack

import (
	"context"
	"fmt"
	"path"
	"slices"
	"strings"
)

func (s *Store) parseUploadedStyle(input PackageInput) (Manifest, error) {
	m, err := Parse(input.Manifest, input.Files, TrustPlatform)
	if err != nil {
		return m, err
	}
	if m.Kind != "style" {
		return m, fmt.Errorf("请选择皮肤包")
	}
	if _, ok := s.Styles[m.Name]; ok {
		return m, fmt.Errorf("单位皮肤不能与内置皮肤重名: %s", m.Name)
	}
	if m.Preview != "" && !strings.EqualFold(path.Ext(m.Preview), ".svg") {
		return m, fmt.Errorf("皮肤预览只支持 SVG 文件")
	}
	return m, nil
}

func (s *Store) RemoveStyle(ctx context.Context, name string) error {
	return s.write(ctx, PlatformUser, func(q queryer) error {
		if err := s.removeStyle(ctx, q, name); err != nil {
			return err
		}
		unit, err := s.unitInstall(ctx, q)
		if err != nil || unit.Manifest.DefaultStyle != name {
			return err
		}
		unit.Manifest.DefaultStyle = ""
		if unit.Manifest.Styles != nil {
			unit.Manifest.Styles.Unavailable = slices.DeleteFunc(unit.Manifest.Styles.Unavailable, func(n string) bool { return n == cleanStyle })
		}
		raw, err := marshalPlatformJSON(unit.Manifest)
		if err != nil {
			return err
		}
		return s.savePlatform(ctx, q, "unit", raw, nil)
	})
}

func (s *Store) removeStyle(ctx context.Context, q queryer, name string) error {
	// Keep immutable releases, account choices, routes and business data.
	result, err := q.ExecContext(ctx, `DELETE FROM pack_install WHERE user_id=`+s.bind(1)+
		` AND name=`+s.bind(2)+` AND source='style'`, PlatformUser, name)
	return checkUpdated(result, err)
}
