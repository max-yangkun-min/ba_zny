package pack

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

const hiddenMiniappsKey = "miniapp.hidden"

type MiniappSummary struct {
	Name       string `json:"name"`
	Title      string `json:"title"`
	Icon       string `json:"icon,omitempty"`
	Nav        string `json:"nav,omitempty"`
	Right      string `json:"right,omitempty"`
	HiddenByMe bool   `json:"hidden_by_me"`
}

type MiniappPreview struct {
	MiniappSummary
	Summary     string   `json:"summary,omitempty"`
	Builtin     bool     `json:"builtin"`
	Persona     string   `json:"persona,omitempty"`
	Collections []string `json:"collections"`
	Triggers    []string `json:"triggers"`
	HasCommands bool     `json:"has_commands"`
	Warnings    []string `json:"warnings"`
}

func (m Manifest) miniappSummary() MiniappSummary {
	out := MiniappSummary{Name: m.Name, Title: m.Title, Icon: m.Icon}
	for _, c := range m.Components {
		if slices.Contains(c.Regions, "nav") {
			out.Nav = c.ID
		}
		if slices.Contains(c.Regions, "right") {
			out.Right = c.ID
		}
	}
	return out
}

func (m Manifest) miniappPreview(builtin bool) MiniappPreview {
	out := MiniappPreview{
		MiniappSummary: m.miniappSummary(), Summary: m.Summary, Builtin: builtin, Persona: m.Persona,
		Collections: []string{}, Triggers: []string{}, Warnings: append(append([]string{}, m.Ignored...), m.Warnings...),
		HasCommands: len(m.Hooks) > 0,
	}
	for _, c := range m.Collections {
		out.Collections = append(out.Collections, c.Title)
	}
	for _, t := range m.Triggers {
		out.Triggers = append(out.Triggers, t.On)
	}
	return out
}

func (s *Store) parseMiniapp(input PackageInput) (Manifest, error) {
	m, err := Parse(input.Manifest, input.Files, TrustPlatform)
	if err != nil {
		return m, err
	}
	if m.Kind != "miniapp" {
		return m, fmt.Errorf("请选择小程序文件")
	}
	return m, s.checkBuiltinPackageName(m.Name)
}

func (s *Store) PreviewMiniapp(ctx context.Context, input PackageInput) (MiniappPreview, error) {
	m, err := s.parseMiniapp(input)
	if err != nil {
		return MiniappPreview{}, err
	}
	if err := s.checkPlatformNameAvailable(ctx, s.DB, "miniapp", m.Name); err != nil {
		return MiniappPreview{}, err
	}
	return m.miniappPreview(false), nil
}

func (s *Store) validateMiniappReferences(settings []MiniappSetting, installed func(string) bool) error {
	for _, app := range settings {
		if _, builtin := s.Miniapps[app.Name]; !builtin && !installed(app.Name) {
			return fmt.Errorf("小程序「%s」尚未安装，请先安装或从单位设置中移除", app.Name)
		}
	}
	return nil
}

func (s *Store) miniappCatalog(installed []Package) map[string]Package {
	out := make(map[string]Package, len(s.Miniapps))
	for name, p := range s.Miniapps {
		out[name] = p
	}
	for _, p := range installed {
		if p.Source == "miniapp" && p.Enabled {
			out[p.Manifest.Name] = p
		}
	}
	return out
}

func (s *Store) RemoveMiniapp(ctx context.Context, name string) error {
	return s.write(ctx, PlatformUser, func(q queryer) error {
		if s.Miniapps[name].Enabled {
			return fmt.Errorf("内置小程序可设为不开放")
		}
		if err := s.removeMiniapp(ctx, q, name); err != nil {
			return err
		}
		unit, err := s.unitInstall(ctx, q)
		if err != nil || unit.Manifest.Name == "" {
			return err
		}
		apps := unit.Manifest.Miniapps
		unit.Manifest.Miniapps = slices.DeleteFunc(apps, func(app MiniappSetting) bool { return app.Name == name })
		if len(apps) == len(unit.Manifest.Miniapps) {
			return nil
		}
		return s.savePlatform(ctx, q, "unit", mustJSON(unit.Manifest), nil)
	})
}

func (s *Store) removeMiniapp(ctx context.Context, q queryer, name string) error {
	_, err := q.ExecContext(ctx, "DELETE FROM pack_install WHERE user_id="+s.bind(1)+" AND name="+s.bind(2)+" AND source='miniapp'", PlatformUser, name)
	return err
}

