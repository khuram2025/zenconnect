package compliance

import (
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/dialer/internal/phone"
)

func TestLabPack(t *testing.T) {
	if EnableLab() == nil {
		t.Fatal("lab pack enabled without lab numbers")
	}
	if err := phone.EnableLab("+99900"); err != nil {
		t.Fatal(err)
	}
	defer phone.DisableLab()
	defer DisableLab()
	if err := EnableLab(); err != nil {
		t.Fatal(err)
	}
	p, ok := Builtin(phone.LabISO)
	if !ok {
		t.Fatal("no lab pack")
	}
	r := Merge(p, Restrictions{})
	at3am := time.Date(2026, 12, 6, 3, 0, 0, 0, time.UTC) // a Sunday, 03:00
	for _, mode := range []string{ModePreview, ModeProgressive, ModePower, ModePredictive} {
		d := Check(r, Callee{E164: "+999001000001"}, History{Attempts: []time.Time{at3am.Add(-time.Minute)}}, mode, false, false, "", at3am)
		if !d.OK {
			t.Errorf("%s: lab call refused: %+v", mode, d)
		}
	}
	if d := Check(r, Callee{E164: "+999001000001"}, History{}, ModePredictive, false, true, "", at3am); d.OK || d.Reason != ReasonDNC {
		t.Errorf("DNC not applied to lab numbers: %+v", d)
	}
}
