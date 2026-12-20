package core

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "../../../..")
}

// The messaging port decides exactly like the voice agent on every test call (P5-07).
func TestLanguageTrackerMatchesVoiceAgent(t *testing.T) {
	f, err := os.Open(filepath.Join(repoRoot(t), "tests/data/language/calls.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	type utt struct {
		Text   string  `json:"text"`
		Label  *string `json:"label"`
		Truth  string  `json:"truth"`
		Expect string  `json:"expect"`
	}
	var call struct {
		ID         string   `json:"id"`
		Known      bool     `json:"known"`
		Initial    string   `json:"initial"`
		Languages  []string `json:"languages"`
		SwitchAt   *int     `json:"switch_at"`
		Utterances []utt    `json:"utterances"`
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	calls, by2, switches, sameTurn := 0, 0, 0, 0
	for sc.Scan() {
		call.SwitchAt = nil
		if err := json.Unmarshal(sc.Bytes(), &call); err != nil {
			t.Fatal(err)
		}
		calls++
		tr := NewLanguageTracker(call.Languages, call.Initial, call.Known)
		for k, u := range call.Utterances {
			label := ""
			if u.Label != nil {
				label = *u.Label
			}
			tr.Observe(u.Text, label)
			if tr.Lang != u.Expect {
				t.Fatalf("%s utterance %d %q (label %q): Go %s, Python %s", call.ID, k, u.Text, label, tr.Lang, u.Expect)
			}
			if k == 1 && tr.Lang == u.Truth {
				by2++
			}
			if call.SwitchAt != nil && k == *call.SwitchAt {
				switches++
				if tr.Lang == u.Truth {
					sameTurn++
				}
			}
		}
	}
	if calls < 100 {
		t.Fatalf("only %d calls", calls)
	}
	t.Logf("%d calls: right by the 2nd message %d, switches followed at once %d/%d", calls, by2, sameTurn, switches)
	if by2*100 < calls*97 || sameTurn*100 < switches*97 {
		t.Fatalf("targets missed")
	}
}

// The word lists are the voice agent's, word for word.
func TestLanguageWordListsMatchVoiceAgent(t *testing.T) {
	src, err := os.ReadFile(filepath.Join(repoRoot(t), "services/voice-agent/voice_agent/language.py"))
	if err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]map[string]bool{"SHARED": langShared, "ARABIZI": langArabizi, "ENGLISH": langEnglish} {
		m := regexp.MustCompile(`(?s)\n` + name + ` = frozenset\("""(.*?)"""`).FindSubmatch(src)
		if m == nil {
			t.Fatalf("%s not found in language.py", name)
		}
		want := wordSet(string(m[1]))
		var missing, extra []string
		for w := range want {
			if !got[w] {
				missing = append(missing, w)
			}
		}
		for w := range got {
			if !want[w] {
				extra = append(extra, w)
			}
		}
		sort.Strings(missing)
		sort.Strings(extra)
		if len(missing)+len(extra) > 0 {
			t.Errorf("%s differs from language.py: missing %s; extra %s", name, strings.Join(missing, " "), strings.Join(extra, " "))
		}
	}
}

func TestAnswerLanguageFollowsTheCustomer(t *testing.T) {
	for _, tc := range []struct {
		conv  string
		texts []string
		want  string
	}{
		{"", []string{"وين طلبي؟"}, "ar"},
		{"ar", []string{"وين طلبي؟", "ok"}, "ar"}, // "ok" is not a switch
		{"ar", []string{"وين طلبي؟", "thank you"}, "ar"},
		{"ar", []string{"وين طلبي؟", "Can you send me the invoice by email"}, "en"},
		{"en", []string{"hello", "abi a3ref kam el raseed"}, "ar"}, // Arabizi
		{"en", []string{"Where is my order", "inshallah today"}, "en"},
	} {
		if got := trackLanguage([]string{"en", "ar"}, "en", tc.conv, tc.texts); got != tc.want {
			t.Errorf("%q %q: %s, want %s", tc.conv, tc.texts, got, tc.want)
		}
	}
}
