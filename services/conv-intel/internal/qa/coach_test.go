package qa

import (
	"strings"
	"testing"
)

var coachCall = []Segment{
	{Seq: 1, Speaker: "agent", Text: "Thanks for calling, how can I help?", StartMS: 0},
	{Seq: 2, Speaker: "customer", Text: "This is the third time I call about the same invoice", StartMS: 4000},
	{Seq: 3, Speaker: "agent", Text: "You have to send an e-mail for that.", StartMS: 9000},
	{Seq: 4, Speaker: "customer", Text: "أرسلت الفاتورة مرتين", StartMS: 14000},
	{Seq: 5, Speaker: "agent", Text: "I will open a case and call you back tomorrow at ten.", StartMS: 20000},
}

func TestParseMoments(t *testing.T) {
	keep, dropped, err := ParseMoments("Here you are:\n"+`{"moments":[
	  {"kind":"improve","title":"Sent the customer away","quote":"you have to send an e-mail for that","what":"The customer had called three times and was told to write.","suggestion":"Next time, open the case yourself while the customer is on the line."},
	  {"kind":"improve","title":"Missed the second invoice","quote":"ارسلت الفاتورة مرتين","what":"The customer said they sent it twice.","suggestion":"Next time, confirm that you found both."},
	  {"kind":"praise","title":"Gave a clear next step","quote":"call you back tomorrow at ten","what":"You named a day and a time.","suggestion":"Keep giving the customer an exact time."},
	  {"kind":"improve","title":"Invented","quote":"please hold the line forever","what":"x","suggestion":"y"},
	  {"kind":"improve","title":"Sounded bored","quote":"how can I help","what":"The greeting was flat.","suggestion":"Smile."},
	  {"kind":"improve","title":"Calm the customer","quote":"how can I help","what":"The customer was frustrated.","suggestion":"Say sorry."},
	  {"kind":"praise","title":"Patient","quote":"third time I call","what":"The customer explained.","suggestion":"Keep it up."},
	  {"kind":"fire","title":"No","quote":"how can I help","what":"x","suggestion":"y"},
	  {"kind":"improve","title":"Same line again","quote":"You have to send an e-mail","what":"x","suggestion":"y"}
	]} thanks`, coachCall)
	if err != nil || len(keep) != 3 || dropped != 6 {
		t.Fatalf("%v dropped %d: %+v", err, dropped, keep)
	}
	if keep[0].Seq != 3 || keep[0].AtMS != 9000 || keep[1].Seq != 4 || keep[2].Kind != "praise" || keep[2].AtMS != 20000 {
		t.Fatalf("%+v", keep)
	}
	if keep, _, err := ParseMoments(`{"moments":[]}`, coachCall); err != nil || keep == nil || len(keep) != 0 {
		t.Fatalf("nothing worth it: %v %v", keep, err)
	}
	for _, bad := range []string{"", "no JSON", `{"answers":[]}`, `{"moments":[{]}`} {
		if _, _, err := ParseMoments(bad, coachCall); err == nil {
			t.Fatalf("%q was accepted", bad)
		}
	}
}

func TestCoachable(t *testing.T) {
	if !Coachable(coachCall) || Coachable(coachCall[:3]) {
		t.Fatal("needs three agent lines and two of the customer")
	}
	mixed := append([]Segment{{Seq: 0, Speaker: "unknown", Text: "hello"}}, coachCall...)
	if Coachable(mixed) {
		t.Fatal("who said what must be known")
	}
	sys, user := CoachPrompt(coachCall)
	if !strings.Contains(sys, "tone of voice") || !strings.Contains(user, "[00:09 agent] You have to send") {
		t.Fatal(sys, user)
	}
}
