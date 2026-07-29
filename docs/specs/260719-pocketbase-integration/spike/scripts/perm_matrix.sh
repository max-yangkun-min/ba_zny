#!/usr/bin/env bash
# spike: permission rule 越权 matrix + manageRule + null/"" semantics on v0.39.7
set -u
B=http://127.0.0.1:8091
cd "$(dirname "$0")/.."
SU_PASS=$(cat out/.spike_su_pass)
SU=$(curl -s -X POST $B/api/collections/_superusers/auth-with-password -H 'Content-Type: application/json' \
  -d "{\"identity\":\"spike-admin@example.com\",\"password\":\"$SU_PASS\"}" | jq -r .token)

FAILURES=0
pass(){ echo "PASS: $1"; }
fail(){ echo "FAIL: $1"; FAILURES=$((FAILURES + 1)); }
# expect_code <desc> <actual> <expected>
ec(){ if [ "$2" = "$3" ]; then pass "$1 (got $2)"; else fail "$1 (got $2 want $3)"; fi; }

echo "===== setup: auth collection 'appusers' with manageRule ====="
# manageRule: an app-admin flag field controls who can manage accounts
curl -s -X POST $B/api/collections -H "Authorization: Bearer $SU" -H 'Content-Type: application/json' -d '{
  "name":"appusers","type":"auth",
  "fields":[{"name":"is_app_admin","type":"bool"}],
  "listRule":"id = @request.auth.id",
  "viewRule":"id = @request.auth.id",
  "createRule":null,
  "updateRule":"id = @request.auth.id && @request.body.is_app_admin:changed = false",
  "deleteRule":null,
  "manageRule":"@request.auth.collectionName = \"appusers\" && @request.auth.is_app_admin = true"
}' | jq -r '.name // .message'

# create admin user + normal users A,B via superuser
mkuser(){ curl -s -X POST $B/api/collections/appusers/records -H "Authorization: Bearer $SU" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$1\",\"password\":\"password12345\",\"passwordConfirm\":\"password12345\",\"is_app_admin\":$2}" | jq -r '.id // .message'; }
ADMIN_ID=$(mkuser "admin@app.example.com" true)
A_ID=$(mkuser "alice@app.example.com" false)
B_ID=$(mkuser "bob@app.example.com" false)
echo "admin=$ADMIN_ID A=$A_ID B=$B_ID"

login(){ curl -s -X POST $B/api/collections/appusers/auth-with-password -H 'Content-Type: application/json' \
  -d "{\"identity\":\"$1\",\"password\":\"password12345\"}" | jq -r .token; }
TA=$(login alice@app.example.com); TB=$(login bob@app.example.com); TADM=$(login admin@app.example.com)
echo "tokens: A=${#TA} B=${#TB} admin=${#TADM}"

echo "===== setup: business collection 'notes' with owner rules (candidate expressions) ====="
curl -s -X POST $B/api/collections -H "Authorization: Bearer $SU" -H 'Content-Type: application/json' -d '{
  "name":"notes","type":"base",
  "fields":[
    {"name":"body","type":"text"},
    {"name":"owner","type":"relation","required":true,"maxSelect":1,"collectionId":"'"$(curl -s $B/api/collections/appusers -H "Authorization: Bearer $SU" | jq -r .id)"'"}
  ],
  "listRule":"@request.auth.id != \"\" && owner = @request.auth.id",
  "viewRule":"@request.auth.id != \"\" && owner = @request.auth.id",
  "createRule":"@request.auth.id != \"\" && @request.body.owner = @request.auth.id",
  "updateRule":"owner = @request.auth.id && @request.body.owner = @request.auth.id",
  "deleteRule":"owner = @request.auth.id"
}' | jq -r '.name // .message'

# helper: create note as user token with given owner
mknote(){ curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/collections/notes/records -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d "{\"body\":\"$2\",\"owner\":\"$3\"}"; }

