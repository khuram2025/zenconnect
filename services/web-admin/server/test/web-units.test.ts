import { describe, expect, it } from "vitest";
import { csvToRecords, parseCsv } from "../../web/src/lib/csv";

describe("dialer CSV import (web/src/lib/csv.ts)", () => {
  it("reads quoted fields, doubled quotes, CRLF and blank lines", () => {
    const rows = parseCsv('phone,name,note\r\n+971501234567,"Haddad, Dana","said ""call later"""\r\n\r\n0501234568,Omar,\n');
    expect(rows).toEqual([["phone", "name", "note"], ["+971501234567", "Haddad, Dana", 'said "call later"'], ["0501234568", "Omar", ""]]);
  });

  it("maps known columns and puts the rest into fields", () => {
    const { records, error } = csvToRecords(parseCsv("Phone Number,Timezone,external_ref,priority,consent_autodialer,Customer Name\n050 123 4567,Asia/Dubai,CRM-1,3,yes,Dana\n,,,,,No phone\n"));
    expect(error).toBeUndefined();
    expect(records).toEqual([{ phone: "050 123 4567", timezone: "Asia/Dubai", external_ref: "CRM-1", priority: 3, consent: { autodialer: true }, fields: { "Customer Name": "Dana" } }]);
  });

  it("says what is wrong with a file it can't use", () => {
    expect(csvToRecords(parseCsv("name,email\nDana,d@example.com\n")).error).toMatch(/phone/);
    expect(csvToRecords(parseCsv("")).error).toMatch(/empty/);
  });
});
