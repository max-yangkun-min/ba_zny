package pack

import (
	"fmt"
	"slices"
)

const connectorRegion = "composer.connectors"

var connectorSections = []string{
	"composer.connector.plugins", "composer.connector.computers", "composer.connector.accounts",
}

func (m Manifest) validateConnectorSections() error {
	if m.Kind != "unit" {
		return nil
	}
	hidden := map[string]bool{}
	for _, op := range m.Layout {
		id := op.Target
		if id == "" {
			id = op.Component
		}
		if slices.Contains(connectorSections, id) && (op.Op == "hide" || op.Op == "show") &&
			(op.Region == "" || op.Region == connectorRegion) {
			hidden[id] = op.Op == "hide"
		}
	}
	if m.Locks != nil {
		for _, id := range m.Locks.Hidden {
			if slices.Contains(connectorSections, id) {
				hidden[id] = true
			}
		}
	}
	for _, id := range connectorSections {
		if !hidden[id] {
			return nil
		}
	}
	return fmt.Errorf("连接器弹层至少保留一个分区")
}

func lastConnectorSection(p Profile, id string) bool {
	visible := p.Regions[connectorRegion]
	return len(visible) == 1 && visible[0].ID == id
}
