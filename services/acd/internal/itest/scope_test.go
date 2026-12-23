package itest

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// A supervisor limited to their own queues (migration 115): queues, agents with and without a phone, agent states.
func TestSupervisorScope(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	admin, err := pgx.Connect(ctx, need(t, "ACD_IT_ADMIN_URL"))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	sfx := make([]byte, 4)
	_, _ = rand.Read(sfx)
	tn := seedTenant(t, ctx, admin, "scope"+hex.EncodeToString(sfx))
	user := func(name, role string, sub any) string {
		var id string
		if err := admin.QueryRow(ctx, `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id)
		  VALUES ($1, $2, $3, '$argon2id$dummy', ARRAY[$4], $5) RETURNING id::text`,
			tn.id, name+"@"+tn.domain, name, role, sub).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	boss := user("boss", "supervisor", tn.subs["1003"]) // supervises sales
	chatter := user("chatter", "agent", nil)            // answers sales' chats, has no phone
	e := start(t, ctx, priv)
	defer e.stop()

	A := "/api/v1/tenants/" + tn.id
	tok := e.token(tn.id, "admin", "tenant_admin")
	agent := func(body map[string]any) string { return e.call("POST", A+"/agents", tok, body, 201)["id"].(string) }
	a1, a2 := agent(map[string]any{"extension": "1001"}), agent(map[string]any{"extension": "1002"})
	a3 := agent(map[string]any{"user_id": chatter, "display_name": "Chatter"})
	queue := func(name, number string, supervisors []string, members ...string) string {
		return e.call("POST", A+"/queues", tok, map[string]any{"name": name, "number": number,
			"supervisor_extensions": supervisors, "members": members}, 201)["id"].(string)
	}
	sales, support := queue("sales", "8000", []string{"1003"}, a1, a3), queue("support", "8001", []string{}, a2)

	sup := e.token(tn.id, boss, "supervisor")
	count := func(path, key string) int { return len(e.call("GET", A+path, sup, nil, 200)[key].([]any)) }
	if q, a := count("/queues", "items"), count("/agents", "items"); q != 2 || a != 3 {
		t.Fatalf("rule company: %d queues and %d agents, want 2 and 3", q, a)
	}
	if _, err := admin.Exec(ctx, `INSERT INTO access_policy (tenant_id, supervisors_see) VALUES ($1, 'own_queues')`, tn.id); err != nil {
		t.Fatal(err)
	}
	if q, a := count("/queues", "items"), count("/agents", "items"); q != 1 || a != 2 {
		t.Fatalf("rule own_queues: %d queues and %d agents, want 1 and 2", q, a)
	}
	if q, a := count("/wallboard", "queues"), count("/wallboard", "agents"); q != 1 || a != 2 {
		t.Fatalf("wallboard: %d queues and %d agents, want 1 and 2", q, a)
	}
	e.call("GET", A+"/queues/"+sales, sup, nil, 200)
	e.call("GET", A+"/queues/"+support, sup, nil, 404)
	e.call("GET", A+"/agents/"+a3, sup, nil, 200)
	e.call("PUT", A+"/agents/"+a1+"/state", sup, map[string]any{"state": "available"}, 200)
	e.call("PUT", A+"/agents/"+a2+"/state", sup, map[string]any{"state": "available"}, 404)
}
