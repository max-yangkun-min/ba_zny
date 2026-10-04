package sessions

import (
	"context"
	"encoding/json"
	"os"
	"testing"
)

func TestSessionAccessFixture(t *testing.T) {
	raw, err := os.ReadFile("../../runner/testdata/session_access.json")
	if err != nil {
		t.Fatal(err)
	}
	var matrix struct {
		Viewer string `json:"viewer"`
		Cases  []struct {
			Name         string  `json:"name"`
			Exists       bool    `json:"exists"`
			Owner        *string `json:"owner"`
			Shared       bool    `json:"shared"`
			Member       bool    `json:"member"`
			ProjectOwner bool    `json:"project_owner"`
			Expected     struct {
				Detail  bool `json:"detail_go"`
				Extra   bool `json:"extra"`
				Write   bool `json:"write"`
				Listing bool `json:"listing"`
				Payload bool `json:"payload"`
			} `json:"expected"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &matrix); err != nil {
		t.Fatal(err)
	}
	for _, tc := range matrix.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			db := fixture(t)
			defer db.Close()
			if _, err := db.Exec(`DELETE FROM sessions WHERE id='s2'; UPDATE sessions SET user_id=?, shared=? WHERE id='s1';
   CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY, user_id TEXT);
   CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT);
   CREATE TABLE agent_board_project_member(project_id INTEGER, user_id TEXT);`, tc.Owner, tc.Shared); err != nil {
				t.Fatal(err)
			}
			projectOwner := "other"
			if tc.ProjectOwner {
				projectOwner = matrix.Viewer
			}
			if _, err := db.Exec(`INSERT INTO agent_board_project VALUES(1, ?); INSERT INTO agent_board_session VALUES(1, 's1');`, projectOwner); err != nil {
				t.Fatal(err)
			}
			if tc.Member {
				if _, err := db.Exec(`INSERT INTO agent_board_project_member VALUES(1, ?)`, matrix.Viewer); err != nil {
					t.Fatal(err)
				}
			}
			if !tc.Exists {
				if _, err := db.Exec(`DELETE FROM sessions`); err != nil {
					t.Fatal(err)
				}
			}
			reader := NewReader(db, SQLite)
			readable, err := reader.Readable(context.Background(), "s1", matrix.Viewer)
			if err != nil || readable != tc.Expected.Detail {
				t.Fatalf("detail=%v err=%v want=%v", readable, err, tc.Expected.Detail)
			}
			rows, err := reader.List(context.Background(), ListOptions{ViewerUserID: &matrix.Viewer})
			if err != nil || (len(rows) > 0) != tc.Expected.Listing {
				t.Fatalf("list=%v err=%v", rows, err)
			}
			if got := tc.Exists && IsOwnerOrShared(tc.Owner, tc.Shared, matrix.Viewer); got != tc.Expected.Extra {
				t.Fatalf("extra=%v", got)
			}
			owned := tc.Exists && IsSessionOwner(tc.Owner, matrix.Viewer)
			if owned != tc.Expected.Write || owned != tc.Expected.Payload {
				t.Fatalf("ownership=%v", owned)
			}
		})
	}
}

func TestReadableMembershipFailureDoesNotGrantAccess(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE agent_board_project_member(project_id INTEGER); CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT);`); err != nil {
		t.Fatal(err)
	}
	allowed, err := NewReader(db, SQLite).Readable(context.Background(), "s1", "outsider")
	if allowed || err == nil {
		t.Fatalf("allowed=%v err=%v", allowed, err)
	}
}

func TestReadableMembershipRevocation(t *testing.T) {
	db := fixture(t)
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE agent_board_project(id INTEGER PRIMARY KEY,user_id TEXT);
 CREATE TABLE agent_board_session(project_id INTEGER, session_id TEXT);
 CREATE TABLE agent_board_project_member(project_id INTEGER,user_id TEXT);
 INSERT INTO agent_board_project VALUES(1,'other'); INSERT INTO agent_board_session VALUES(1,'s1');
 INSERT INTO agent_board_project_member VALUES(1,'viewer');`); err != nil {
		t.Fatal(err)
	}
	reader := NewReader(db, SQLite)
	allowed, err := reader.Readable(context.Background(), "s1", "viewer")
	if !allowed || err != nil {
		t.Fatalf("before revoke allowed=%v err=%v", allowed, err)
	}
	if _, err := db.Exec(`DELETE FROM agent_board_project_member`); err != nil {
		t.Fatal(err)
	}
	allowed, err = reader.Readable(context.Background(), "s1", "viewer")
	if allowed || err != nil {
		t.Fatalf("after revoke allowed=%v err=%v", allowed, err)
	}
}
