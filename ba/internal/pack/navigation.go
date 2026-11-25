package pack

import "slices"

func (s *Store) base() Manifest {
	base := s.Original
	base.Regions = make(map[string][]string, len(s.Original.Regions))
	for region, ids := range s.Original.Regions {
		base.Regions[region] = ids
	}
	nav := slices.Clone(s.Original.Regions["nav"])
	// Collaboration is opt-in. Styles and units may show it from the catalog.
	base.Regions["nav"] = slices.DeleteFunc(nav, func(id string) bool { return id == "nav.group-chat" })
	return base
}
