package pack

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
)

const UnitDeliveryFormat = "blade-unit/1"
const MaxUnitImportBytes = 36 << 20
const unitDeliveryReserve = 1 << 20

type UnitDelivery struct {
	Format   string          `json:"format"`
	Unit     json.RawMessage `json:"unit"`
	Styles   []PackageInput  `json:"styles"`
	Miniapps []PackageInput  `json:"miniapps"`
}

func DecodeUnitDelivery(raw []byte) (UnitDelivery, error) {
	var out UnitDelivery
	err := decodeUniqueJSON(raw, &out)
	return out, err
}

func DecodePackageInput(raw []byte) (PackageInput, error) {
	var out PackageInput
	err := decodeUniqueJSON(raw, &out)
	return out, err
}

func decodeUniqueJSON[T any](raw []byte, out *T) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := validateJSONValue(dec, reflect.TypeFor[T](), 0, false); err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}

type DeliveryChanges struct {
	Added   []string `json:"added"`
	Removed []string `json:"removed"`
	Changed []string `json:"changed"`
}

type UnitImportPreview struct {
	Entries            DeliveryChanges  `json:"entries"`
	Copy               DeliveryChanges  `json:"copy"`
	Styles             DeliveryChanges  `json:"styles"`
	Miniapps           DeliveryChanges  `json:"miniapps"`
	Warnings           []string         `json:"warnings"`
	MiniappPermissions []MiniappPreview `json:"miniapp_permissions,omitempty"`
}

// All delivery reads and writes share the deployment lock so the manifest and
// installed skins always come from one snapshot.
func (s *Store) ExportUnit(ctx context.Context) (UnitDelivery, error) {
	var output UnitDelivery
	err := s.write(ctx, PlatformUser, func(q queryer) error {
		var err error
		output, err = s.exportUnit(ctx, q)
		return err
	})
	return output, err
}

func (s *Store) exportUnit(ctx context.Context, q queryer) (UnitDelivery, error) {
	out := UnitDelivery{Format: UnitDeliveryFormat, Unit: defaultUnitManifest(), Styles: []PackageInput{}, Miniapps: []PackageInput{}}
	unit, err := s.unitInstall(ctx, q)
	if err != nil {
		return out, err
	}
	if unit.Manifest.Name != "" {
		unit.Manifest.Version = ""
		out.Unit, err = marshalPlatformJSON(unit.Manifest)
		if err != nil {
			return out, err
		}
	}
	installed, err := s.list(ctx, q, PlatformUser, false)
	if err != nil {
		return out, err
	}
	for _, p := range installed {
		if p.Source != "style" && p.Source != "miniapp" {
			continue
		}
		p, raw, err := s.platformInstall(ctx, q, p.Manifest.Name, p.Source)
		if err != nil {
			return out, err
		}
		if p.Source == "miniapp" {
			p.Manifest.Ignored = nil
			raw, err := marshalPlatformJSON(p.Manifest)
			if err != nil {
				return out, err
			}
			out.Miniapps = append(out.Miniapps, PackageInput{raw, p.Files})
		} else {
			out.Styles = append(out.Styles, PackageInput{raw, p.Files})
		}
	}
	return out, nil
}

// Validate the exact encoding used for export. Reserve room below the import
// limit for JSON formatting and delivery metadata.
func checkUnitDeliverySize(delivery UnitDelivery) error {
	raw, err := marshalPlatformJSON(delivery)
	if err != nil {
		return err
	}
	if len(raw) > MaxUnitImportBytes-unitDeliveryReserve {
		return fmt.Errorf("单位设置总大小已达上限，请先移除不用的皮肤或小程序")
	}
	return nil
}

func (s *Store) checkInstalledDeliverySize(ctx context.Context, q queryer) error {
	delivery, err := s.exportUnit(ctx, q)
	if err != nil {
		return err
	}
	return checkUnitDeliverySize(delivery)
}

