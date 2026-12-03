package redact

import (
	"strings"
	"testing"
)

func TestCardForms(t *testing.T) {
	cases := []struct {
		name, in string
		card     bool
	}{
		{"plain digits", "my card is 4111 1111 1111 1111 thanks", true},
		{"dashes", "4111-1111-1111-1111", true},
		{"no spaces", "number 5500005555555559 ok", true},
		{"english words", "four one one one one one one one one one one one one one one one", true},
		{"double", "four double one double one one one one one one one one one one one one", true},
		{"mixed words and digits", "it's 4111 one one one one 1111 1111", true},
		{"arabic indic", "رقم البطاقة ٤١١١ ١١١١ ١١١١ ١١١١", true},
		{"persian digits", "۴۱۱۱۱۱۱۱۱۱۱۱۱۱۱۱", true},
		{"arabic words", "اربعة واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد واحد", true},
		{"arabic words with waw", "أربعة وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد وواحد", true},
		{"zero width inside", "4111​1111 1111 1111", true},
		{"near card with card words", "the card number is 4111 1111 1111 1112", true},
		{"near card, no context", "reference 4111 1111 1111 1112", false},
		{"phone with plus", "call me on +971 50 123 4567", false},
		{"short number", "order 12345 please", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			out, n := Text(c.in, Options{})
			if got := n.Card > 0; got != c.card {
				t.Fatalf("card=%v want %v: %q -> %q", got, c.card, c.in, out)
			}
			if c.card && !strings.Contains(out, CardMask) {
				t.Fatalf("mask missing: %q", out)
			}
			if c.card {
				for _, d := range []string{"4111", "1111", "5555", "٤١١١"} {
					if strings.Contains(out, d) {
						t.Fatalf("digits left: %q", out)
					}
				}
			}
		})
	}
}

func TestKeepsTextAroundMask(t *testing.T) {
	out, _ := Text("sure, it's 4111 1111 1111 1111 and the name is Sara", Options{})
	if out != "sure, it's "+CardMask+" and the name is Sara" {
		t.Fatalf("got %q", out)
	}
}

func TestCVVAndExpiry(t *testing.T) {
	out, n := Text("the security code is 123 and it expires 08 27", Options{})
	if n.CVV != 1 || n.Expiry != 1 || strings.Contains(out, "123") || strings.Contains(out, "08 27") {
		t.Fatalf("got %q %+v", out, n)
	}
	out, n = Text("رمز الأمان ٤٥٦", Options{})
	if n.CVV != 1 || strings.Contains(out, "٤٥٦") {
		t.Fatalf("arabic cvv: %q %+v", out, n)
	}
	// "three" alone is not a CVV.
	if _, n := Text("I waited three days", Options{}); n.Any() {
		t.Fatalf("false positive %+v", n)
	}
}

func TestPartialMasking(t *testing.T) {
	out, n := Text("it's 4111 1111", Options{MaskDigitRunsFrom: 4})
	if n.Digits != 1 || strings.Contains(out, "4111") {
		t.Fatalf("got %q", out)
	}
}

func TestCardContext(t *testing.T) {
	// The card words came in an earlier segment.
	if _, n := Text("4111 1111 1111 1112", Options{CardContext: true}); n.Card != 1 {
		t.Fatal("near card not masked with context")
	}
}

func TestTrailingLeading(t *testing.T) {
	if n := TrailingDigits("my card number is 4111 1111"); n != 8 {
		t.Fatalf("trailing %d", n)
	}
	if n := TrailingDigits("four one one one."); n != 4 {
		t.Fatalf("trailing words %d", n)
	}
	if n := TrailingDigits("I have 2 cards"); n != 0 {
		t.Fatalf("trailing none %d", n)
	}
	if n := LeadingDigits("1111 1111 that's it"); n != 8 {
		t.Fatalf("leading %d", n)
	}
	if n := LeadingDigits("thanks 1111"); n != 0 {
		t.Fatalf("leading none %d", n)
	}
}

func TestLuhn(t *testing.T) {
	for _, ok := range []string{"4111111111111111", "5500005555555559", "378282246310005"} {
		if !Luhn(ok) {
			t.Fatal(ok)
		}
	}
	if Luhn("4111111111111112") {
		t.Fatal("bad luhn passed")
	}
}
