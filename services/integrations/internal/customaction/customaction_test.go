package customaction

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/khuram2025/zenconnect/services/integrations/internal/connector"
	"github.com/khuram2025/zenconnect/services/integrations/internal/mockcourier"
)

func def(url string) Definition {
	d := Definition{
		Name: "courier_status", Label: "Courier", Kind: "read", Method: "GET", URL: url + "/v1/shipments/{{input.id}}",
		Query:       map[string]string{"lang": "{{input.lang}}", "key": "{{secret.extra}}"},
		Headers:     map[string]string{"X-Trace": "zc"},
		Auth:        Auth{Type: "bearer"},
		InputFields: []InputField{{Name: "id", Type: TString, Required: true, Pattern: "[A-Z0-9]{6,12}"}, {Name: "lang", Type: TEnum, Enum: []string{"en", "ar"}}},
		OutputFields: []OutputField{{Name: "status", Path: "$.shipment.status"}, {Name: "city", Path: "shipment.last_scan.city"},
			{Name: "missing", Path: "$.nope[2]"}},
	}
	if fe := Validate(&d); len(fe) > 0 {
		panic(fe)
	}
	return d
}

func TestBuildPlacesSecretsAndEscapesInputs(t *testing.T) {
	d := def("https://courier.example.com")
	if got := d.SecretsNeeded(); strings.Join(got, ",") != "extra,token" {
		t.Errorf("secrets needed: %v", got)
	}
	in, err := CheckInput(d, json.RawMessage(`{"id":"ZC100001"}`))
	if err != nil {
		t.Fatal(err)
	}
	sec := map[string]string{"token": "tok-1234", "extra": "xyz-5678"}
	req, shown, err := Build(d, in, sec, "")
	if err != nil {
		t.Fatal(err)
	}
	if req.URL.Path != "/v1/shipments/ZC100001" || req.URL.Query().Get("key") != "xyz-5678" || req.URL.Query().Has("lang") {
		t.Errorf("url: %s", req.URL)
	}
	if req.Header.Get("Authorization") != "Bearer tok-1234" {
		t.Errorf("auth header")
	}
	b, _ := json.Marshal(shown)
	if strings.Contains(string(b), "tok-1234") || strings.Contains(string(b), "xyz-5678") {
		t.Errorf("shown request leaks a secret: %s", b)
	}
	// Path traversal in an input is escaped, never a new path.
	d.InputFields[0].Pattern = ""
	in, _ = CheckInput(d, json.RawMessage(`{"id":"../admin?x=1"}`))
	req, _, _ = Build(d, in, sec, "")
	if !strings.Contains(req.URL.RawPath+req.URL.Path, "..%2Fadmin%3Fx=1") && req.URL.EscapedPath() != "/v1/shipments/..%2Fadmin%3Fx=1" {
		t.Errorf("escaped path: %s", req.URL.EscapedPath())
	}
}

func TestBodyTemplateKeepsTypes(t *testing.T) {
	d := Definition{Name: "pay_link", Label: "Pay", Kind: "write", Method: "POST", URL: "https://p.example.com/links",
		Body:        json.RawMessage(`{"amount":"{{input.amount}}","ref":"INV {{input.ref}}","opt":"{{input.note}}","fixed":[1,"a"]}`),
		InputFields: []InputField{{Name: "amount", Type: TNumber, Required: true}, {Name: "ref", Type: TString}, {Name: "note", Type: TString}}}
	if fe := Validate(&d); len(fe) > 0 {
		t.Fatal(fe)
	}
	in, err := CheckInput(d, json.RawMessage(`{"amount":"12.5","ref":"7"}`))
	if err != nil {
		t.Fatal(err)
	}
	_, shown, err := Build(d, in, nil, "key-1")
	if err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	_ = json.Unmarshal(shown.Body, &body)
	if body["amount"] != 12.5 || body["ref"] != "INV 7" || body["opt"] != nil || len(body["fixed"].([]any)) != 2 {
		t.Errorf("body: %s", shown.Body)
	}
	if _, ok := body["opt"]; ok {
		t.Errorf("an optional input left out drops its key: %s", shown.Body)
	}
}

func TestCheckInput(t *testing.T) {
	d := Definition{InputFields: []InputField{
		{Name: "n", Type: TInteger, Required: true, Min: ptr(1), Max: ptr(10)},
		{Name: "p", Type: TPhone}, {Name: "d", Type: TDate}, {Name: "b", Type: TBoolean},
	}}
	if _, err := CheckInput(d, json.RawMessage(`{"n":3,"p":"+966 55 000 1111","d":"2026-12-20","b":true}`)); err != nil {
		t.Errorf("good: %v", err)
	}
	_, err := CheckInput(d, json.RawMessage(`{"n":3.5,"p":"call me","d":"2026-02-30","x":1}`))
	var ie *InputError
	if !errors.As(err, &ie) || len(ie.Errors) != 4 {
		t.Errorf("bad: %v", err)
	}
}

func ptr(f float64) *float64 { return &f }

func TestRunAgainstMockCourier(t *testing.T) {
	m := httptest.NewServer(mockcourier.New())
	defer m.Close()
	d := def(m.URL)
	d.Query = map[string]string{}
	ctx := context.Background()
	in, _ := CheckInput(d, json.RawMessage(`{"id":"ZC100002"}`))
	res, err := Run(ctx, http.DefaultClient, d, in, map[string]string{"token": mockcourier.DefaultToken}, "")
	if err != nil || !res.Found || res.Fields["status"] != "out_for_delivery" || res.Fields["city"] != "Jeddah" || res.Fields["missing"] != nil {
		t.Fatalf("run: %+v %v", res, err)
	}
	in, _ = CheckInput(d, json.RawMessage(`{"id":"ZC999999"}`))
	if res, err := Run(ctx, http.DefaultClient, d, in, map[string]string{"token": mockcourier.DefaultToken}, ""); err != nil || res.Found {
		t.Errorf("not found: %+v %v", res, err)
	}
	if _, err := Run(ctx, http.DefaultClient, d, in, map[string]string{"token": "nope"}, ""); connector.KindOf(err) != connector.KindAuth {
		t.Errorf("wrong token: %v", err)
	}
	if _, err := Run(ctx, http.DefaultClient, d, in, map[string]string{}, ""); connector.KindOf(err) != connector.KindConfig {
		t.Errorf("missing secret: %v", err)
	}
}
