package api_test

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"testing"
)

// Teams, channels, threaded posts, meeting cards, Files, Activity and saved messages (migrations 133-134).
func TestTeamsChannelsThreads(t *testing.T) {
	e := start(t)
	a := e.a
	alice, bob, carol, sam := e.token(a, "alice"), e.token(a, "bob"), e.token(a, "carol"), e.token(a, "sam")
	base := tp(a)

	// Create a private team: the creator owns it, and it comes with a General channel.
	r := e.ok(e.do(alice, "POST", base+"/teams", map[string]any{
		"name": "  Sales floor ", "description": "Inbound sales", "visibility": "private", "color": "teal", "user_ids": []string{a.users["bob"]},
	}), 201)
	team := r.body["id"].(string)
	if r.body["name"] != "Sales floor" || r.body["my_role"] != "owner" || r.body["member_count"].(float64) != 2 || r.body["color"] != "teal" {
		t.Fatalf("team: %s", r.raw)
	}
	e.ok(e.do(alice, "POST", base+"/teams", map[string]any{"name": "sales FLOOR"}), 422)                               // names are unique, any case
	e.ok(e.do(alice, "POST", base+"/teams", map[string]any{"name": "X", "color": "neon"}), 422)                        // palette only
	e.ok(e.do(alice, "POST", base+"/teams", map[string]any{"name": "X", "user_ids": []string{e.b.users["bob"]}}), 422) // other company

	// Old apps don't see channels; the console asks for them.
	chats := e.ok(e.do(bob, "GET", base+"/conversations", nil), 200).body["items"].([]any)
	if len(chats) != 0 {
		t.Fatalf("channels leaked to old apps: %v", chats)
	}
	convs := e.ok(e.do(bob, "GET", base+"/conversations?include_channels=true", nil), 200).body["items"].([]any)
	if len(convs) != 1 {
		t.Fatalf("want General: %v", convs)
	}
	general := convs[0].(map[string]any)
	if general["kind"] != "channel" || general["title"] != "General" || general["team_id"] != team || general["is_general"] != true {
		t.Fatalf("general: %v", general)
	}
	gid := general["id"].(string)

	// Carol is not in the private team: it is invisible to her, and she can't join it.
	e.ok(e.do(carol, "GET", base+"/teams/"+team, nil), 404)
	e.ok(e.do(carol, "POST", base+"/teams/"+team+"/join", nil), 404)
	e.ok(e.do(carol, "GET", base+"/conversations/"+gid+"/messages", nil), 404)
	if n := len(e.ok(e.do(carol, "GET", base+"/teams?discover=true", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatalf("private team discoverable: %d", n)
	}

	// Members (not owners) can add channels but not people; owners add people, who join every channel.
	r = e.ok(e.do(bob, "POST", base+"/teams/"+team+"/channels", map[string]any{"name": "Leads", "description": "Hot leads"}), 201)
	leads := r.body["id"].(string)
	if r.body["kind"] != "channel" || r.body["me"].(map[string]any)["role"] != "member" {
		t.Fatalf("channel: %s", r.raw)
	}
	e.ok(e.do(bob, "POST", base+"/teams/"+team+"/channels", map[string]any{"name": "leads"}), 422)
	e.ok(e.do(bob, "POST", base+"/teams/"+team+"/members", map[string]any{"user_ids": []string{a.users["carol"]}}), 403)
	e.ok(e.do(alice, "POST", base+"/teams/"+team+"/members", map[string]any{"user_ids": []string{a.users["carol"]}}), 200)
	cs := e.open(a, "carol", "web")
	if n := len(e.ok(e.do(carol, "GET", base+"/conversations?include_channels=true", nil), 200).body["items"].([]any)); n != 2 {
		t.Fatalf("carol should be in both channels, got %d", n)
	}
	// Channel membership follows the team: chat member calls are refused.
	e.ok(e.do(alice, "POST", base+"/conversations/"+leads+"/members", map[string]any{"user_ids": []string{a.users["sam"]}}), 403)
	e.ok(e.do(carol, "DELETE", base+"/conversations/"+leads+"/members/"+a.users["carol"], nil), 403)
	// Members rename nothing; owners rename channels but not General.
	e.ok(e.do(bob, "PATCH", base+"/conversations/"+leads, map[string]any{"title": "Deals"}), 403)
	e.ok(e.do(bob, "PATCH", base+"/conversations/"+leads, map[string]any{"topic": "Hot leads only"}), 200)
	e.ok(e.do(alice, "PATCH", base+"/conversations/"+leads, map[string]any{"title": "Deals"}), 200)
	e.ok(e.do(alice, "PATCH", base+"/conversations/"+gid, map[string]any{"title": "Main"}), 403)

	// A post with a subject and importance; a reply; a reply to a reply is refused; chats have no threads.
	post := e.ok(e.do(alice, "POST", base+"/conversations/"+leads+"/messages", map[string]any{
		"body": "Q4 pipeline review at 3 <@" + a.users["carol"] + ">", "subject": "Pipeline review", "priority": "important",
	}), 201).body
	pid := post["id"].(string)
	if post["subject"] != "Pipeline review" || post["priority"] != "important" || post["thread_root"] != nil {
		t.Fatalf("post: %v", post)
	}
	e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "second post"}), 201)
	reply := e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "I'll bring numbers", "thread_root": pid}), 201).body
	if reply["thread_root"] != pid {
		t.Fatalf("reply: %v", reply)
	}
	e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "x", "thread_root": reply["id"]}), 422)
	e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "x", "thread_root": pid, "subject": "no"}), 422)
	e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "x", "priority": "panic"}), 422)
	dm := e.ok(e.do(alice, "POST", base+"/conversations", map[string]any{"kind": "direct", "user_ids": []string{a.users["bob"]}}), 201).body["id"].(string)
	e.ok(e.do(alice, "POST", base+"/conversations/"+dm+"/messages", map[string]any{"body": "x", "thread_root": pid}), 422)
	e.ok(e.do(alice, "POST", base+"/conversations/"+dm+"/messages", map[string]any{"body": "Call me", "priority": "urgent"}), 201)

	// The live stream sends the reply and the post's new thread summary.
	tu := cs.wait(t, "thread.updated", func(d map[string]any) bool {
		p := d["post"].(map[string]any)
		return p["id"] == pid && p["thread"].(map[string]any)["count"].(float64) == 1
	})
	if latest := tu["post"].(map[string]any)["thread"].(map[string]any)["latest"].([]any); len(latest) != 1 {
		t.Fatalf("latest replies: %v", tu)
	}

	// Posts view: posts only, the replied-to post moved to the bottom (newest activity), with its thread.
	for i := 0; i < 3; i++ {
		e.ok(e.do(carol, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": fmt.Sprintf("reply %d", i), "thread_root": pid}), 201)
	}
	posts := e.ok(e.do(carol, "GET", base+"/conversations/"+leads+"/messages?posts=true", nil), 200).body["items"].([]any)
	last := posts[len(posts)-1].(map[string]any)
	if last["id"] != pid {
		t.Fatalf("post with new replies should be last: %v", posts)
	}
	for _, p := range posts {
		if p.(map[string]any)["thread_root"] != nil {
			t.Fatalf("reply in posts view: %v", p)
		}
	}
	th := last["thread"].(map[string]any)
	if th["count"].(float64) != 4 || len(th["latest"].([]any)) != 2 || len(th["user_ids"].([]any)) != 2 {
		t.Fatalf("thread summary: %v", th)
	}
	if th["user_ids"].([]any)[0] != a.users["carol"] {
		t.Fatalf("newest replier first: %v", th["user_ids"])
	}
	// Paging posts by activity: the page before the newest post's activity excludes it.
	act := last["activity_seq"].(float64)
	older := e.ok(e.do(carol, "GET", base+fmt.Sprintf("/conversations/%s/messages?posts=true&before=%d", leads, int64(act)), nil), 200).body["items"].([]any)
	for _, p := range older {
		if p.(map[string]any)["id"] == pid {
			t.Fatal("paging by activity returned the newest post again")
		}
	}
	// One post on its own (a thread opened from a link), with its thread.
	one := e.ok(e.do(carol, "GET", base+"/conversations/"+leads+"/messages/"+pid, nil), 200).body
	if one["thread"].(map[string]any)["count"].(float64) != 4 {
		t.Fatalf("single post: %v", one)
	}
	e.ok(e.do(sam, "GET", base+"/conversations/"+leads+"/messages/"+pid, nil), 404)
	// The thread itself, oldest first.
	replies := e.ok(e.do(carol, "GET", base+"/conversations/"+leads+"/messages?thread="+pid, nil), 200).body["items"].([]any)
	if len(replies) != 4 || replies[0].(map[string]any)["body"] != "I'll bring numbers" {
		t.Fatalf("thread: %v", replies)
	}
	// Edit a post's subject; replies have none.
	e.ok(e.do(alice, "PATCH", base+"/conversations/"+leads+"/messages/"+pid, map[string]any{"body": "Q4 review moved to 4 <@" + a.users["carol"] + ">", "subject": "Pipeline review (4pm)"}), 200)
	e.ok(e.do(bob, "PATCH", base+"/conversations/"+leads+"/messages/"+reply["id"].(string), map[string]any{"body": "ok", "subject": "x"}), 422)

	// Meeting card.
	e.ok(e.do(alice, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"kind": "meeting", "meta": map[string]any{"code": "abcdefghij", "title": "Leads sync"}}), 201)
	e.ok(e.do(alice, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"kind": "meeting", "meta": map[string]any{"code": "<script>"}}), 422)

	// Files tab.
	f := e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/files?filename=deck.png", pngBytes(t)), 201).body
	e.ok(e.do(bob, "POST", base+"/conversations/"+leads+"/messages", map[string]any{"body": "", "file_ids": []string{f["id"].(string)}}), 201)
	files := e.ok(e.do(carol, "GET", base+"/conversations/"+leads+"/files", nil), 200).body["items"].([]any)
	if len(files) != 1 || files[0].(map[string]any)["filename"] != "deck.png" || files[0].(map[string]any)["sender_id"] != a.users["bob"] {
		t.Fatalf("files: %v", files)
	}

	// Activity: carol was mentioned; alice sees the replies to her post and a reaction.
	e.ok(e.do(bob, "PUT", base+"/conversations/"+leads+"/messages/"+pid+"/reactions/%F0%9F%91%8D", nil), 204)
	ca := e.ok(e.do(carol, "GET", base+"/activity", nil), 200).body
	if !hasActivity(ca["items"].([]any), "mention", pid) {
		t.Fatalf("carol's activity: %v", ca)
	}
	aa := e.ok(e.do(alice, "GET", base+"/activity", nil), 200).body
	if !hasActivity(aa["items"].([]any), "reply", "") || !hasActivity(aa["items"].([]any), "reaction", pid) || aa["unread"].(float64) < 5 {
		t.Fatalf("alice's activity: %v", aa)
	}
	e.ok(e.do(alice, "POST", base+"/activity/seen", nil), 204)
	if n := e.ok(e.do(alice, "GET", base+"/activity", nil), 200).body["unread"].(float64); n != 0 {
		t.Fatalf("unread after seen: %v", n)
	}
	// Sam (not in the team) sees nothing of it.
	if n := len(e.ok(e.do(sam, "GET", base+"/activity", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatalf("sam's activity: %d", n)
	}

	// Saved messages.
	e.ok(e.do(carol, "PUT", base+"/conversations/"+leads+"/messages/"+pid+"/saved", nil), 204)
	e.ok(e.do(sam, "PUT", base+"/conversations/"+leads+"/messages/"+pid+"/saved", nil), 404)
	saved := e.ok(e.do(carol, "GET", base+"/saved", nil), 200).body["items"].([]any)
	if len(saved) != 1 || saved[0].(map[string]any)["id"] != pid {
		t.Fatalf("saved: %v", saved)
	}

	// Public teams: discoverable and joinable; the last owner can't leave while others remain.
	pub := e.ok(e.do(sam, "POST", base+"/teams", map[string]any{"name": "Everyone", "visibility": "public"}), 201).body["id"].(string)
	disc := e.ok(e.do(bob, "GET", base+"/teams?discover=true", nil), 200).body["items"].([]any)
	if len(disc) != 1 || disc[0].(map[string]any)["my_role"] != nil {
		t.Fatalf("discover: %v", disc)
	}
	e.ok(e.do(bob, "GET", base+"/teams/"+pub, nil), 200)
	e.ok(e.do(bob, "POST", base+"/teams/"+pub+"/channels", map[string]any{"name": "Nope"}), 403)
	e.ok(e.do(bob, "POST", base+"/teams/"+pub+"/join", nil), 200)
	e.ok(e.do(sam, "DELETE", base+"/teams/"+pub+"/members/"+a.users["sam"], nil), 409)
	e.ok(e.do(sam, "PATCH", base+"/teams/"+pub+"/members/"+a.users["sam"], map[string]any{"role": "member"}), 409)
	e.ok(e.do(sam, "PATCH", base+"/teams/"+pub+"/members/"+a.users["bob"], map[string]any{"role": "owner"}), 204)
	e.ok(e.do(sam, "DELETE", base+"/teams/"+pub+"/members/"+a.users["sam"], nil), 204)
	if r := e.ok(e.do(bob, "GET", base+"/teams/"+pub, nil), 200).body; r["member_count"].(float64) != 1 || r["my_role"] != "owner" {
		t.Fatalf("after sam left: %v", r)
	}

	// Channel delete: owners only, never General; leaving the team leaves its channels.
	e.ok(e.do(bob, "DELETE", base+"/conversations/"+leads, nil), 403)
	e.ok(e.do(alice, "DELETE", base+"/conversations/"+gid, nil), 403)
	e.ok(e.do(alice, "DELETE", base+"/conversations/"+dm, nil), 403)
	e.ok(e.do(carol, "DELETE", base+"/teams/"+team+"/members/"+a.users["carol"], nil), 204)
	cs.wait(t, "team.removed", nil)
	e.ok(e.do(carol, "GET", base+"/conversations/"+leads+"/messages", nil), 404)
	e.ok(e.do(alice, "DELETE", base+"/conversations/"+leads, nil), 204)
	e.ok(e.do(bob, "GET", base+"/conversations/"+leads, nil), 404)

	// Other companies see none of it.
	gb := e.token(e.b, "bob")
	e.ok(e.do(gb, "GET", tp(e.b)+"/teams/"+team, nil), 404)
	if n := len(e.ok(e.do(gb, "GET", tp(e.b)+"/teams?discover=true", nil), 200).body["items"].([]any)); n != 0 {
		t.Fatalf("cross-tenant discover: %d", n)
	}
	// Deleting a team removes its channels.
	e.ok(e.do(bob, "DELETE", base+"/teams/"+team, nil), 403)
	e.ok(e.do(alice, "DELETE", base+"/teams/"+team, nil), 204)
	e.ok(e.do(bob, "GET", base+"/conversations/"+gid, nil), 404)
}

func hasActivity(items []any, typ, mid string) bool {
	for _, it := range items {
		m := it.(map[string]any)
		if m["type"] == typ && (mid == "" || m["message"].(map[string]any)["id"] == mid) {
			return true
		}
	}
	return false
}

func pngBytes(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	pic := image.NewRGBA(image.Rect(0, 0, 4, 3))
	pic.Set(1, 1, color.RGBA{0, 128, 255, 255})
	if err := png.Encode(&b, pic); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}
