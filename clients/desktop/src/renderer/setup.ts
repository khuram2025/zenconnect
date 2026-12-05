import { $, desktop, show, busy } from "./common";

interface CertSummary { subject: string; issuer: string; sha256: string; validTo: string; isCa: boolean }
type Probe =
  | { ok: true; origin: string }
  | { ok: false; origin?: string; error: string; needsTrust?: undefined }
  | { ok: false; origin: string; needsTrust: true; ca: CertSummary | null; caPem: string | null; leaf: CertSummary; leafSha256: string };

let pending: { origin: string; kind: "ca" | "pin"; value: string } | null = null;

function showTrust(origin: string, cert: CertSummary, kind: "ca" | "pin", value: string, intro: string) {
  pending = { origin, kind, value };
  $("t-origin").textContent = origin;
  $("t-name-l").textContent = kind === "ca" ? "Certificate authority" : "Server certificate";
  $("t-name").textContent = cert.subject;
  $("t-valid").textContent = new Date(cert.validTo).toLocaleDateString();
  $("t-fp").textContent = cert.sha256;
  $("trust-intro").textContent = intro;
  show("trust-error", false);
  show("trust", true);
  show("addr-form", false);
}

async function main() {
  const info = await desktop.invoke<{ server: string | null; locked: boolean; version: string; policyError: string | null }>("zc:ui:setup-info");
  $("version").textContent = `ZenConnect desktop ${info.version}`;
  const addr = $("addr") as HTMLInputElement;
  if (info.server) addr.value = info.server;
  if (info.locked) addr.readOnly = true;

  $("addr-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    show("addr-error", false);
    const done = busy($("connect") as HTMLButtonElement, "Connecting");
    try {
      const r = await desktop.invoke<Probe>("zc:ui:setup-probe", addr.value);
      if (r.ok) {
        const c = await desktop.invoke<{ ok: boolean; error?: string }>("zc:ui:setup-connect", r.origin);
        if (!c.ok) throw new Error(c.error);
        return;
      }
      if (r.needsTrust) {
        if (r.ca && r.caPem) showTrust(r.origin, r.ca, "ca", r.caPem, "This server uses its own certificate authority, which this computer does not know yet.");
        else
          showTrust(r.origin, r.leaf, "pin", r.leafSha256,
            "This server does not publish its certificate authority. You can trust this exact server certificate (you will be asked again when it is renewed), or choose the server's ca.crt file.");
        return;
      }
      throw new Error(r.error);
    } catch (err) {
      $("addr-error").textContent = err instanceof Error ? err.message : String(err);
      show("addr-error", true);
    } finally {
      done();
    }
  });

  $("cancel").addEventListener("click", () => {
    pending = null;
    show("trust", false);
    show("addr-form", true);
  });

  $("approve").addEventListener("click", async () => {
    if (!pending) return;
    show("trust-error", false);
    const done = busy($("approve") as HTMLButtonElement, "Checking");
    try {
      const r = await desktop.invoke<{ ok: boolean; error?: string }>("zc:ui:setup-trust", pending.origin, pending.kind, pending.value);
      if (!r.ok) throw new Error(r.error);
    } catch (err) {
      $("trust-error").textContent = err instanceof Error ? err.message : String(err);
      show("trust-error", true);
    } finally {
      done();
    }
  });

  $("import").addEventListener("click", async () => {
    if (!pending) return;
    const r = await desktop.invoke<{ pem?: string; ca?: CertSummary; error?: string } | null>("zc:ui:setup-import-ca");
    if (!r) return;
    if (r.error || !r.pem || !r.ca) {
      $("trust-error").textContent = r.error ?? "Could not read that file.";
      show("trust-error", true);
      return;
    }
    showTrust(pending.origin, r.ca, "ca", r.pem, "Check the fingerprint of the certificate authority from the file you picked.");
  });
}

void main();