func (s *Store) ImportUnit(ctx context.Context, in UnitDelivery, previewOnly bool) (UnitImportPreview, error) {
	var preview UnitImportPreview
	if in.Format != UnitDeliveryFormat {
		return preview, fmt.Errorf("请选择 blade-unit/1 格式的单位设置文件")
	}
	submitted, err := Parse(in.Unit, nil, TrustPlatform)
	if err != nil {
		return preview, err
	}
	if submitted.Kind != "unit" {
		return preview, fmt.Errorf("单位设置文件须包含单位底版")
	}
	incoming := map[string]PackageInput{}
	preview.Warnings = append([]string{}, submitted.Warnings...)
	for _, input := range in.Styles {
		m, err := s.parseUploadedStyle(input)
		if err != nil {
			return preview, err
		}
		if _, exists := incoming[m.Name]; exists {
			return preview, fmt.Errorf("文件包含重复皮肤: %s", m.Name)
		}
		input, err = normalizedPackage(m, input.Files)
		if err != nil {
			return preview, err
		}
		incoming[m.Name] = input
		for _, warning := range m.Warnings {
			preview.Warnings = append(preview.Warnings, m.Title+": "+warning)
		}
	}
	if submitted.DefaultStyle != "" && !s.Styles[submitted.DefaultStyle].Enabled {
		if _, ok := incoming[submitted.DefaultStyle]; !ok {
			return preview, fmt.Errorf("默认皮肤不存在: %s", submitted.DefaultStyle)
		}
	}
	candidate := UnitDelivery{Format: UnitDeliveryFormat, Styles: make([]PackageInput, 0, len(incoming)), Miniapps: []PackageInput{}}
	submitted.Version = ""
	candidate.Unit, err = marshalPlatformJSON(submitted)
	if err != nil {
		return preview, err
	}
	incomingApps := map[string]PackageInput{}
	appContents := map[string]PackageInput{}
	for _, item := range in.Miniapps {
		m, err := s.parseMiniapp(item)
		if err != nil {
			return preview, err
		}
		_, duplicate := incomingApps[m.Name]
		_, isSkin := incoming[m.Name]
		if duplicate || isSkin {
			return preview, fmt.Errorf("文件包含重复包名: %s", m.Name)
		}
		incomingApps[m.Name] = item
		content, err := normalizedPackage(m, item.Files)
		if err != nil {
			return preview, err
		}
		appContents[m.Name] = content
		if item.Files == nil {
			item.Files = map[string]string{}
		}
		m.Ignored = m.Warnings
		raw, err := marshalPlatformJSON(m)
		if err != nil {
			return preview, err
		}
		candidate.Miniapps = append(candidate.Miniapps, PackageInput{raw, item.Files})
		for _, warning := range m.Warnings {
			preview.Warnings = append(preview.Warnings, m.Title+": "+warning)
		}
	}
	if err := s.validateMiniappReferences(submitted.Miniapps, func(name string) bool {
		_, exists := incomingApps[name]
		return exists
	}); err != nil {
		return preview, err
	}
	for _, style := range incoming {
		if style.Files == nil {
			style.Files = map[string]string{}
		}
		candidate.Styles = append(candidate.Styles, style)
	}
	if err := checkUnitDeliverySize(candidate); err != nil {
		return preview, err
	}
	err = s.write(ctx, PlatformUser, func(q queryer) error {
		previous, err := s.exportUnit(ctx, q)
		if err != nil {
			return err
		}
		oldUnit, err := ReadStoredManifest(previous.Unit)
		if err != nil {
			return err
		}
		oldStyles := map[string]PackageInput{}
		for _, item := range previous.Styles {
			m, err := ReadStoredManifest(item.Manifest)
			if err != nil {
				return err
			}
			oldStyles[m.Name], err = normalizedPackage(m, item.Files)
			if err != nil {
				return err
			}
		}
		preview.Entries = diffDelivery(entryValues(oldUnit), entryValues(submitted))
		preview.Copy = diffDelivery(oldUnit.Strings, submitted.Strings)
		oldApps := map[string]PackageInput{}
		oldPermissions := map[string][]string{}
		oldHTTP := map[string][]HTTPRule{}
		for _, item := range previous.Miniapps {
			m, err := ReadStoredManifest(item.Manifest)
			if err != nil {
				return err
			}
			oldPermissions[m.Name] = m.Permissions
			oldHTTP[m.Name] = m.HTTP
			oldApps[m.Name], err = normalizedPackage(m, item.Files)
			if err != nil {
				return err
			}
		}
		preview.Miniapps = diffDelivery(miniappValues(oldUnit.Miniapps, oldApps), miniappValues(submitted.Miniapps, appContents))
		preview.Styles = diffDelivery(styleValues(oldUnit, oldStyles), styleValues(submitted, incoming))
		if previewOnly {
			for _, name := range slices.Sorted(maps.Keys(appContents)) {
				m, err := ReadStoredManifest(appContents[name].Manifest)
				if err != nil {
					return err
				}
				if _, exists := oldApps[name]; exists && len(m.resolvedPermissions(oldPermissions[name])) == 0 && bytes.Equal(mustJSON(oldHTTP[name]), mustJSON(m.HTTP)) {
					continue
				}
				if len(m.Permissions) > 0 || !bytes.Equal(mustJSON(oldHTTP[name]), mustJSON(m.HTTP)) {
					app := m.miniappPreview(false)
					if _, exists := oldApps[name]; exists {
						app.AddedPermissions = m.resolvedPermissions(oldPermissions[name])
						if !bytes.Equal(mustJSON(oldHTTP[name]), mustJSON(m.HTTP)) {
							app.PreviousHTTP = oldHTTP[name]
						}
					}
					preview.MiniappPermissions = append(preview.MiniappPermissions, app)
				}
			}
			return nil
		}
		for name := range oldStyles {
			if _, keep := incoming[name]; !keep {
				if err := s.removeStyle(ctx, q, name); err != nil {
					return err
				}
			}
		}
		for name := range oldApps {
			if _, keep := incomingApps[name]; !keep {
				if err := s.removeMiniapp(ctx, q, name); err != nil {
					return err
				}
			}
		}
		for _, group := range []struct {
			kind          string
			before, after map[string]PackageInput
			inputs        map[string]PackageInput
		}{{"style", oldStyles, incoming, incoming}, {"miniapp", oldApps, appContents, incomingApps}} {
			for _, name := range slices.Sorted(maps.Keys(group.after)) {
				if packageValue(group.after[name]) == packageValue(group.before[name]) {
					continue
				}
				item := group.inputs[name]
				if err := s.savePlatform(ctx, q, group.kind, item.Manifest, item.Files); err != nil {
					return err
				}
			}
		}
		before, err := marshalPlatformJSON(oldUnit)
		if err != nil || bytes.Equal(before, candidate.Unit) {
			return err
		}
		return s.savePlatform(ctx, q, "unit", in.Unit, nil)
	})
	return preview, err
}

