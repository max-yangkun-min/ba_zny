package sessioncap

import (
	"context"
	"database/sql"
	_ "modernc.org/sqlite"
	"testing"
)

func TestCapabilityRequiresRegistrationAndMatchingOwner(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	id := "00112233-4455-4677-8899-aabbccddeeff"
	owner := OwnerPrefix + id
	_, err = database.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT); CREATE TABLE anonymous_sessions(session_id TEXT PRIMARY KEY,created_by TEXT); INSERT INTO sessions VALUES(?,?); INSERT INTO anonymous_sessions VALUES(?,'creator')`, id, owner, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/api/sessions/" + id, "/api/sessions/" + id + "/messages", "/socket.io/"} {
		got, selected, err := Resolve(context.Background(), database, TokenPrefix+id, "GET", path)
		if err != nil || !selected || got != owner {
			t.Fatalf("path=%s got=%s selected=%v err=%v", path, got, selected, err)
		}
	}
	for _, path := range []string{"/api/sessions", "/api/admin/users", "/api/sessions/other/messages", "/api/sessions/" + id + "/plugins", "/api/sessions/" + id + "/serve/untrusted.html"} {
		_, _, err := Resolve(context.Background(), database, TokenPrefix+id, "GET", path)
		if err == nil {
			t.Fatalf("allowed %s", path)
		}
	}
	_, err = database.Exec(`UPDATE sessions SET user_id='creator' WHERE id=?`, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := Resolve(context.Background(), database, TokenPrefix+id, "GET", "/api/sessions/"+id); err == nil {
		t.Fatal("UUID alone granted access")
	}
}
