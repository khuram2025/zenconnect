package events

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

const tid = "6f1c0b8e-2d3a-4b5c-8d9e-0a1b2c3d4e5f"

func callEvent(t *testing.T, tenant, id string, exts ...string) []byte {
	b, _ := json.Marshal(map[string]any{"specversion": "1.0", "tenantid": tenant, "data": map[string]any{"call_id": id, "extensions": exts}})
	return b
}

func TestResyncWaitsForCallEnd(t *testing.T) {
	mem := &Memory{}
	now := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	r := &Resyncer{Pub: mem, Now: func() time.Time { return now }, MaxDefer: time.Hour}
	ctx := context.Background()
	cmd := CheckSync{DeviceID: "d1", MAC: "805ec0aabbcc", Vendor: "yealink", Extension: "1001", SIPDomain: "acme.local",
		Event: NotifyEvent("yealink"), Extensions: []string{"1001", "1023"}}

	if !r.Request(ctx, tid, "c", cmd) || len(mem.Events()) != 1 {
		t.Fatal("idle phone: send at once")
	}
	if err := r.HandleCallEvent(ctx, "zc."+tid+".call.started", callEvent(t, tid, "call-1", "1023", "2000")); err != nil {
		t.Fatal(err)
	}
	if r.Request(ctx, tid, "c", cmd) || !r.Pending(tid, "d1") || len(mem.Events()) != 1 {
		t.Fatal("busy phone: hold")
	}
	// An event of another tenant changes nothing.
	other := "00000000-0000-4000-8000-000000000000"
	_ = r.HandleCallEvent(ctx, "zc."+other+".call.ended", callEvent(t, other, "call-1", "1023"))
	if !r.Pending(tid, "d1") {
		t.Fatal("other tenant's call ended this tenant's call")
	}
	// tenantid must match the subject.
	if err := r.HandleCallEvent(ctx, "zc."+tid+".call.ended", callEvent(t, other, "call-1", "1023")); err == nil {
		t.Fatal("accepted tenant mismatch")
	}
	_ = r.HandleCallEvent(ctx, "zc."+tid+".call.ended", callEvent(t, tid, "call-1", "1023", "2000"))
	evs := mem.Events()
	if r.Pending(tid, "d1") || len(evs) != 2 {
		t.Fatalf("call ended: send held command (%d events)", len(evs))
	}
	e := evs[1]
	if e.Type != "zc.pbx.cmd.device_check_sync" || e.TenantID != tid || e.DataSchema != "zc.pbx.cmd.device_check_sync/v1" {
		t.Fatalf("%+v", e)
	}
	var data map[string]any
	_ = json.Unmarshal(e.Data, &data)
	if data["event"] != "check-sync;reboot=false" || data["extension"] != "1001" || data["mac"] != "805ec0aabbcc" || data["Extensions"] != nil {
		t.Fatalf("data %v", data)
	}

	// A missed call.ended: the sweep sends after MaxDefer and forgets stale calls.
	r.CallStarted(tid, "call-2", []string{"1001"})
	r.Request(ctx, tid, "c", cmd)
	now = now.Add(30 * time.Minute)
	r.Sweep(ctx)
	if !r.Pending(tid, "d1") {
		t.Fatal("sent too early")
	}
	now = now.Add(31 * time.Minute)
	r.Sweep(ctx)
	if r.Pending(tid, "d1") || len(mem.Events()) != 3 {
		t.Fatal("sweep must send after MaxDefer")
	}
	if NotifyEvent("cisco") != "resync" {
		t.Fatal("cisco event")
	}
}

func TestEnvelope(t *testing.T) {
	e, err := NewEnvelope(tid, "device.bound", "corr", "device/x", map[string]string{"mac": "m"})
	if err != nil || e.SpecVersion != "1.0" || e.Source != "service/device-provisioning" || len(e.ID) != 36 || e.ID[14] != '7' {
		t.Fatalf("%+v %v", e, err)
	}
	if Subject(tid, "device.bound") != "zc."+tid+".pbx.device.bound" {
		t.Fatal("subject")
	}
}
