// Starts a real Kamailio (test/e2e/kamailio.cfg.tpl) on loopback with a throw-away TLS
// certificate. Needs the kamailio, kamailio-websocket-modules and kamailio-tls-modules packages.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const ha1 = (user, realm, password) => createHash("md5").update(`${user}:${realm}:${password}`).digest("hex");

function modulePath() {
  for (const p of ["/usr/lib/x86_64-linux-gnu/kamailio/modules", "/usr/lib/aarch64-linux-gnu/kamailio/modules", "/usr/lib/kamailio/modules", "/usr/local/lib64/kamailio/modules", "/usr/local/lib/kamailio/modules"]) {
    if (existsSync(join(p, "websocket.so"))) return p;
  }
  throw new Error("Kamailio with websocket and tls modules is not installed (apt-get install kamailio kamailio-websocket-modules kamailio-tls-modules)");
}

/** users: { "1001": ha1, ... } */
export async function startKamailio({ domain, users, wssPort, wsPort, carrier }) {
  const dir = mkdtempSync(join(tmpdir(), "zc-kam-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  writeFileSync(join(dir, "tls.cfg"), `[server:default]\nmethod = TLSv1.2+\nverify_certificate = no\nrequire_certificate = no\nprivate_key = ${dir}/key.pem\ncertificate = ${dir}/cert.pem\n\n[client:default]\nverify_certificate = no\nrequire_certificate = no\n`);
  const creds = Object.entries(users).map(([u, h]) => `\t$sht(creds=>${u}) = "${h}";`).join("\n");
  const cfg = readFileSync(join(here, "kamailio.cfg.tpl"), "utf8")
    .replaceAll("__WSS_PORT__", String(wssPort))
    .replaceAll("__WS_PORT__", String(wsPort))
    .replaceAll("__DOMAIN__", domain)
    .replaceAll("__CARRIER__", carrier)
    .replaceAll("__MPATH__", modulePath())
    .replaceAll("__DIR__", dir)
    .replace("__CREDS__", creds);
  writeFileSync(join(dir, "kamailio.cfg"), cfg);
  try {
    // -Y: runtime dir in our temp dir, so this works without root (CI runners).
    execFileSync("kamailio", ["-c", "-f", join(dir, "kamailio.cfg"), "-Y", dir], { stdio: "pipe" });
  } catch (e) {
    throw new Error(`kamailio config check failed:\n${String(e.stderr ?? e)}`);
  }
  const log = [];
  const proc = spawn("kamailio", ["-DD", "-E", "-f", join(dir, "kamailio.cfg"), "-Y", dir, "-m", "64", "-M", "8", "-P", join(dir, "kamailio.pid")], { stdio: ["ignore", "pipe", "pipe"] });
  const onData = (d) => log.push(...String(d).split("\n").filter(Boolean));
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  // Ready when the WebSocket port answers.
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`kamailio exited:\n${log.slice(-30).join("\n")}`);
    try {
      const r = await fetch(`http://127.0.0.1:${wsPort}/`, { signal: AbortSignal.timeout(500) });
      if (r.status === 404) break;
    } catch {
      /* not yet */
    }
    if (Date.now() > deadline) throw new Error(`kamailio did not start:\n${log.slice(-30).join("\n")}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    dir,
    log,
    /** Registered contacts per AOR, from Kamailio's own location table. */
    locations() {
      try {
        const out = execFileSync("kamcmd", ["-s", `unix:${dir}/kamailio_ctl`, "ul.dump"], { encoding: "utf8" });
        return [...out.matchAll(/AoR: (\S+)/g)].map((m) => m[1]);
      } catch {
        return [];
      }
    },
    stop() {
      proc.kill("SIGTERM");
    },
  };
}