func entryValues(m Manifest) map[string]string {
	values := map[string][]any{}
	for i, op := range m.Layout {
		name := op.Target
		if name == "" {
			name = op.Component
		}
		values[name] = append(values[name], struct {
			Order     int
			Operation Operation
		}{i, op})
	}
	for _, c := range m.Components {
		values[c.ID] = append(values[c.ID], c)
	}
	if m.Locks != nil {
		for _, id := range m.Locks.Hidden {
			values[id] = append(values[id], "hidden")
		}
	}
	out := map[string]string{}
	if m.SkillsMarketAndMine {
		out["技能页来源"] = "只显示市场和我的"
	}
	for name, items := range values {
		out[name] = string(mustJSON(items))
	}
	return out
}

func miniappValues(items []MiniappSetting, installed map[string]PackageInput) map[string]string {
	out := map[string]string{}
	for i, item := range items {
		out[item.Name] = fmt.Sprintf("%d:%t:%s", i, item.Open, packageValue(installed[item.Name]))
	}
	for name, input := range installed {
		if _, ok := out[name]; !ok {
			out[name] = packageValue(input)
		}
	}
	return out
}

func styleValues(unit Manifest, items map[string]PackageInput) map[string]string {
	out := map[string]string{}
	if unit.DefaultStyle != "" {
		out["默认皮肤"] = unit.DefaultStyle
	}
	if unit.Locks != nil && unit.Locks.Style {
		out["统一皮肤"] = "true"
	}
	if unit.Styles != nil && len(unit.Styles.Unavailable) > 0 {
		out["不可选皮肤"] = strings.Join(unit.Styles.Unavailable, ",")
	}
	for name, item := range items {
		out[name] = packageValue(item)
	}
	return out
}

// Compare validated content. The nested trigger delivery JSON can retain the
// input's key order, so normalize it along with the typed manifest.
func normalizedPackage(m Manifest, files map[string]string) (PackageInput, error) {
	if m.Kind == "miniapp" {
		m.Ignored = nil
	}
	m.Triggers = slices.Clone(m.Triggers)
	for i, trigger := range m.Triggers {
		if len(trigger.Deliver) == 0 {
			continue
		}
		decoder := json.NewDecoder(bytes.NewReader(trigger.Deliver))
		decoder.UseNumber()
		var delivery any
		if err := decoder.Decode(&delivery); err != nil {
			return PackageInput{}, err
		}
		raw, err := marshalPlatformJSON(delivery)
		if err != nil {
			return PackageInput{}, err
		}
		m.Triggers[i].Deliver = raw
	}
	raw, err := marshalPlatformJSON(m)
	return PackageInput{raw, files}, err
}

func packageValue(p PackageInput) string {
	if len(p.Manifest) == 0 {
		return ""
	}
	if p.Files == nil {
		p.Files = map[string]string{}
	}
	return packageDigest(p.Manifest, mustJSON(p.Files))
}

func diffDelivery(before, after map[string]string) DeliveryChanges {
	out := DeliveryChanges{Added: []string{}, Removed: []string{}, Changed: []string{}}
	for key, value := range after {
		if old, exists := before[key]; !exists {
			out.Added = append(out.Added, key)
		} else if old != value {
			out.Changed = append(out.Changed, key)
		}
	}
	for key := range before {
		if _, exists := after[key]; !exists {
			out.Removed = append(out.Removed, key)
		}
	}
	slices.Sort(out.Added)
	slices.Sort(out.Changed)
	slices.Sort(out.Removed)
	return out
}