func miniappOpen(unit Manifest, name string) bool {
	return slices.ContainsFunc(unit.Miniapps, func(app MiniappSetting) bool { return app.Name == name && app.Open })
}

func (s *Store) hiddenMiniapps(ctx context.Context, q queryer, user string) ([]string, error) {
	var raw string
	err := q.QueryRowContext(ctx, "SELECT value FROM user_preferences WHERE user_id="+s.bind(1)+` AND "key"=`+s.bind(2), user, hiddenMiniappsKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	err = json.Unmarshal([]byte(raw), &names)
	return names, err
}

func (s *Store) SetMiniappHidden(ctx context.Context, user, name string, hidden bool) (Profile, error) {
	err := s.write(ctx, user, func(q queryer) error {
		p, err := s.miniapp(ctx, q, name)
		if err != nil {
			return err
		}
		if !p.Enabled {
			return ErrNotFound
		}
		unit, err := s.unitInstall(ctx, q)
		if err != nil {
			return err
		}
		if !unit.Enabled || !miniappOpen(unit.Manifest, name) {
			return ErrNotFound
		}
		hiddenNames, err := s.hiddenMiniapps(ctx, q, user)
		if err != nil {
			return err
		}
		hiddenNames = slices.DeleteFunc(hiddenNames, func(item string) bool { return item == name })
		if hidden {
			hiddenNames = append(hiddenNames, name)
		}
		_, err = q.ExecContext(ctx, `INSERT INTO user_preferences(user_id,"key",value) VALUES (`+s.bind(1)+","+s.bind(2)+","+s.bind(3)+`) ON CONFLICT(user_id,"key") DO UPDATE SET value=excluded.value`, user, hiddenMiniappsKey, string(mustJSON(hiddenNames)))
		return err
	})
	if err != nil {
		return Profile{}, err
	}
	return s.Profile(ctx, user)
}

func (s *Store) miniapp(ctx context.Context, q queryer, name string) (Package, error) {
	if p, ok := s.Miniapps[name]; ok {
		return p, nil
	}
	p, _, err := s.platformInstall(ctx, q, name, "miniapp")
	if errors.Is(err, ErrNotFound) {
		return Package{}, nil
	}
	return p, err
}

// MiniappActivation applies the same open and personal visibility rules to
// records, event admission, delivery, and session preparation.
func (s *Store) MiniappActivation(ctx context.Context, q queryer, user, name string) (Package, bool, error) {
	p, err := s.miniapp(ctx, q, name)
	if err != nil || !p.Enabled {
		return p, false, err
	}
	unit, err := s.unitInstall(ctx, q)
	if err != nil || !unit.Enabled || !miniappOpen(unit.Manifest, name) {
		return p, false, err
	}
	hidden, err := s.hiddenMiniapps(ctx, q, user)
	return p, err == nil && !slices.Contains(hidden, name), err
}

// SessionAgent caches positive ownership, which cannot change during the life
// of a session. Availability is still checked at every preparation boundary,
// so pause, removal and personal hide take effect across gateway replicas.
func (s *Store) SessionAgent(ctx context.Context, user, session string) (Agent, error) {
	if user == "" || session == "" {
		return Agent{}, nil
	}
	key := [2]string{user, session}
	s.mu.Lock()
	name := s.sessionApps[key]
	s.mu.Unlock()
	if name == "" {
		err := s.DB.QueryRowContext(ctx, `SELECT MIN(pack) FROM pack_route WHERE user_id=`+s.bind(1)+` AND session_id=`+s.bind(2)+` AND ready=`+s.bind(3)+` HAVING COUNT(DISTINCT pack)=1`, user, session, true).Scan(&name)
		if errors.Is(err, sql.ErrNoRows) {
			return Agent{}, nil
		}
		if err != nil {
			return Agent{}, err
		}
		s.mu.Lock()
		if len(s.sessionApps) >= 4096 {
			clear(s.sessionApps)
		}
		if s.sessionApps == nil {
			s.sessionApps = make(map[[2]string]string)
		}
		s.sessionApps[key] = name
		s.mu.Unlock()
	}
	p, active, err := s.MiniappActivation(ctx, s.DB, user, name)
	if err != nil || !active {
		return Agent{}, err
	}
	m := p.Manifest
	var agent Agent
	if len(m.Hooks) > 0 {
		agent.Hooks = []HookConfig{{Pack: name, Hooks: m.Hooks}}
	}
	if text := strings.TrimSpace(p.Files[m.Persona]); text != "" {
		agent.Persona = []Persona{{Pack: name, Text: text}}
	}
	return agent, nil
}
