import { fromServer } from "@/i18n";

/** What an outside AI tool may see and do (ADR 0174), for the approval dialog and the sign-in page. */
export interface Permission { name: string; title: string; kind: "overview" | "personal" | "change"; description: string }

const KINDS: Array<{ kind: Permission["kind"]; title: string; note: string }> = [
  { kind: "overview", title: "Figures and colleagues", note: "No customer names or numbers" },
  { kind: "personal", title: "Customer details", note: "The AI tool's maker receives customers' names and phone numbers" },
  { kind: "change", title: "Changes", note: "The AI tool can act without asking anyone here" },
];

/** What is ticked to begin with: nothing about customers, no changes. */
export const startingChoice = (permissions: Permission[]) => permissions.filter((p) => p.kind === "overview").map((p) => p.name);

export const EXPIRY = [{ value: "30", label: "In 30 days" }, { value: "90", label: "In 90 days" }, { value: "365", label: "In a year" }, { value: "never", label: "Never" }];

export function PermissionChoice({ permissions, picked, onChange }: { permissions: Permission[]; picked: string[]; onChange: (names: string[]) => void }) {
  return (
    <>
      {KINDS.map(({ kind, title, note }) => (
        <fieldset key={kind}>
          <legend className="text-[13px] font-medium">{title}</legend>
          <p className="text-[12.5px] text-muted-fg">{note}</p>
          <div className="mt-1.5 space-y-1.5">
            {permissions.filter((p) => p.kind === kind).map((p) => (
              <label key={p.name} className="flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-[hsl(var(--primary))]" checked={picked.includes(p.name)}
                  onChange={(e) => onChange(e.target.checked ? [...picked, p.name] : picked.filter((x) => x !== p.name))} />
                <span>{fromServer(p.description)}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
    </>
  );
}
