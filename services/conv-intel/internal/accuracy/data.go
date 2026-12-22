package accuracy

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Kind says where a recording comes from. Results of different kinds are never added up.
type Kind string

const (
	Open      Kind = "open"      // openly licensed recordings of people
	Synthetic Kind = "synthetic" // a text-to-speech voice
	Volunteer Kind = "volunteer" // people who agreed to read the test calls aloud
)

// Clip is one recording with the exact words said.
type Clip struct {
	ID      string `json:"id"`
	Group   string `json:"group"`   // clips of one sentence share a group
	Dialect string `json:"dialect"` // msa, najdi, egyptian, ..., english
	Kind    Kind   `json:"kind"`
	Source  string `json:"source"`
	Licence string `json:"licence"`
	File    string `json:"file"`
	Text    string `json:"text"`
}

// Fact is something the answer or summary must say; any of the patterns, on normalised text, will do.
type Fact struct {
	Name string   `json:"name"`
	Any  []string `json:"any"`
}

// Turn is one thing said on a test call.
type Turn struct {
	Speaker string `json:"speaker"`
	Text    string `json:"text"`
}

// Call is one written test call with what a correct English summary says about it.
type Call struct {
	ID          string   `json:"id"`
	Dialect     string   `json:"dialect"`
	Turns       []Turn   `json:"turns"`
	Reason      []string `json:"reason"`
	Disposition []string `json:"disposition"`
	Facts       []Fact   `json:"facts"`
	Wrong       []string `json:"wrong"` // patterns of things that did not happen
	Reference   string   `json:"reference"`
}

// ClipID names the recording of a turn.
func (c Call) ClipID(turn int) string { return fmt.Sprintf("%s-%02d", c.ID, turn+1) }

// Question is one customer question; Article is empty when the knowledge base has no answer.
type Question struct {
	ID        string `json:"id"`
	Dialect   string `json:"dialect"`
	Q         string `json:"q"`
	Article   string `json:"article"`
	Facts     []Fact `json:"facts"`
	Reference string `json:"reference"`
}

// Dir is services/conv-intel/testdata/accuracy.
func Dir() string {
	_, file, _, _ := runtime.Caller(0)
	return filepath.Join(filepath.Dir(file), "../../testdata/accuracy")
}

func readLines[T any](path string) ([]T, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []T
	sc := bufio.NewScanner(f)
	sc.Buffer(nil, 1<<20)
	for n := 1; sc.Scan(); n++ {
		if strings.TrimSpace(sc.Text()) == "" {
			continue
		}
		var v T
		if err := json.Unmarshal(sc.Bytes(), &v); err != nil {
			return nil, fmt.Errorf("%s line %d: %w", path, n, err)
		}
		out = append(out, v)
	}
	return out, sc.Err()
}

// Calls reads the test calls, Questions the test questions.
func Calls() ([]Call, error) { return readLines[Call](filepath.Join(Dir(), "calls.jsonl")) }
func Questions() ([]Question, error) {
	return readLines[Question](filepath.Join(Dir(), "questions.jsonl"))
}

// Clips reads dir/clips.jsonl; file names in it are relative to dir.
func Clips(dir string) ([]Clip, error) {
	cs, err := readLines[Clip](filepath.Join(dir, "clips.jsonl"))
	for i := range cs {
		cs[i].File = filepath.Join(dir, filepath.Base(cs[i].File))
		if cs[i].Kind != Open && cs[i].Kind != Synthetic && cs[i].Kind != Volunteer {
			return nil, fmt.Errorf("%s: clip %s has no valid kind", dir, cs[i].ID)
		}
		if cs[i].Group == "" {
			cs[i].Group = cs[i].ID
		}
	}
	return cs, err
}

// WriteClips writes dir/clips.jsonl.
func WriteClips(dir string, cs []Clip) error {
	var b strings.Builder
	for _, c := range cs {
		c.File = filepath.Base(c.File)
		j, err := json.Marshal(c)
		if err != nil {
			return err
		}
		b.Write(j)
		b.WriteByte('\n')
	}
	return os.WriteFile(filepath.Join(dir, "clips.jsonl"), []byte(b.String()), 0o644)
}

func matches(patterns []string, normalised string) bool {
	for _, p := range patterns {
		if regexp.MustCompile(p).MatchString(normalised) {
			return true
		}
	}
	return false
}

// missing lists the facts the text does not state.
func missing(facts []Fact, text string) []string {
	var out []string
	t := " " + Normalize(text) + " "
	for _, f := range facts {
		if !matches(f.Any, t) {
			out = append(out, f.Name)
		}
	}
	return out
}

var number = regexp.MustCompile(`\d+`)

// Number words (normalised) that a summary may write as a digit.
var numberWords = []struct {
	re *regexp.Regexp
	n  []string
}{
	{regexp.MustCompile(`(^| )(واحد|وحده|يوم|one|a|an) `), []string{"1"}},
	{regexp.MustCompile(`اثني|اتني|ثنتي|يومين|ساعتين|ساعتان|شهرين|مرتين|اسبوعين|كلتا|العمليتين|two|twice|both`), []string{"2"}},
	{regexp.MustCompile(`ثلاث|تلات|three`), []string{"3"}},
	{regexp.MustCompile(`اربع|four`), []string{"4"}},
	{regexp.MustCompile(`خمس|five`), []string{"5"}},
	{regexp.MustCompile(`ست(ه| )|six`), []string{"6"}},
	{regexp.MustCompile(`سبع|اسبوع|week|seven`), []string{"7"}},
	{regexp.MustCompile(`اسبوعين|two weeks`), []string{"14"}},
	{regexp.MustCompile(`شهر|month`), []string{"30"}},
	{regexp.MustCompile(`عشر|ten `), []string{"10"}},
	{regexp.MustCompile(`نصف|half`), []string{"30", "50"}},
	{regexp.MustCompile(`forty`), []string{"40"}},
	{regexp.MustCompile(`سنه|عام|year`), []string{"1", "12"}},
}

// unsupported lists the numbers in text that its source does not contain. An invented amount, date or order
// number is the mistake that costs a contact center most, and it can be checked without another model.
func unsupported(text, source string) []string {
	src := " " + Normalize(source) + " "
	have := map[string]bool{}
	for _, n := range number.FindAllString(src, -1) {
		have[strings.TrimLeft(n, "0")] = true
		if len(n) <= 2 { // 3 in the afternoon is 15:00
			h := 0
			_, _ = fmt.Sscan(n, &h)
			if h > 0 && h < 12 {
				have[fmt.Sprint(h+12)] = true
			}
		}
	}
	for _, w := range numberWords {
		if w.re.MatchString(src) {
			for _, n := range w.n {
				have[n] = true
			}
		}
	}
	var out []string
	for _, n := range number.FindAllString(Normalize(text), -1) {
		n = strings.TrimLeft(n, "0")
		if n != "" && !have[n] {
			have[n] = true
			out = append(out, n)
		}
	}
	return out
}

// arabic reports whether most letters of s are Arabic.
func arabic(s string) bool {
	ar, other := 0, 0
	for _, r := range s {
		switch {
		case r >= 0x0600 && r <= 0x06ff:
			ar++
		case r >= 'A' && r <= 'z':
			other++
		}
	}
	return ar > other
}
