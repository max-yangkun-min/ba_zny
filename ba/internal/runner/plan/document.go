package plan

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type PlanLeafStatus string
type PlanPhase string

const (
	Pending PlanLeafStatus = "pending"
	Running PlanLeafStatus = "running"
	Done    PlanLeafStatus = "done"
	Failed  PlanLeafStatus = "failed"
	Skipped PlanLeafStatus = "skipped"

	Draft     PlanPhase = "draft"
	Executing PlanPhase = "executing"
	Completed PlanPhase = "completed"
)

type PlanAgentRef struct {
	Agent       string `json:"agent"`
	ExecutionID string `json:"execution_id,omitempty"`
	RequestID   string `json:"request_id,omitempty"`
}

type PlanNode struct {
	ID        string         `json:"id"`
	Label     string         `json:"label"`
	ParentID  string         `json:"parent_id,omitempty"`
	DependsOn []string       `json:"depends_on,omitempty"`
	AgentRef  *PlanAgentRef  `json:"agent_ref,omitempty"`
	Status    PlanLeafStatus `json:"status,omitempty"`
	Note      string         `json:"note,omitempty"`
}

type PlanDocument struct {
	PlanID   string     `json:"plan_id"`
	Title    string     `json:"title"`
	Phase    PlanPhase  `json:"phase"`
	Nodes    []PlanNode `json:"nodes"`
	Revision int        `json:"revision"`
}

type PlanSetInput struct {
	Title   string     `json:"title"`
	Nodes   []PlanNode `json:"nodes"`
	Replace bool       `json:"replace,omitempty"`
	NewID   string     `json:"-"`
}

type PlanMarkInput struct {
	PlanID  string `json:"plan_id"`
	Updates []struct {
		ID                  string          `json:"id"`
		Status              *PlanLeafStatus `json:"status,omitempty"`
		Note                *string         `json:"note,omitempty"`
		AgentRef            *PlanAgentRef   `json:"agent_ref,omitempty"`
		ExpectedExecutionID *string         `json:"expected_execution_id,omitempty"`
		ExpectedRequestID   *string         `json:"expected_request_id,omitempty"`
	} `json:"updates"`
}

type Approval struct {
	PlanID            string `json:"plan_id"`
	Revision          int    `json:"revision"`
	ExpectedBranchTip string `json:"expected_branch_tip"`
}

var ErrStaleDraft = errors.New("计划已更新，请重新确认")
var nodeID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

func terminal(status PlanLeafStatus) bool {
	return status == Done || status == Failed || status == Skipped
}

func validStatus(status PlanLeafStatus) bool {
	return status == Pending || status == Running || terminal(status)
}

func AllLeavesTerminal(nodes []PlanNode) bool {
	parents := parentIDs(nodes)
	return len(nodes) > 0 && !slices.ContainsFunc(nodes, func(n PlanNode) bool {
		return !parents[n.ID] && !terminal(n.Status)
	})
}

func parentIDs(nodes []PlanNode) map[string]bool {
	parents := make(map[string]bool)
	for _, node := range nodes {
		if node.ParentID != "" {
			parents[node.ParentID] = true
		}
	}
	return parents
}

func DeriveParentStatus(nodes []PlanNode, id string) PlanLeafStatus {
	allTerminal, done, failed := true, false, false
	for _, node := range nodes {
		if node.ParentID != id {
			continue
		}
		if node.Status == Running {
			return Running
		}
		allTerminal = allTerminal && terminal(node.Status)
		done = done || node.Status == Done
		failed = failed || node.Status == Failed
	}
	switch {
	case failed:
		return Failed
	case allTerminal && done:
		return Done
	case allTerminal:
		return Skipped
	default:
		return Pending
	}
}

func validateNodes(nodes []PlanNode) error {
	if len(nodes) < 1 || len(nodes) > 40 {
		return errors.New("计划需要 1 到 40 个节点")
	}
	byID := make(map[string]PlanNode, len(nodes))
	for _, node := range nodes {
		if !nodeID.MatchString(node.ID) || byID[node.ID].ID != "" {
			return fmt.Errorf("节点 ID 无效或重复：%q", node.ID)
		}
		if strings.TrimSpace(node.Label) == "" || utf8.RuneCountInString(node.Note) > 200 ||
			(node.AgentRef != nil && strings.TrimSpace(node.AgentRef.Agent) == "") ||
			(node.Status != "" && !validStatus(node.Status)) {
			return fmt.Errorf("节点 %q 的标题、备注、状态或智能体引用无效", node.ID)
		}
		byID[node.ID] = node
	}
	for _, node := range nodes {
		if node.ParentID != "" {
			parent := byID[node.ParentID]
			if parent.ID == "" || parent.ID == node.ID || parent.ParentID != "" {
				return fmt.Errorf("节点 %q 的父阶段不存在或超过两层", node.ID)
			}
		}
		for _, dep := range node.DependsOn {
			target := byID[dep]
			if target.ID == "" || dep == node.ID || dep == node.ParentID || target.ParentID == node.ID {
				return fmt.Errorf("节点 %q 的依赖 %q 无效", node.ID, dep)
			}
		}
	}
	// Parent completion includes all its children, so include those edges in
	// cycle detection even when the model only supplies dependency edges.
	children := make(map[string][]string)
	for _, node := range nodes {
		if node.ParentID != "" {
			children[node.ParentID] = append(children[node.ParentID], node.ID)
		}
	}
	path, visited := make(map[string]bool), make(map[string]bool)
	var visit func(string) bool
	visit = func(id string) bool {
		if path[id] {
			return false
		}
		if visited[id] {
			return true
		}
		path[id] = true
		for _, edges := range [][]string{byID[id].DependsOn, children[id]} {
			for _, target := range edges {
				if !visit(target) {
					return false
				}
			}
		}
		delete(path, id)
		visited[id] = true
		return true
	}
	for _, node := range nodes {
		if !visit(node.ID) {
			return errors.New("计划依赖存在环")
		}
	}
	return nil
}

