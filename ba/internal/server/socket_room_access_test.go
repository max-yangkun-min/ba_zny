package server

import (
	"context"
	"database/sql"
	"reflect"
	"testing"
)

func TestSocketRoomAccessReadsActiveHumanMembership(t *testing.T) {
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	database.SetMaxOpenConns(1)
	_, err = database.Exec(`CREATE TABLE chat_room_member(room_id TEXT,user_id TEXT,kind TEXT,removed_at TEXT);
 INSERT INTO chat_room_member VALUES('private','owner','user',NULL),('private','removed','user','now'),('private','agent-owner','agent',NULL);`)
	if err != nil {
		t.Fatal(err)
	}
	members := socketRoomMembers(database)
	got, err := members(context.Background(), "chat-room:private")
	if err != nil || !reflect.DeepEqual(got, map[string]bool{"owner": true}) {
		t.Fatalf("membership %v %v", got, err)
	}
	database.Close()
	got, err = members(context.Background(), "user:owner")
	if err != nil || got != nil {
		t.Fatalf("ordinary room queried database: %v %v", got, err)
	}
	if _, err = members(context.Background(), "chat-room:private"); err == nil {
		t.Fatal("private room database failure silently allowed")
	}
}
