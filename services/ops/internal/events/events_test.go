package events

import (
	"testing"
	"time"
)

func TestTrunkUseKeepsTheLatestReport(t *testing.T) {
	tr := &Trunks{}
	tr.Apply([]byte("not json"))
	tr.Apply([]byte(`{"type":"zc.pbx.trunk.usage","time":"2026-12-22T10:00:00Z","tenantid":"t1","data":{"trunks":[{"trunk_id":"a","in":2,"out":3},{"trunk_id":"b","in":0,"out":1}]}}`))
	tr.Apply([]byte(`{"type":"zc.pbx.trunk.usage","time":"2026-12-22T10:00:10Z","tenantid":"t1","data":{"trunks":[{"trunk_id":"a","in":1,"out":0}]}}`))
	m := tr.TrunkUse()
	if a := m["a"]; a.In != 1 || a.Out != 0 || !a.At.Equal(time.Date(2026, 12, 22, 10, 0, 10, 0, time.UTC)) {
		t.Errorf("a: %+v", a)
	}
	if b := m["b"]; b.Out != 1 || !b.At.Equal(time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)) {
		t.Errorf("b keeps the time of its own report: %+v", b)
	}
}
