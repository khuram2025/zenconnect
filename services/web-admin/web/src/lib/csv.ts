// CSV import for the dialer: read the file in the browser and send JSON records.

/** Minimal RFC 4180 CSV reader (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}

/** CSV rows to dialer records: phone, timezone, external_ref, priority, consent_<kind>; other columns go into fields. */
export function csvToRecords(rows: string[][]) {
  const [head, ...body] = rows;
  if (!head) return { records: [], error: "The file is empty." };
  const cols = head.map((h) => h.trim().toLowerCase().replace(/\s+/g, "_"));
  const pi = cols.findIndex((c) => c === "phone" || c === "phone_number" || c === "number" || c === "mobile");
  if (pi < 0) return { records: [], error: "The file needs a column named phone." };
  const truthy = (v: string) => /^(1|true|yes|y)$/i.test(v.trim());
  const records = body.map((r) => {
    const rec: { phone: string; timezone?: string; external_ref?: string; priority?: number; consent?: Record<string, boolean>; fields?: Record<string, string> } = { phone: (r[pi] ?? "").trim() };
    cols.forEach((c, i) => {
      const v = (r[i] ?? "").trim();
      if (i === pi || v === "") return;
      if (c === "timezone") rec.timezone = v;
      else if (c === "external_ref") rec.external_ref = v;
      else if (c === "priority" && /^\d$/.test(v)) rec.priority = Number(v);
      else if (c.startsWith("consent_")) (rec.consent ??= {})[c.slice(8)] = truthy(v);
      else (rec.fields ??= {})[head[i]!.trim()] = v;
    });
    return rec;
  }).filter((r) => r.phone);
  return { records, error: records.length ? undefined : "No rows with a phone number." };
}