func ApplyPlanSet(current *PlanDocument, mode string, input PlanSetInput) (PlanDocument, error) {
	if err := validateNodes(input.Nodes); err != nil {
		return PlanDocument{}, err
	}
	if strings.TrimSpace(input.Title) == "" {
		return PlanDocument{}, errors.New("计划标题不能为空")
	}
	phase := Executing
	if mode == "planning" {
		phase = Draft
	}
	doc := PlanDocument{PlanID: input.NewID, Title: input.Title, Phase: phase, Nodes: slices.Clone(input.Nodes), Revision: 1}
	old := make(map[string]PlanLeafStatus)
	if current != nil && current.Phase == phase && !input.Replace {
		doc.PlanID, doc.Revision = current.PlanID, current.Revision+1
		oldParents := parentIDs(current.Nodes)
		for _, node := range current.Nodes {
			if !oldParents[node.ID] {
				old[node.ID] = node.Status
			}
		}
	}
	parents := parentIDs(doc.Nodes)
	for i := range doc.Nodes {
		node := &doc.Nodes[i]
		switch {
		case parents[node.ID]:
			node.Status = ""
		case phase == Draft:
			node.Status = Pending
		case node.Status == "":
			node.Status = old[node.ID]
			if node.Status == "" {
				node.Status = Pending
			}
		}
	}
	if phase == Executing && AllLeavesTerminal(doc.Nodes) {
		doc.Phase = Completed
	}
	return doc, nil
}

func ApplyPlanMark(current *PlanDocument, mode string, input PlanMarkInput) (PlanDocument, error) {
	if mode != "executing" || current == nil || current.Phase != Executing || input.PlanID == "" || current.PlanID != input.PlanID {
		return PlanDocument{}, errors.New("只能更新当前正在执行的计划")
	}
	if len(input.Updates) == 0 {
		return PlanDocument{}, errors.New("请提供要更新的步骤")
	}
	doc := *current
	doc.Nodes = slices.Clone(current.Nodes)
	parents := parentIDs(doc.Nodes)
	for _, update := range input.Updates {
		i := slices.IndexFunc(doc.Nodes, func(n PlanNode) bool { return n.ID == update.ID })
		if i < 0 || parents[update.ID] {
			return PlanDocument{}, fmt.Errorf("请更新存在的叶子步骤：%q", update.ID)
		}
		node := &doc.Nodes[i]
		// Compare against the durable binding before applying this batch.
		ref := current.Nodes[i].AgentRef
		if (update.ExpectedExecutionID != nil && (ref == nil || ref.ExecutionID != *update.ExpectedExecutionID)) ||
			(update.ExpectedRequestID != nil && (ref == nil || ref.RequestID != *update.ExpectedRequestID)) {
			return PlanDocument{}, fmt.Errorf("步骤 %q 的智能体执行已变化", node.ID)
		}
		if update.Status != nil {
			if !validStatus(*update.Status) {
				return PlanDocument{}, fmt.Errorf("步骤 %q 的状态无效", node.ID)
			}
			node.Status = *update.Status
		}
		if update.Note != nil {
			if utf8.RuneCountInString(*update.Note) > 200 {
				return PlanDocument{}, fmt.Errorf("步骤 %q 的备注最多 200 个字符", node.ID)
			}
			node.Note = *update.Note
		}
		if update.AgentRef != nil {
			if strings.TrimSpace(update.AgentRef.Agent) == "" {
				return PlanDocument{}, fmt.Errorf("步骤 %q 缺少智能体名称", node.ID)
			}
			node.AgentRef = update.AgentRef
		}
	}
	doc.Revision++
	if AllLeavesTerminal(doc.Nodes) {
		doc.Phase = Completed
	}
	return doc, nil
}

func ApproveDraft(current *PlanDocument, planID string, revision int) (PlanDocument, error) {
	if current == nil || current.Phase != Draft || current.PlanID != planID || current.Revision != revision {
		return PlanDocument{}, ErrStaleDraft
	}
	doc := *current
	doc.Phase = Executing
	doc.Revision++
	return doc, nil
}

func ActivePlanFromRecords(records []sessions.Entry) *PlanDocument {
	for i := len(records) - 1; i >= 0; i-- {
		record := records[i]
		if record.Kind == "plan_update" && (record.LoopName == "" || record.LoopName == "root") {
			var doc PlanDocument
			if json.Unmarshal(record.Extra["data"], &doc) == nil && doc.PlanID != "" {
				return &doc
			}
			return nil
		}
	}
	return nil
}

func BuildPlanSummary(doc *PlanDocument) string {
	if doc == nil {
		return ""
	}
	return doc.Title
}

func RenderContextAtom(doc *PlanDocument, mode string) string {
	if doc == nil || doc.Phase == Completed || (doc.Phase == Draft && mode != "planning") {
		return ""
	}
	data, _ := json.Marshal(doc)
	return string(data)
}

func UpdateEntry(doc PlanDocument) sessions.Entry {
	data, _ := json.Marshal(doc)
	return sessions.Entry{Kind: "plan_update", LoopName: "root", Extra: map[string]json.RawMessage{"data": data}}
}