echo "===== MATRIX ====="
# A creates own note (owner=A) -> 200
CODE=$(mknote "$TA" "alice-note" "$A_ID"); ec "A create own note" "$CODE" "200"
# capture A's note id
NOTE_A=$(curl -s "$B/api/collections/notes/records" -H "Authorization: Bearer $TA" | jq -r '.items[0].id')
# A tries to create note with owner=B -> denied (PocketBase create-rule failure = 400)
CODE=$(mknote "$TA" "forge-owner" "$B_ID"); ec "A create note owner=B (forge) -> denied" "$CODE" "400"
# unauth create -> denied (PocketBase create-rule failure = 400)
CODE=$(mknote "" "anon" "$A_ID"); ec "unauth create -> denied" "$CODE" "400"
# B list -> should not see A's note (0 items)
BCOUNT=$(curl -s "$B/api/collections/notes/records" -H "Authorization: Bearer $TB" | jq '.items|length'); ec "B cannot list A's notes" "$BCOUNT" "0"
# nonempty list rule filters anonymous callers to an empty result (200), rather than returning 403
UCOUNT=$(curl -s "$B/api/collections/notes/records" | jq '.items|length'); ec "unauth list returns empty result" "$UCOUNT" "0"
# B view A's note -> 404 (rule filtered)
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$B/api/collections/notes/records/$NOTE_A" -H "Authorization: Bearer $TB"); ec "B view A's note -> denied" "$CODE" "404"
# B update A's note -> 404/403
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$B/api/collections/notes/records/$NOTE_A" -H "Authorization: Bearer $TB" -H 'Content-Type: application/json' -d '{"body":"hacked"}'); ec "B update A's note -> denied" "$CODE" "404"
# A changes own note owner -> B : should FAIL (updateRule @request.body.owner = auth.id)
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X PATCH "$B/api/collections/notes/records/$NOTE_A" -H "Authorization: Bearer $TA" -H 'Content-Type: application/json' -d "{\"owner\":\"$B_ID\"}"); ec "A change own note owner->B -> denied" "$CODE" "404"
# B delete A's note -> 404
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$B/api/collections/notes/records/$NOTE_A" -H "Authorization: Bearer $TB"); ec "B delete A's note -> denied" "$CODE" "404"

echo "===== manageRule and createRule account-management boundary ====="
# manageRule doesn't grant create; createRule is still null, so app-admin is denied.
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/collections/appusers/records -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' -d '{"email":"carol@app.example.com","password":"password12345","passwordConfirm":"password12345","is_app_admin":false}'); ec "manageRule alone cannot create user" "$CODE" "403"
# Grant account creation only to app admins.
curl -s -X PATCH $B/api/collections/appusers -H "Authorization: Bearer $SU" -H 'Content-Type: application/json' \
  -d '{"createRule":"@request.auth.is_app_admin = true"}' | jq -r '.name // .message'
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/collections/appusers/records -H "Authorization: Bearer $TADM" -H 'Content-Type: application/json' -d '{"email":"carol@app.example.com","password":"password12345","passwordConfirm":"password12345","is_app_admin":false}'); ec "app-admin via createRule creates user" "$CODE" "200"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/collections/appusers/records -H "Authorization: Bearer $TA" -H 'Content-Type: application/json' -d '{"email":"mallory@app.example.com","password":"password12345","passwordConfirm":"password12345","is_app_admin":true}'); ec "normal user cannot create account" "$CODE" "400"

echo "===== null vs \"\" rule semantics ====="
# collection with createRule="" (public) vs listRule=null (locked)
curl -s -X POST $B/api/collections -H "Authorization: Bearer $SU" -H 'Content-Type: application/json' -d '{
  "name":"pubform","type":"base",
  "fields":[{"name":"msg","type":"text"}],
  "listRule":null,"viewRule":null,
  "createRule":"","updateRule":null,"deleteRule":null
}' | jq -r '.name // .message'
# unauth create on ""(public) -> 200
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST $B/api/collections/pubform/records -H 'Content-Type: application/json' -d '{"msg":"anon submit"}'); ec 'createRule="" allows anon create (public)' "$CODE" "200"
# unauth list on null(locked) -> 403
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$B/api/collections/pubform/records"); ec 'listRule=null locks (only superuser) -> anon denied' "$CODE" "403"
# even normal authed user list on null -> 403
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$B/api/collections/pubform/records" -H "Authorization: Bearer $TA"); ec 'listRule=null -> authed user also denied' "$CODE" "403"
echo "===== DONE ====="
if [ "$FAILURES" -ne 0 ]; then
  echo "permission matrix failed: $FAILURES expectation(s) mismatched" >&2
  exit 1
fi
