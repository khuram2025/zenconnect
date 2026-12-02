package export_test

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/khuram2025/zenconnect/services/reporting/internal/export"
)

func fp(v float64) *float64 { return &v }

var table = export.Table{
	Title:   "Queue: performance [today]",
	Columns: []export.Column{{Key: "queue", Label: "Queue"}, {Key: "offered", Label: "Offered"}, {Key: "sl", Label: "Service level %"}},
	Rows: []map[string]any{
		{"queue": "المبيعات", "offered": fp(120), "sl": fp(81.25)},
		{"queue": "=HYPERLINK(\"http://evil\")", "offered": fp(-3), "sl": nil},
		{"queue": "+cmd", "offered": 7, "sl": (*float64)(nil)},
	},
}

func TestCSV(t *testing.T) {
	var b bytes.Buffer
	if err := export.WriteCSV(&b, table); err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(b.Bytes(), []byte{0xEF, 0xBB, 0xBF}) {
		t.Fatal("no BOM")
	}
	recs, err := csv.NewReader(bytes.NewReader(b.Bytes()[3:])).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	want := [][]string{{"Queue", "Offered", "Service level %"}, {"المبيعات", "120", "81.25"},
		{`'=HYPERLINK("http://evil")`, "-3", ""}, {"'+cmd", "7", ""}}
	for i := range want {
		if strings.Join(recs[i], "|") != strings.Join(want[i], "|") {
			t.Errorf("row %d: %q, want %q", i, recs[i], want[i])
		}
	}
}

func TestXLSX(t *testing.T) {
	var b bytes.Buffer
	if err := export.WriteXLSX(&b, table); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(b.Bytes()), int64(b.Len()))
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, _ := f.Open()
		c, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(c)
	}
	for _, n := range []string{"[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"} {
		if _, ok := files[n]; !ok {
			t.Fatalf("missing %s", n)
		}
	}
	sheet := files["xl/worksheets/sheet1.xml"]
	for _, s := range []string{`<c r="B2"><v>120</v></c>`, `<c r="C2"><v>81.25</v></c>`, "المبيعات", `=HYPERLINK(&#34;http://evil&#34;)`} {
		if !strings.Contains(sheet, s) {
			t.Errorf("sheet lacks %s", s)
		}
	}
	if !strings.Contains(files["xl/workbook.xml"], `name="Queue  performance  today "`) {
		t.Errorf("sheet name not cleaned: %s", files["xl/workbook.xml"])
	}
}

func TestFilename(t *testing.T) {
	at := time.Date(2026, 12, 2, 7, 5, 0, 0, time.UTC)
	if got := export.Filename("Queue performance / Sales", "csv", at); got != "queue-performance--sales-20261202-0705.csv" {
		t.Fatalf("got %s", got)
	}
	if got := export.Filename("تقرير", "xlsx", at); got != "report-20261202-0705.xlsx" {
		t.Fatalf("got %s", got)
	}
}
