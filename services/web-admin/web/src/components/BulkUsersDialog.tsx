import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { tenantPath } from "@/lib/session";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Download, FileUp } from "lucide-react";
import { ApiError, errorText, post } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Table, Td, Th } from "@/components/ui/misc";

/** Columns the import accepts (server/src/routes/users-bulk.ts COLUMNS). */
export const CSV_COLUMNS = [
  "email", "display_name", "first_name", "last_name", "mobile", "language", "time_zone",
  "roles", "extension", "ring_seconds", "voicemail_email", "disabled",
] as const;

interface Row {
  row: number;
  email: string;
  action: "create" | "update" | "error";
  extension_action?: "link" | "create" | "keep";
  errors?: string[];
  initial_password?: string;
}
interface ImportResult { applied: boolean; results: Row[] }

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const EXAMPLE = [
  CSV_COLUMNS.join(","),
  "sara@example.com,Sara Ali,Sara,Ali,+966500000001,en,Asia/Riyadh,agent,2001,25,attach,no",
  "omar@example.com,Omar Khan,Omar,Khan,,,,agent;supervisor,,,notify,no",
].join("\r\n") + "\r\n";

/**
 * Import users from a CSV: pick a file, check it (dry run, nothing saved), then
 * apply. Everything is saved or nothing is. New users' first passwords are shown once.
 */
export function BulkUsersDialog({ tid, open, onClose, onApplied }: {
  tid: string;
  open: boolean;
  onClose: () => void;
  onApplied: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [check, setCheck] = useState<ImportResult | null>(null);
  const [done, setDone] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function reset() {
    setFile(null); setCheck(null); setDone(null); setProblem(null);
    if (input.current) input.current.value = "";
  }

  async function run(csv: string, dryRun: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      const r = await post<ImportResult>(`/tenants/${tid}/users/import`, { csv, dry_run: dryRun });
      if (dryRun) setCheck(r);
      else {
        setDone(r);
        onApplied();
        toast.success(`Imported ${r.results.length} user${r.results.length === 1 ? "" : "s"}`);
      }
    } catch (e) {
      const results = e instanceof ApiError ? (e.problem?.results as Row[] | undefined) : undefined;
      if (results) setCheck({ applied: false, results });
      else setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function pick(f: File | undefined) {
    if (!f) return;
    if (f.size > 2_000_000) { setProblem("The file is bigger than 2 MB. Split it into smaller files."); return; }
    const csv = await f.text();
    setFile({ name: f.name, csv });
    setCheck(null);
    await run(csv, true);
  }

  const shown = done ?? check;
  const errors = shown?.results.filter((r) => r.action === "error").length ?? 0;
  const creates = shown?.results.filter((r) => r.action === "create").length ?? 0;
  const updates = shown?.results.filter((r) => r.action === "update").length ?? 0;
  const passwords = done?.results.filter((r) => r.initial_password) ?? [];

  const footer = done ? (
    <>
      {passwords.length > 0 && (
        <Button variant="secondary" onClick={() => download("new-user-passwords.csv",
          "email,initial_password\r\n" + passwords.map((r) => `${r.email},${r.initial_password}`).join("\r\n") + "\r\n")}>
          <Download className="h-4 w-4" />Download passwords
        </Button>
      )}
      <Button onClick={() => { reset(); onClose(); }}>Done</Button>
    </>
  ) : (
    <>
      <Button variant="secondary" onClick={() => { reset(); onClose(); }}>Cancel</Button>
      <Button
        loading={busy && !!check}
        disabled={!file || !check || errors > 0 || busy}
        onClick={() => file && run(file.csv, false)}
      >
        {check && errors === 0 ? `Import ${check.results.length} user${check.results.length === 1 ? "" : "s"}` : "Import"}
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => { if (!v) { reset(); onClose(); } }}
      title={done ? "Import finished" : "Import users from CSV"}
      description={done
        ? "New users get a first password, shown only now. Share them securely; people can change it under Account."
        : "We check the whole file first and save nothing until you press Import. If any row has a problem, nothing is saved."}
      footer={footer}
      wide
    >
      <div className="space-y-4">
        {!done && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border p-4">
            <input ref={input} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
            <Button variant="secondary" loading={busy && !check} onClick={() => input.current?.click()}>
              <FileUp className="h-4 w-4" />{file ? "Choose another file" : "Choose CSV file"}
            </Button>
            <span className="text-sm text-muted-fg">{file ? file.name : "Up to 2,000 users per file."}</span>
            <button type="button" className="ml-auto text-sm text-primary hover:underline" onClick={() => download("users-template.csv", EXAMPLE)}>
              Download example file
            </button>
          </div>
        )}
        {!file && !done && (
          <p className="text-xs text-muted-fg">
            Columns: {CSV_COLUMNS.join(", ")}. Only <b>email</b> is required. Roles are separated by ";" (admin, supervisor, agent, developer).
            Existing users are matched by e-mail and updated; empty cells leave a value as it is. An extension that does not exist yet is created.
            A file from 3CX or Genesys goes in <Link className="text-primary underline" to={tenantPath(tid, "overview/move-over")}>Move from another phone system</Link> instead.
          </p>
        )}
        {problem && (
          <div className="flex items-start gap-2 rounded-md bg-danger/10 px-3 py-2 text-sm text-danger">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{problem}
          </div>
        )}
        {shown && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {errors === 0
                ? <span className="flex items-center gap-1.5 text-success"><CheckCircle2 className="h-4 w-4" />{done ? "Saved" : "Ready to import"}</span>
                : <span className="flex items-center gap-1.5 text-danger"><AlertTriangle className="h-4 w-4" />{errors} row{errors === 1 ? "" : "s"} to fix, then choose the file again</span>}
              <Badge>{creates} new</Badge>
              <Badge>{updates} updated</Badge>
            </div>
            <div className="max-h-80 overflow-auto rounded-md border border-border">
              <Table>
                <thead>
                  <tr><Th>Row</Th><Th>E-mail</Th><Th>Result</Th><Th>Extension</Th>{done && passwords.length > 0 && <Th>First password</Th>}</tr>
                </thead>
                <tbody>
                  {shown.results.map((r) => (
                    <tr key={r.row} className={r.action === "error" ? "bg-danger/5" : undefined}>
                      <Td className="tabular-nums text-muted-fg">{r.row}</Td>
                      <Td>{r.email || "—"}</Td>
                      <Td>
                        {r.action === "error"
                          ? <span className="text-danger">{(r.errors ?? []).join("; ")}</span>
                          : r.action === "create" ? "New user" : "Update"}
                      </Td>
                      <Td className="text-muted-fg">
                        {r.extension_action === "create" ? "New extension" : r.extension_action === "link" ? "Link" : r.extension_action === "keep" ? "Keep" : ""}
                      </Td>
                      {done && passwords.length > 0 && <Td className="font-mono text-xs">{r.initial_password ?? ""}</Td>}
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
